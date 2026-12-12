#!/usr/bin/env python3
"""Deterministic helpers for the /update-docs skill.

Subcommands:
  baseline         Read the <!-- docs-synced: <sha> --> marker from the wiki clone
                   (or infer a baseline commit from wiki history) and collect
                   merged PRs, commits, and CHANGELOG.md additions since then.
  snapshot-before  Copy existing README and wiki PNG screenshots before running
                   `make docs-screenshots` so before/after comparisons survive
                   in-place updates.
  set-marker       Write or update `<!-- docs-synced: <sha> -->` at the bottom
                   of `<wiki-dir>/Home.md`.
  render-review    Generate a single-file HTML review page showing changed text
                   diffs, side-by-side before/after screenshots, shot-step fixes,
                   and redundant-page questions.
"""

from __future__ import annotations

import argparse
import base64
import difflib
import hashlib
import html
import json
import os
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any


MARKER_RE = re.compile(r"<!--\s*docs-synced:\s*([0-9a-fA-F]{7,40})\s*-->")
FULL_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
VERSION_TAG_RE = re.compile(r"\b(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b")
PNG_SIG = b"\x89PNG\r\n\x1a\n"

DOCS_ONLY_FILES = frozenset({"AGENTS.md", "GLOSSARY.md", "CHANGELOG.md", "README.md"})


