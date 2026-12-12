#!/usr/bin/env python3
"""Unit tests for .agents/skills/update-docs/scripts/update_docs.py."""

from __future__ import annotations

import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import update_docs  # noqa: E402


def make_minimal_png(width: int, height: int, payload: bytes = b"x") -> bytes:
    """Build a minimal valid PNG header + payload bytes for dimension & hash tests."""
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", len(ihdr)) + b"IHDR" + ihdr + payload


def git(repo: Path, args: list[str], *, date: str | None = None) -> str:
    env = os.environ.copy()
    env["GIT_AUTHOR_NAME"] = "Test"
    env["GIT_AUTHOR_EMAIL"] = "test@example.com"
    env["GIT_COMMITTER_NAME"] = "Test"
    env["GIT_COMMITTER_EMAIL"] = "test@example.com"
    if date is not None:
        env["GIT_AUTHOR_DATE"] = date
        env["GIT_COMMITTER_DATE"] = date
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        text=True,
        capture_output=True,
        check=True,
        env=env,
    )
    return proc.stdout.strip()


def init_repo(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    git(path, ["init", "-b", "main"])
    git(path, ["config", "commit.gpgsign", "false"])


class UpdateDocsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="outpost-update-docs-test-")
        self.root = Path(self._tmp.name)
        self.repo = self.root / "repo"
        self.wiki = self.root / "wiki"
        init_repo(self.repo)
        init_repo(self.wiki)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _seed_main_history(self) -> tuple[str, str]:
        (self.repo / "README.md").write_text("# Outpost\n\nInitial readme.\n", encoding="utf-8")
        (self.repo / "CHANGELOG.md").write_text("# Changelog\n\n## v1.0.0-rc.6\n\n- Base.\n", encoding="utf-8")
        (self.repo / "docs" / "images").mkdir(parents=True, exist_ok=True)
        (self.repo / "docs" / "images" / "outpost-mail.png").write_bytes(make_minimal_png(2880, 1800, b"v1"))
        (self.repo / "docs" / "images" / "outpost-logo-light.svg").write_text("<svg/>", encoding="utf-8")
        git(self.repo, ["add", "."])
        git(self.repo, ["commit", "-m", "Release notes for v1.0.0-rc.6"], date="2026-12-07T21:00:00-08:00")
        git(self.repo, ["tag", "v1.0.0-rc.6"])
        base_sha = git(self.repo, ["rev-parse", "HEAD"])

        # Feature branch merged via --no-ff so --merges --first-parent sees it.
        git(self.repo, ["checkout", "-b", "feat/mail-rules"])
        (self.repo / "CHANGELOG.md").write_text(
            "# Changelog\n\n## v1.0.0\n\n- Mail Rules added.\n\n## v1.0.0-rc.6\n\n- Base.\n",
            encoding="utf-8",
        )
        git(self.repo, ["add", "CHANGELOG.md"])
        git(self.repo, ["commit", "-m", "feat: add Mail Rules"], date="2026-12-10T10:00:00-08:00")
        git(self.repo, ["checkout", "main"])
        git(
            self.repo,
            ["merge", "--no-ff", "feat/mail-rules", "-m", "Merge pull request #701 from feat/mail-rules"],
            date="2026-12-10T12:00:00-08:00",
        )
        head_sha = git(self.repo, ["rev-parse", "HEAD"])
        return base_sha, head_sha

    def _seed_wiki(self, home_body: str, *, date: str = "2026-12-08T10:00:00-08:00", message: str = "Update Wiki for v1.0.0-rc.6") -> None:
        (self.wiki / "Home.md").write_text(home_body, encoding="utf-8")
        (self.wiki / "Mail.md").write_text("# Mail\n\nMail guide.\n", encoding="utf-8")
        (self.wiki / "images").mkdir(parents=True, exist_ok=True)
        (self.wiki / "images" / "mail-inbox.png").write_bytes(make_minimal_png(2880, 1800, b"wiki-v1"))
        git(self.wiki, ["add", "."])
        git(self.wiki, ["commit", "-m", message], date=date)

    def test_baseline_reads_marker_and_collects_merges_and_changelog(self) -> None:
        base_sha, head_sha = self._seed_main_history()
        self._seed_wiki(f"# Home\n\nWelcome.\n\n<!-- docs-synced: {base_sha} -->\n")

        info = update_docs.detect_baseline(self.repo, self.wiki, target_ref="main")
        self.assertEqual(info["source"], "marker")
        self.assertTrue(info["marker_found"])
        self.assertEqual(info["baseline"]["sha"], base_sha)
        self.assertEqual(info["target"]["sha"], head_sha)
        self.assertFalse(info["up_to_date"])
        self.assertEqual(len(info["merges"]), 1)
        self.assertIn("#701", info["merges"][0]["subject"])
        self.assertIn("+## v1.0.0", info["changelog_diff"])
        self.assertIn("+- Mail Rules added.", info["changelog_diff"])

    def test_baseline_reports_up_to_date_when_marker_matches_target(self) -> None:
        _, head_sha = self._seed_main_history()
        self._seed_wiki(f"# Home\n\n<!-- docs-synced: {head_sha} -->\n")

        info = update_docs.detect_baseline(self.repo, self.wiki, target_ref="main")
        self.assertEqual(info["source"], "marker")
        self.assertTrue(info["up_to_date"])
        self.assertEqual(info["first_parent_commits_since"], 0)
        self.assertEqual(info["merges"], [])
        self.assertEqual(info["changelog_diff"], "")

    def test_baseline_infers_from_wiki_commit_date_when_no_marker(self) -> None:
        base_sha, head_sha = self._seed_main_history()
        self._seed_wiki("# Home\n\nNo marker yet.\n", date="2026-12-09T01:44:14-08:00")

        info = update_docs.detect_baseline(self.repo, self.wiki, target_ref="main")
        self.assertEqual(info["source"], "wiki-commit-date")
        self.assertFalse(info["marker_found"])
        self.assertEqual(info["baseline"]["sha"], base_sha)
        self.assertEqual(info["target"]["sha"], head_sha)
        self.assertIn("No <!-- docs-synced --> marker", info["baseline_note"])
        self.assertEqual(info["detected_wiki_tag"]["tag"], "v1.0.0-rc.6")

    def test_baseline_falls_back_with_warning_on_invalid_marker(self) -> None:
        base_sha, _ = self._seed_main_history()
        self._seed_wiki("# Home\n\n<!-- docs-synced: deadbeefdeadbeef -->\n", date="2026-12-09T01:44:14-08:00")

        info = update_docs.detect_baseline(self.repo, self.wiki, target_ref="main")
        self.assertEqual(info["source"], "wiki-commit-date")
        self.assertEqual(info["baseline"]["sha"], base_sha)
        self.assertIn("deadbeefdeadbeef", info["marker_warning"])
        self.assertIn("deadbeefdeadbeef", info["baseline_note"])

    def test_set_marker_appends_and_replaces_idempotently(self) -> None:
        base_sha, head_sha = self._seed_main_history()
        self._seed_wiki("# Home\n\nBody text.\n\n")

        update_docs.set_marker(self.wiki, base_sha)
        first = (self.wiki / "Home.md").read_text(encoding="utf-8")
        self.assertEqual(first, f"# Home\n\nBody text.\n\n<!-- docs-synced: {base_sha} -->\n")

        update_docs.set_marker(self.wiki, head_sha)
        second = (self.wiki / "Home.md").read_text(encoding="utf-8")
        self.assertEqual(second, f"# Home\n\nBody text.\n\n<!-- docs-synced: {head_sha} -->\n")
        self.assertEqual(second.count("docs-synced:"), 1)

        with self.assertRaises(ValueError):
            update_docs.set_marker(self.wiki, "not-a-sha")

    def test_set_marker_only_if_docs_since_advances_for_docs_push_and_skips_code_changes(self) -> None:
        _, target_sha = self._seed_main_history()
        self._seed_wiki(f"# Home\n\n<!-- docs-synced: {target_sha} -->\n")

        # Simulate Step 7 committing README.md + docs/images/ on top of origin/main.
        (self.repo / "README.md").write_text("# Outpost\n\nRefreshed readme.\n", encoding="utf-8")
        (self.repo / "docs" / "images" / "outpost-mail.png").write_bytes(make_minimal_png(2880, 1800, b"v2"))
        git(self.repo, ["add", "README.md", "docs/images"])
        git(self.repo, ["commit", "-m", "docs: refresh README and screenshots"], date="2026-12-11T10:00:00-08:00")
        docs_pushed_sha = git(self.repo, ["rev-parse", "HEAD"])

        _, updated, _ = update_docs.set_marker(
            self.wiki,
            docs_pushed_sha,
            repo_dir=self.repo,
            only_if_docs_since=target_sha,
        )
        self.assertTrue(updated)
        # Second run straight after sees the marker matching HEAD -> up_to_date = True.
        info = update_docs.detect_baseline(self.repo, self.wiki, target_ref="main")
        self.assertTrue(info["up_to_date"])
        self.assertEqual(info["first_parent_commits_since"], 0)

        # Now simulate an unrelated feature commit landing on main before retry merge.
        (self.repo / "CHANGELOG.md").write_text("# Changelog\n\n## v1.0.2\n\n- New feature.\n", encoding="utf-8")
        git(self.repo, ["add", "CHANGELOG.md"])
        git(self.repo, ["commit", "-m", "feat: new feature landed during retry"], date="2026-12-11T11:00:00-08:00")
        mixed_sha = git(self.repo, ["rev-parse", "HEAD"])

        _, updated_mixed, msg = update_docs.set_marker(
            self.wiki,
            mixed_sha,
            repo_dir=self.repo,
            only_if_docs_since=target_sha,
        )
        self.assertFalse(updated_mixed)
        self.assertIn("CHANGELOG.md", msg)
        # Marker remains at docs_pushed_sha so the next run picks up v1.0.2.
        self.assertEqual(update_docs.read_marker(self.wiki / "Home.md"), docs_pushed_sha)

    def test_render_review_reads_baseline_json_safely_with_shell_metacharacters(self) -> None:
        self._seed_main_history()
        tricky_subject = 'Wiki update $(touch /tmp/should-not-run) "quoted" & <tag>'
        self._seed_wiki("# Home\n\nNo marker.\n", date="2026-12-09T01:44:14-08:00", message=tricky_subject)

        baseline_data = update_docs.detect_baseline(self.repo, self.wiki, target_ref="main")
        baseline_json = self.root / "baseline.json"
        baseline_json.write_text(json.dumps(baseline_data), encoding="utf-8")
        before_dir = self.root / "before"
        update_docs.snapshot_before(self.repo / "docs" / "images", self.wiki, before_dir)
        review_html = self.root / "review.html"

        subprocess.run(
            [
                sys.executable,
                str(Path(__file__).resolve().parent / "update_docs.py"),
                "render-review",
                "--repo-dir",
                str(self.repo),
                "--wiki-dir",
                str(self.wiki),
                "--before-dir",
                str(before_dir),
                "--out",
                str(review_html),
                "--baseline-json",
                str(baseline_json),
            ],
            text=True,
            capture_output=True,
            check=True,
        )
        html_text = review_html.read_text(encoding="utf-8")
        self.assertIn(baseline_data["baseline"]["sha"][:8], html_text)
        self.assertIn(baseline_data["target"]["sha"][:8], html_text)
        self.assertIn("$(touch /tmp/should-not-run)", html_text)
        self.assertIn("&lt;tag&gt;", html_text)
        self.assertNotIn("<tag>", html_text)

    def test_snapshot_before_and_render_review_classify_images_diffs_and_non_docs_files(self) -> None:
        base_sha, head_sha = self._seed_main_history()
        self._seed_wiki("# Home\n\nWelcome.\n")

        before_dir = self.root / "before"
        counts = update_docs.snapshot_before(self.repo / "docs" / "images", self.wiki, before_dir)
        # Only PNGs are snapshotted (SVG logo ignored).
        self.assertEqual(counts, {"readme_pngs": 1, "wiki_pngs": 1})

        # Simulate docs-screenshots updating the README image, adding a new wiki image, leaving mail-inbox.png unchanged.
        (self.repo / "docs" / "images" / "outpost-mail.png").write_bytes(make_minimal_png(2880, 1800, b"v2-changed"))
        (self.wiki / "images" / "mail-rules.png").write_bytes(make_minimal_png(2880, 1800, b"wiki-new"))

        # Simulate prose edits (including a newly created wiki page), a shot-list edit, and an HTML-escapable diff.
        (self.repo / "README.md").write_text("# Outpost\n\nUpdated <script>readme</script>.\n", encoding="utf-8")
        (self.repo / "web" / "e2e" / "docs").mkdir(parents=True, exist_ok=True)
        (self.repo / "web" / "e2e" / "docs" / "screenshots.ts").write_text("// updated shot step\n", encoding="utf-8")
        (self.wiki / "Mail.md").write_text("# Mail\n\nMail Rules guide.\n", encoding="utf-8")
        (self.wiki / "Mail-Rules.md").write_text("# Mail Rules\n\nNew page.\n", encoding="utf-8")
        update_docs.set_marker(self.wiki, head_sha)

        fixes_json = self.root / "fixes.json"
        fixes_json.write_text(json.dumps(["mail-inbox.png: updated selector for new toolbar"]), encoding="utf-8")
        questions_json = self.root / "questions.json"
        questions_json.write_text(json.dumps(["Delete Legacy-Page.md? The feature was removed."]), encoding="utf-8")
        review_html = self.root / "review.html"

        proc = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).resolve().parent / "update_docs.py"),
                "render-review",
                "--repo-dir",
                str(self.repo),
                "--wiki-dir",
                str(self.wiki),
                "--before-dir",
                str(before_dir),
                "--out",
                str(review_html),
                "--baseline-sha",
                base_sha,
                "--target-sha",
                head_sha,
                "--baseline-note",
                "No marker found; inferred baseline.",
                "--shot-fixes-json",
                str(fixes_json),
                "--questions-json",
                str(questions_json),
            ],
            text=True,
            capture_output=True,
            check=True,
        )
        summary = json.loads(proc.stdout)
        self.assertEqual(summary["changed_images"], 2)
        self.assertEqual(summary["updated_images"], 1)
        self.assertEqual(summary["created_images"], 1)
        self.assertEqual(summary["unchanged_images"], 1)
        self.assertEqual(summary["non_docs_repo_files"], ["web/e2e/docs/screenshots.ts"])
        self.assertEqual(summary["out_of_scope_repo_files"], [])
        self.assertFalse(summary["nothing_to_change"])

        html_text = review_html.read_text(encoding="utf-8")
        self.assertIn("outpost-mail.png", html_text)
        self.assertIn("mail-rules.png", html_text)
        self.assertIn("New screenshot (no previous image)", html_text)
        self.assertIn("Mail-Rules.md", html_text)
        self.assertIn("&lt;script&gt;readme&lt;/script&gt;", html_text)
        self.assertNotIn("<script>readme</script>", html_text)
        self.assertIn("Non-docs files changed", html_text)
        self.assertIn("mail-inbox.png: updated selector for new toolbar", html_text)
        self.assertIn("Delete Legacy-Page.md?", html_text)

    def test_render_review_reports_nothing_to_change_when_clean(self) -> None:
        _, head_sha = self._seed_main_history()
        self._seed_wiki(f"# Home\n\n<!-- docs-synced: {head_sha} -->\n")

        before_dir = self.root / "before"
        update_docs.snapshot_before(self.repo / "docs" / "images", self.wiki, before_dir)
        review_html = self.root / "review.html"

        proc = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).resolve().parent / "update_docs.py"),
                "render-review",
                "--repo-dir",
                str(self.repo),
                "--wiki-dir",
                str(self.wiki),
                "--before-dir",
                str(before_dir),
                "--out",
                str(review_html),
            ],
            text=True,
            capture_output=True,
            check=True,
        )
        summary = json.loads(proc.stdout)
        self.assertTrue(summary["nothing_to_change"])
        self.assertEqual(summary["changed_images"], 0)
        self.assertEqual(summary["unchanged_images"], 2)


if __name__ == "__main__":
    unittest.main()