def run_git(repo: Path, args: list[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        text=True,
        capture_output=True,
        check=check,
    )


def resolve_commit(repo: Path, rev: str) -> str | None:
    proc = run_git(repo, ["rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}"], check=False)
    if proc.returncode != 0:
        return None
    sha = proc.stdout.strip().lower()
    return sha if FULL_SHA_RE.match(sha) else None


def is_ancestor(repo: Path, ancestor: str, descendant: str) -> bool:
    proc = run_git(repo, ["merge-base", "--is-ancestor", ancestor, descendant], check=False)
    return proc.returncode == 0


def commit_summary(repo: Path, sha: str) -> dict[str, str]:
    proc = run_git(repo, ["show", "-s", "--format=%H%n%cI%n%s", sha])
    lines = proc.stdout.splitlines()
    return {
        "sha": lines[0] if len(lines) > 0 else sha,
        "date": lines[1] if len(lines) > 1 else "",
        "subject": lines[2] if len(lines) > 2 else "",
    }


def read_marker(home_md: Path) -> str | None:
    if not home_md.is_file():
        return None
    text = home_md.read_text(encoding="utf-8")
    matches = MARKER_RE.findall(text)
    if not matches:
        return None
    return matches[-1].lower()


def find_wiki_tag_commit(repo: Path, wiki_dir: Path) -> tuple[str, str] | None:
    proc = run_git(wiki_dir, ["log", "-n", "15", "--format=%s"], check=False)
    if proc.returncode != 0:
        return None
    for subject in proc.stdout.splitlines():
        for tag in VERSION_TAG_RE.findall(subject):
            sha = resolve_commit(repo, tag)
            if sha is not None:
                return tag, sha
    return None


def parse_log_lines(raw: str) -> list[dict[str, str]]:
    entries: list[dict[str, str]] = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t", 2)
        if len(parts) == 3:
            entries.append({"sha": parts[0], "date": parts[1], "subject": parts[2]})
    return entries


def detect_baseline(repo: Path, wiki_dir: Path, target_ref: str = "origin/main") -> dict[str, Any]:
    target_sha = resolve_commit(repo, target_ref)
    if target_sha is None:
        raise ValueError(f"Unable to resolve target ref '{target_ref}' in {repo}")
    target_info = commit_summary(repo, target_sha)

    wiki_head_proc = run_git(wiki_dir, ["log", "-1", "--format=%H%n%cI%n%s"], check=False)
    wiki_head_lines = wiki_head_proc.stdout.splitlines() if wiki_head_proc.returncode == 0 else []
    wiki_head = {
        "sha": wiki_head_lines[0] if len(wiki_head_lines) > 0 else "",
        "date": wiki_head_lines[1] if len(wiki_head_lines) > 1 else "",
        "subject": wiki_head_lines[2] if len(wiki_head_lines) > 2 else "",
    }

    home_md = wiki_dir / "Home.md"
    raw_marker = read_marker(home_md)
    source = ""
    baseline_sha: str | None = None
    marker_warning = ""
    detected_tag: dict[str, str] | None = None

    if raw_marker is not None:
        resolved = resolve_commit(repo, raw_marker)
        if resolved is not None and is_ancestor(repo, resolved, target_sha):
            baseline_sha = resolved
            source = "marker"
        elif resolved is None:
            marker_warning = f"Home.md marker '{raw_marker}' does not match a commit in {repo}; falling back to wiki history."
        else:
            marker_warning = (
                f"Home.md marker '{raw_marker}' ({resolved[:8]}) is not an ancestor of {target_ref} "
                f"({target_sha[:8]}); falling back to wiki history."
            )

    if baseline_sha is None:
        tag_match = find_wiki_tag_commit(repo, wiki_dir)
        if tag_match is not None:
            detected_tag = {"tag": tag_match[0], "sha": tag_match[1]}

        if wiki_head["date"]:
            proc = run_git(
                repo,
                ["rev-list", "-n", "1", "--first-parent", f"--before={wiki_head['date']}", target_sha],
                check=False,
            )
            candidate = proc.stdout.strip().lower()
            if proc.returncode == 0 and FULL_SHA_RE.match(candidate):
                baseline_sha = candidate
                source = "wiki-commit-date"

        if baseline_sha is None and detected_tag is not None:
            baseline_sha = detected_tag["sha"]
            source = "wiki-tag"

        if baseline_sha is None:
            raise ValueError(
                "No valid <!-- docs-synced: <sha> --> marker in Home.md and could not infer a "
                f"baseline commit on {target_ref} from wiki history."
            )

    baseline_info = commit_summary(repo, baseline_sha)

    if source == "marker":
        baseline_note = (
            f"Read <!-- docs-synced: {baseline_sha[:8]} --> from Home.md "
            f"({baseline_info['date'][:10]}: {baseline_info['subject']})."
        )
    elif source == "wiki-commit-date":
        prefix = f"{marker_warning} " if marker_warning else "No <!-- docs-synced --> marker in Home.md; "
        baseline_note = (
            f"{prefix}inferred baseline {baseline_sha[:8]} ({baseline_info['date'][:10]}) "
            f"from latest wiki commit {wiki_head['sha'][:8]} ({wiki_head['date'][:10]}: {wiki_head['subject']})."
        )
    else:
        assert detected_tag is not None
        prefix = f"{marker_warning} " if marker_warning else "No <!-- docs-synced --> marker in Home.md; "
        baseline_note = (
            f"{prefix}inferred baseline {baseline_sha[:8]} from wiki release tag {detected_tag['tag']}."
        )

    up_to_date = baseline_sha == target_sha
    rev_range = f"{baseline_sha}..{target_sha}"

    merges_raw = run_git(
        repo,
        ["log", "--merges", "--first-parent", "--format=%H\t%cI\t%s", rev_range],
    ).stdout
    non_merges_raw = run_git(
        repo,
        ["log", "--no-merges", "--first-parent", "--format=%H\t%cI\t%s", rev_range],
    ).stdout
    merges = parse_log_lines(merges_raw)
    non_merges = parse_log_lines(non_merges_raw)

    changelog_diff = run_git(
        repo,
        ["diff", "--unified=1", baseline_sha, target_sha, "--", "CHANGELOG.md"],
        check=False,
    ).stdout

    return {
        "source": source,
        "marker_found": raw_marker is not None,
        "marker_warning": marker_warning,
        "baseline": baseline_info,
        "target_ref": target_ref,
        "target": target_info,
        "wiki_head": wiki_head,
        "detected_wiki_tag": detected_tag,
        "baseline_note": baseline_note,
        "up_to_date": up_to_date,
        "first_parent_commits_since": len(merges) + len(non_merges),
        "merges": merges,
        "non_merge_commits": non_merges,
        "changelog_diff": changelog_diff,
    }


def snapshot_before(readme_dir: Path, wiki_dir: Path, out_dir: Path) -> dict[str, int]:
    readme_out = out_dir / "readme"
    wiki_out = out_dir / "wiki"
    if out_dir.exists():
        shutil.rmtree(out_dir)
    readme_out.mkdir(parents=True, exist_ok=True)
    wiki_out.mkdir(parents=True, exist_ok=True)

    readme_count = 0
    if readme_dir.is_dir():
        for png in sorted(readme_dir.glob("*.png")):
            if png.is_file():
                shutil.copy2(png, readme_out / png.name)
                readme_count += 1

    wiki_count = 0
    wiki_images = wiki_dir / "images"
    if wiki_images.is_dir():
        for png in sorted(wiki_images.glob("*.png")):
            if png.is_file():
                shutil.copy2(png, wiki_out / png.name)
                wiki_count += 1

    return {"readme_pngs": readme_count, "wiki_pngs": wiki_count}


def is_docs_refresh_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    return norm == "README.md" or norm.startswith("docs/images/")


def set_marker(
    wiki_dir: Path,
    sha: str,
    *,
    repo_dir: Path | None = None,
    only_if_docs_since: str | None = None,
) -> tuple[Path, bool, str]:
    normalized = sha.strip().lower()
    if not FULL_SHA_RE.match(normalized):
        raise ValueError(f"Expected a 40-character lowercase hex SHA, got: {sha!r}")

    home_md = wiki_dir / "Home.md"
    if not home_md.is_file():
        raise FileNotFoundError(f"Wiki Home.md not found: {home_md}")

    if only_if_docs_since is not None:
        if repo_dir is None:
            raise ValueError("--repo-dir is required when using --only-if-docs-since")
        since = resolve_commit(repo_dir, only_if_docs_since)
        if since is None:
            raise ValueError(f"Unable to resolve --only-if-docs-since commit: {only_if_docs_since!r}")
        if resolve_commit(repo_dir, normalized) is None:
            raise ValueError(f"Commit {normalized} not found in {repo_dir}")
        if not is_ancestor(repo_dir, since, normalized):
            return (
                home_md,
                False,
                f"Skipped marker update: {since[:8]} is not an ancestor of {normalized[:8]}.",
            )
        changed = [
            line.strip()
            for line in run_git(repo_dir, ["diff", "--name-only", since, normalized]).stdout.splitlines()
            if line.strip()
        ]
        non_refresh = [p for p in changed if not is_docs_refresh_path(p)]
        if non_refresh:
            return (
                home_md,
                False,
                f"Skipped marker update to {normalized[:8]}: non-refresh files changed since {since[:8]} ({', '.join(non_refresh)}).",
            )

    marker_line = f"<!-- docs-synced: {normalized} -->"
    content = home_md.read_text(encoding="utf-8")

    # Remove any existing marker lines cleanly and place one canonical marker at the bottom.
    lines = content.splitlines()
    kept = [line for line in lines if not MARKER_RE.fullmatch(line.strip())]
    while kept and kept[-1].strip() == "":
        kept.pop()

    updated = "\n".join(kept) + "\n\n" + marker_line + "\n"
    home_md.write_text(updated, encoding="utf-8")
    return home_md, True, f"Updated marker in {home_md} -> {normalized}"


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def png_dimensions(path: Path) -> tuple[int, int] | None:
    try:
        header = path.read_bytes()[:24]
    except OSError:
        return None
    if len(header) < 24 or header[:8] != PNG_SIG:
        return None
    width, height = struct.unpack(">II", header[16:24])
    return width, height


def format_bytes(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size / (1024 * 1024):.2f} MB"


def compare_image_group(destination: str, before_dir: Path, after_dir: Path) -> list[dict[str, Any]]:
    before_files = {p.name: p for p in sorted(before_dir.glob("*.png")) if p.is_file()} if before_dir.is_dir() else {}
    after_files = {p.name: p for p in sorted(after_dir.glob("*.png")) if p.is_file()} if after_dir.is_dir() else {}
    all_names = sorted(set(before_files) | set(after_files))

    items: list[dict[str, Any]] = []
    for name in all_names:
        b = before_files.get(name)
        a = after_files.get(name)
        if b is None and a is not None:
            status = "created"
        elif b is not None and a is None:
            status = "removed"
        elif b is not None and a is not None:
            status = "unchanged" if file_sha256(b) == file_sha256(a) else "updated"
        else:
            continue

        items.append({
            "destination": destination,
            "name": name,
            "status": status,
            "before_path": str(b.resolve()) if b is not None else None,
            "after_path": str(a.resolve()) if a is not None else None,
            "before_dims": png_dimensions(b) if b is not None else None,
            "after_dims": png_dimensions(a) if a is not None else None,
            "before_size": b.stat().st_size if b is not None else None,
            "after_size": a.stat().st_size if a is not None else None,
        })
    return items


def is_docs_only_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    return norm in DOCS_ONLY_FILES or norm.startswith("docs/")


def is_in_update_docs_scope(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    return (
        norm == "README.md"
        or norm.startswith("docs/images/")
        or norm.startswith("web/e2e/docs/")
    )


def collect_git_text_diffs(repo: Path, *, exclude_png: bool = True) -> tuple[list[dict[str, str]], list[str]]:
    """Return (diffs, changed_paths) for uncommitted modifications and untracked files."""
    status_proc = run_git(repo, ["status", "--porcelain=v1", "-uall"])
    changed_paths: list[str] = []
    untracked_paths: set[str] = set()
    added_paths: set[str] = set()
    deleted_paths: set[str] = set()

    for line in status_proc.stdout.splitlines():
        if len(line) < 4:
            continue
        code = line[:2]
        raw_path = line[3:]
        if " -> " in raw_path:
            raw_path = raw_path.split(" -> ", 1)[1]
        if raw_path.startswith('"') and raw_path.endswith('"'):
            raw_path = json.loads(raw_path)
        changed_paths.append(raw_path)
        if code == "??":
            untracked_paths.add(raw_path)
        elif "A" in code:
            added_paths.add(raw_path)
        elif "D" in code:
            deleted_paths.add(raw_path)

    diffs: list[dict[str, str]] = []
    for rel in sorted(set(changed_paths)):
        if exclude_png and rel.lower().endswith(".png"):
            continue
        if rel in untracked_paths:
            full = repo / rel
            if full.is_file():
                try:
                    lines = full.read_text(encoding="utf-8").splitlines(keepends=True)
                except UnicodeDecodeError:
                    continue
                diff_text = "".join(
                    difflib.unified_diff([], lines, fromfile="/dev/null", tofile=f"b/{rel}")
                )
                diffs.append({"path": rel, "status": "added", "diff": diff_text})
        else:
            diff_proc = run_git(repo, ["diff", "HEAD", "--", rel], check=False)
            diff_text = diff_proc.stdout
            if diff_text.strip():
                if rel in deleted_paths:
                    status = "deleted"
                elif rel in added_paths:
                    status = "added"
                else:
                    status = "modified"
                diffs.append({"path": rel, "status": status, "diff": diff_text})

    return diffs, sorted(set(changed_paths))


def img_src(path: str, mode: str) -> str:
    if mode == "data-uri":
        raw = Path(path).read_bytes()
        encoded = base64.b64encode(raw).decode("ascii")
        return f"data:image/png;base64,{encoded}"
    return path


def render_diff_html(diff_text: str) -> str:
    rendered_lines: list[str] = []
    for line in diff_text.splitlines():
        escaped = html.escape(line)
        if line.startswith("+++") or line.startswith("---"):
            cls = "diff-meta"
        elif line.startswith("@@"):
            cls = "diff-hunk"
        elif line.startswith("+"):
            cls = "diff-add"
        elif line.startswith("-"):
            cls = "diff-del"
        else:
            cls = "diff-ctx"
        rendered_lines.append(f'<span class="{cls}">{escaped}</span>')
    return "\n".join(rendered_lines)


def fmt_img_meta(dims: tuple[int, int] | None, size: int | None) -> str:
    parts: list[str] = []
    if dims is not None:
        parts.append(f"{dims[0]}×{dims[1]}")
    if size is not None:
        parts.append(format_bytes(size))
    return " · ".join(parts)


def build_review_html(
    *,
    baseline_sha: str,
    target_sha: str,
    baseline_note: str,
    repo_diffs: list[dict[str, str]],
    wiki_diffs: list[dict[str, str]],
    images: list[dict[str, Any]],
    shot_fixes: list[str],
    questions: list[str],
    non_docs_repo_files: list[str],
    out_of_scope_repo_files: list[str],
    image_mode: str,
) -> str:
    changed_images = [img for img in images if img["status"] != "unchanged"]
    unchanged_images = [img for img in images if img["status"] == "unchanged"]

    parts: list[str] = [
        "<!doctype html>",
        '<html lang="en">',
        "<head>",
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        "<title>Outpost /update-docs review</title>",
        "<style>",
        """
:root {
  color-scheme: light dark;
}
html, body {
  margin: 0;
  padding: 0;
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  color: var(--foreground, #1a1d21);
  line-height: 1.5;
  font-size: 14px;
}
.stack {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.card {
  background: var(--card, #f8f9fa);
  border: 1px solid var(--border, #d8dee4);
  border-radius: var(--radius, 8px);
  padding: 16px;
}
.alert {
  border-left: 4px solid var(--warning, #9a6700);
  background: var(--warning-surface, rgba(154, 103, 0, 0.08));
}
.alert-danger {
  border-left: 4px solid var(--destructive, #cf222e);
  background: var(--destructive-surface, rgba(207, 34, 46, 0.08));
}
h2 {
  margin: 0 0 10px 0;
  font-size: 15px;
  font-weight: 600;
}
h3 {
  margin: 0 0 8px 0;
  font-size: 13px;
  font-weight: 600;
}
p {
  margin: 0 0 8px 0;
}
p:last-child {
  margin-bottom: 0;
}
.muted {
  color: var(--muted-foreground, #57606a);
  font-size: 12px;
}
.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: var(--secondary, rgba(127, 127, 127, 0.12));
  border: 1px solid var(--border, #d8dee4);
}
.pill-add {
  color: var(--success, #1a7f37);
}
.pill-warn {
  color: var(--warning, #9a6700);
}
code {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
  background: var(--code-background, rgba(127, 127, 127, 0.12));
  padding: 1px 5px;
  border-radius: 4px;
}
.shot-card {
  border: 1px solid var(--border, #d8dee4);
  border-radius: var(--radius, 8px);
  padding: 12px;
  margin-bottom: 12px;
  background: var(--background, transparent);
}
.shot-card:last-child {
  margin-bottom: 0;
}
.shot-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}
.shot-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 520px) {
  .shot-grid {
    grid-template-columns: 1fr;
  }
}
.shot-pane {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.shot-pane img {
  width: 100%;
  height: auto;
  display: block;
  border-radius: 6px;
  border: 1px solid var(--border, #d8dee4);
}
.shot-placeholder {
  border: 1px dashed var(--border, #d8dee4);
  border-radius: 6px;
  padding: 28px 12px;
  text-align: center;
  color: var(--muted-foreground, #57606a);
  font-size: 12px;
}
pre.diff {
  margin: 0;
  padding: 10px 12px;
  border-radius: 6px;
  border: 1px solid var(--border, #d8dee4);
  background: var(--code-background, rgba(127, 127, 127, 0.08));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 11.5px;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.diff-add {
  display: block;
  color: var(--success, #1a7f37);
  background: rgba(26, 127, 55, 0.10);
}
.diff-del {
  display: block;
  color: var(--destructive, #cf222e);
  background: rgba(207, 34, 46, 0.10);
}
.diff-hunk {
  display: block;
  color: var(--info, #0969da);
  font-weight: 600;
}
.diff-meta {
  display: block;
  color: var(--muted-foreground, #57606a);
}
.diff-ctx {
  display: block;
}
details {
  margin-top: 8px;
}
summary {
  cursor: pointer;
  font-weight: 500;
}
ul {
  margin: 6px 0 0 0;
  padding-left: 18px;
}
li {
  margin-bottom: 4px;
}
""",
        "</style>",
        "</head>",
        "<body>",
        '<div class="stack">',
    ]

    # Summary card
    range_text = (
        f"<code>{html.escape(baseline_sha[:8])}</code> → <code>{html.escape(target_sha[:8])}</code>"
        if baseline_sha and target_sha
        else "Local dry run"
    )
    parts.append('<section class="card">')
    parts.append(f"<h2>Docs refresh summary ({range_text})</h2>")
    if baseline_note:
        parts.append(f"<p>{html.escape(baseline_note)}</p>")
    parts.append('<div class="stats">')
    parts.append(f'<span class="pill">Repo text files: {len(repo_diffs)}</span>')
    parts.append(f'<span class="pill">Wiki pages: {len(wiki_diffs)}</span>')
    parts.append(f'<span class="pill pill-add">Changed images: {len(changed_images)}</span>')
    parts.append(f'<span class="pill">Unchanged images: {len(unchanged_images)}</span>')
    if shot_fixes:
        parts.append(f'<span class="pill pill-warn">Shot-step fixes: {len(shot_fixes)}</span>')
    if questions:
        parts.append(f'<span class="pill pill-warn">Questions: {len(questions)}</span>')
    parts.append("</div>")
    parts.append("</section>")

    # Non-docs / out-of-scope warnings
    if non_docs_repo_files:
        parts.append('<section class="card alert">')
        parts.append("<h2>Non-docs files changed (PR decision needed)</h2>")
        parts.append(
            "<p>These files are outside the docs-only straight-to-<code>main</code> list in <code>AGENTS.md</code>. "
            "Confirm whether to open a PR for them or push them directly:</p>"
        )
        parts.append("<ul>")
        for f in non_docs_repo_files:
            parts.append(f"<li><code>{html.escape(f)}</code></li>")
        parts.append("</ul>")
        parts.append("</section>")

    if out_of_scope_repo_files:
        parts.append('<section class="card alert-danger">')
        parts.append("<h2>Out-of-scope files modified in working tree</h2>")
        parts.append("<p>These paths are outside <code>/update-docs</code> scope and should not be pushed:</p>")
        parts.append("<ul>")
        for f in out_of_scope_repo_files:
            parts.append(f"<li><code>{html.escape(f)}</code></li>")
        parts.append("</ul>")
        parts.append("</section>")

    # Shot-step fixes
    if shot_fixes:
        parts.append('<section class="card">')
        parts.append("<h2>Shot-step fixes in <code>web/e2e/docs/screenshots.ts</code></h2>")
        parts.append("<ul>")
        for fix in shot_fixes:
            parts.append(f"<li>{html.escape(fix)}</li>")
        parts.append("</ul>")
        parts.append("</section>")

    # Redundant wiki page questions
    if questions:
        parts.append('<section class="card alert">')
        parts.append("<h2>Wiki page questions</h2>")
        parts.append("<ul>")
        for q in questions:
            parts.append(f"<li>{html.escape(q)}</li>")
        parts.append("</ul>")
        parts.append("</section>")

    # Screenshots section
    parts.append('<section class="card">')
    parts.append(f"<h2>Screenshots ({len(changed_images)} changed, {len(unchanged_images)} unchanged)</h2>")
    if not changed_images:
        parts.append('<p class="muted">No screenshots changed.</p>')
    else:
        for img in changed_images:
            badge = img["status"].upper()
            dest = img["destination"].upper()
            parts.append('<div class="shot-card">')
            parts.append(
                f'<div class="shot-head"><strong><code>{html.escape(img["name"])}</code></strong>'
                f'<span class="muted">{html.escape(dest)} · {html.escape(badge)}</span></div>'
            )
            parts.append('<div class="shot-grid">')

            # Before pane
            parts.append('<div class="shot-pane">')
            b_meta = fmt_img_meta(img["before_dims"], img["before_size"])
            parts.append(f'<span class="muted">Before{(" · " + html.escape(b_meta)) if b_meta else ""}</span>')
            if img["before_path"]:
                src = html.escape(img_src(img["before_path"], image_mode), quote=True)
                parts.append(f'<img src="{src}" alt="Before: {html.escape(img["name"], quote=True)}">')
            else:
                parts.append('<div class="shot-placeholder">New screenshot (no previous image)</div>')
            parts.append("</div>")

            # After pane
            parts.append('<div class="shot-pane">')
            a_meta = fmt_img_meta(img["after_dims"], img["after_size"])
            parts.append(f'<span class="muted">After{(" · " + html.escape(a_meta)) if a_meta else ""}</span>')
            if img["after_path"]:
                src = html.escape(img_src(img["after_path"], image_mode), quote=True)
                parts.append(f'<img src="{src}" alt="After: {html.escape(img["name"], quote=True)}">')
            else:
                parts.append('<div class="shot-placeholder">Removed</div>')
            parts.append("</div>")

            parts.append("</div>")
            parts.append("</div>")

    if unchanged_images:
        parts.append("<details>")
        parts.append(f"<summary>Unchanged screenshots ({len(unchanged_images)})</summary>")
        parts.append("<ul>")
        for img in unchanged_images:
            parts.append(
                f'<li><code>[{html.escape(img["destination"])}] {html.escape(img["name"])}</code></li>'
            )
        parts.append("</ul>")
        parts.append("</details>")
    parts.append("</section>")

    # Text diffs
    parts.append('<section class="card">')
    parts.append(f"<h2>Text diffs ({len(repo_diffs) + len(wiki_diffs)} files)</h2>")
    if not repo_diffs and not wiki_diffs:
        parts.append('<p class="muted">No prose or code files changed.</p>')
    for label, group in (("Repository", repo_diffs), ("GitHub Wiki", wiki_diffs)):
        for entry in group:
            parts.append(
                f'<h3>{html.escape(label)}: <code>{html.escape(entry["path"])}</code> '
                f'<span class="muted">({html.escape(entry["status"])})</span></h3>'
            )
            parts.append(f'<pre class="diff">{render_diff_html(entry["diff"])}</pre>')
    parts.append("</section>")

    parts.append("</div>")
    parts.append("</body>")
    parts.append("</html>")
    return "\n".join(parts) + "\n"


def load_json_list(path: str | None) -> list[str]:
    if not path:
        return []
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
        raise ValueError(f"{path} must contain a JSON array of strings")
    return raw


def cmd_baseline(args: argparse.Namespace) -> int:
    data = detect_baseline(Path(args.repo_dir), Path(args.wiki_dir), args.target_ref)
    if args.json:
        print(json.dumps(data, indent=2))
        return 0

    if data["up_to_date"]:
        status_line = "UP TO DATE (0 commits since baseline)"
    else:
        status_line = f"{data['first_parent_commits_since']} first-parent commits since baseline"
    print(f"Baseline: {data['baseline']['sha']} ({data['baseline']['date']}) [{data['source']}]")
    print(f"Target:   {data['target']['sha']} ({data['target']['date']}) [{data['target_ref']}]")
    print(f"Note:     {data['baseline_note']}")
    print(f"Status:   {status_line}")
    if data["merges"]:
        print("\nMerged PRs / branches:")
        for m in data["merges"]:
            print(f"  - {m['sha'][:8]} {m['date'][:10]} {m['subject']}")
    if data["non_merge_commits"]:
        print("\nDirect commits on main:")
        for c in data["non_merge_commits"]:
            print(f"  - {c['sha'][:8]} {c['date'][:10]} {c['subject']}")
    if data["changelog_diff"].strip():
        print("\nCHANGELOG.md diff:")
        print(data["changelog_diff"].rstrip())
    return 0


def cmd_snapshot_before(args: argparse.Namespace) -> int:
    counts = snapshot_before(Path(args.readme_dir), Path(args.wiki_dir), Path(args.out))
    print(json.dumps(counts))
    return 0


def cmd_set_marker(args: argparse.Namespace) -> int:
    repo_dir = Path(args.repo_dir) if args.repo_dir else None
    _, _, message = set_marker(
        Path(args.wiki_dir),
        args.sha,
        repo_dir=repo_dir,
        only_if_docs_since=args.only_if_docs_since,
    )
    print(message)
    return 0


def cmd_render_review(args: argparse.Namespace) -> int:
    repo_dir = Path(args.repo_dir).resolve()
    wiki_dir = Path(args.wiki_dir).resolve()
    before_dir = Path(args.before_dir).resolve()
    readme_dir = Path(args.readme_dir).resolve() if args.readme_dir else (repo_dir / "docs" / "images")
    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    baseline_sha = args.baseline_sha or ""
    target_sha = args.target_sha or ""
    baseline_note = args.baseline_note or ""
    if args.baseline_json:
        baseline_data = json.loads(Path(args.baseline_json).read_text(encoding="utf-8"))
        if not isinstance(baseline_data, dict):
            raise ValueError(f"{args.baseline_json} must contain a JSON object")
        if not baseline_sha:
            baseline_sha = str(baseline_data.get("baseline", {}).get("sha", ""))
        if not target_sha:
            target_sha = str(baseline_data.get("target", {}).get("sha", ""))
        if not baseline_note:
            baseline_note = str(baseline_data.get("baseline_note", ""))

    repo_diffs, changed_repo_paths = collect_git_text_diffs(repo_dir, exclude_png=True)
    wiki_diffs, changed_wiki_paths = collect_git_text_diffs(wiki_dir, exclude_png=True)

    images = (
        compare_image_group("readme", before_dir / "readme", readme_dir)
        + compare_image_group("wiki", before_dir / "wiki", wiki_dir / "images")
    )

    non_docs_repo_files = [p for p in changed_repo_paths if not is_docs_only_path(p)]
    out_of_scope_repo_files = [p for p in changed_repo_paths if not is_in_update_docs_scope(p)]
    shot_fixes = load_json_list(args.shot_fixes_json)
    questions = load_json_list(args.questions_json)

    html_doc = build_review_html(
        baseline_sha=baseline_sha,
        target_sha=target_sha,
        baseline_note=baseline_note,
        repo_diffs=repo_diffs,
        wiki_diffs=wiki_diffs,
        images=images,
        shot_fixes=shot_fixes,
        questions=questions,
        non_docs_repo_files=non_docs_repo_files,
        out_of_scope_repo_files=out_of_scope_repo_files,
        image_mode=args.image_mode,
    )
    out_path.write_text(html_doc, encoding="utf-8")

    changed_images = [i for i in images if i["status"] != "unchanged"]
    summary = {
        "html_path": str(out_path),
        "changed_images": len(changed_images),
        "created_images": sum(1 for i in images if i["status"] == "created"),
        "updated_images": sum(1 for i in images if i["status"] == "updated"),
        "removed_images": sum(1 for i in images if i["status"] == "removed"),
        "unchanged_images": sum(1 for i in images if i["status"] == "unchanged"),
        "changed_repo_files": changed_repo_paths,
        "changed_wiki_files": changed_wiki_paths,
        "non_docs_repo_files": non_docs_repo_files,
        "out_of_scope_repo_files": out_of_scope_repo_files,
        "nothing_to_change": (
            len(changed_images) == 0
            and len(repo_diffs) == 0
            and len(wiki_diffs) == 0
            and len(shot_fixes) == 0
            and len(questions) == 0
        ),
    }
    print(json.dumps(summary, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Helpers for the /update-docs skill.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_base = sub.add_parser("baseline", help="Detect baseline commit and collect changes since it.")
    p_base.add_argument("--repo-dir", default=".", help="Path to the Outpost git repository.")
    p_base.add_argument("--wiki-dir", required=True, help="Path to the temporary outpost.wiki.git clone.")
    p_base.add_argument("--target-ref", default="origin/main", help="Target ref to compare against (default: origin/main).")
    p_base.add_argument("--json", action="store_true", help="Print structured JSON output.")
    p_base.set_defaults(func=cmd_baseline)

    p_snap = sub.add_parser("snapshot-before", help="Copy existing PNGs before running make docs-screenshots.")
    p_snap.add_argument("--readme-dir", default="docs/images", help="Directory holding README PNGs.")
    p_snap.add_argument("--wiki-dir", required=True, help="Path to the temporary outpost.wiki.git clone.")
    p_snap.add_argument("--out", required=True, help="Destination directory for before-state PNG copies.")
    p_snap.set_defaults(func=cmd_snapshot_before)

    p_mark = sub.add_parser("set-marker", help="Write or update <!-- docs-synced: <sha> --> in Home.md.")
    p_mark.add_argument("--wiki-dir", required=True, help="Path to the temporary outpost.wiki.git clone.")
    p_mark.add_argument("--sha", required=True, help="Full 40-char origin/main commit SHA.")
    p_mark.add_argument("--repo-dir", default=".", help="Path to the Outpost git repository (for --only-if-docs-since).")
    p_mark.add_argument(
        "--only-if-docs-since",
        default=None,
        help="Only advance the marker if every file changed between this commit and --sha is README.md or docs/images/*.",
    )
    p_mark.set_defaults(func=cmd_set_marker)

    p_rev = sub.add_parser("render-review", help="Render the single-file HTML review page.")
    p_rev.add_argument("--repo-dir", default=".", help="Path to the Outpost git repository.")
    p_rev.add_argument("--wiki-dir", required=True, help="Path to the temporary outpost.wiki.git clone.")
    p_rev.add_argument("--before-dir", required=True, help="Path created by snapshot-before.")
    p_rev.add_argument("--readme-dir", default=None, help="Directory holding updated README PNGs (default: <repo-dir>/docs/images).")
    p_rev.add_argument("--out", required=True, help="Output HTML file path.")
    p_rev.add_argument(
        "--baseline-json",
        default=None,
        help="Path to JSON output from the baseline subcommand (preferred over passing note text through the shell).",
    )
    p_rev.add_argument("--baseline-sha", default="", help="Optional override for baseline commit SHA.")
    p_rev.add_argument("--target-sha", default="", help="Optional override for target origin/main commit SHA.")
    p_rev.add_argument("--baseline-note", default="", help="Optional override for human-readable baseline explanation.")
    p_rev.add_argument("--shot-fixes-json", default=None, help="Optional JSON file containing a list of shot-step fix descriptions.")
    p_rev.add_argument("--questions-json", default=None, help="Optional JSON file containing a list of wiki page deletion questions.")
    p_rev.add_argument(
        "--image-mode",
        choices=("path", "data-uri"),
        default="path",
        help="Use absolute image paths (default, works with html_preview/html_render and local browsers) or inline base64 data URIs.",
    )
    p_rev.set_defaults(func=cmd_render_review)

    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except Exception as exc:
        print(f"update_docs.py: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
