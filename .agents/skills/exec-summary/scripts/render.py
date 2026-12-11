#!/usr/bin/env python3
"""Render a self-contained single-file /tmp HTML decision page from JSON."""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import html
import json
import os
import re
import subprocess
import sys
from pathlib import Path


SKILL_DIR = Path(__file__).resolve().parent.parent
TEMPLATE_PATH = SKILL_DIR / "assets" / "template.html"
DATA_MARKER = "/*__EXEC_SUMMARY_DATA__*/{}"
TITLE_MARKER = "__EXEC_SUMMARY_TITLE__"


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug[:48] or "decisions"


def validate_payload(data: object) -> dict:
    if not isinstance(data, dict):
        raise ValueError("JSON root must be an object.")
    title = data.get("title")
    if not isinstance(title, str) or not title.strip():
        raise ValueError("Missing non-empty string field: 'title'.")
    context = data.get("context")
    if not context or (not isinstance(context, (str, list))):
        raise ValueError("Missing field: 'context' (string or list of strings).")

    recs = data.get("recommendations", [])
    splits = data.get("splits", [])
    questions = data.get("questions", [])
    if not isinstance(recs, list) or not isinstance(splits, list) or not isinstance(questions, list):
        raise ValueError("'recommendations', 'splits', and 'questions' must be lists when provided.")
    if not recs and not splits and not questions:
        raise ValueError("Provide at least one item in 'recommendations', 'splits', or 'questions'.")

    for idx, rec in enumerate(recs, 1):
        if not isinstance(rec, dict) or not str(rec.get("title", "")).strip():
            raise ValueError(f"recommendations[{idx - 1}] must be an object with a non-empty 'title'.")

    for idx, split in enumerate(splits, 1):
        if not isinstance(split, dict) or not str(split.get("title", "")).strip():
            raise ValueError(f"splits[{idx - 1}] must be an object with a non-empty 'title'.")
        opts = split.get("options")
        if not isinstance(opts, list) or len(opts) < 2:
            raise ValueError(f"splits[{idx - 1}] must include an 'options' list with at least 2 options.")

    for idx, q in enumerate(questions, 1):
        if not isinstance(q, dict) or not str(q.get("question", "")).strip():
            raise ValueError(f"questions[{idx - 1}] must be an object with a non-empty 'question'.")

    return data


def safe_inline_json(data: dict) -> str:
    raw = json.dumps(data, ensure_ascii=False)
    # Prevent closing the surrounding <script> tag or HTML comment edge cases.
    return (
        raw.replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def open_in_browser(path: Path) -> None:
    if sys.platform == "darwin":
        subprocess.run(["open", str(path)], check=False)
    elif sys.platform.startswith("linux"):
        subprocess.run(["xdg-open", str(path)], check=False)
    elif os.name == "nt":
        os.startfile(str(path))  # type: ignore[attr-defined]


def main() -> int:
    parser = argparse.ArgumentParser(description="Render an /exec-summary HTML decision sheet in /tmp.")
    parser.add_argument("input", nargs="?", help="Path to input JSON file (reads stdin if omitted).")
    parser.add_argument("--out", help="Optional output .html path (defaults to /tmp/exec-summary-<slug>-<timestamp>.html).")
    parser.add_argument("--open", action="store_true", help="Open the generated HTML file in the default browser.")
    args = parser.parse_args()

    try:
        if args.input:
            raw_text = Path(args.input).read_text(encoding="utf-8")
        else:
            raw_text = sys.stdin.read()
        data = validate_payload(json.loads(raw_text))
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    now = dt.datetime.now()
    data.setdefault("date", now.strftime("%b %-d, %Y") if os.name != "nt" else now.strftime("%b %d, %Y"))

    if not data.get("storageId"):
        digest = hashlib.sha256(
            json.dumps(data, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()[:12]
        data["storageId"] = f"{slugify(data['title'])}-{digest}"

    template = TEMPLATE_PATH.read_text(encoding="utf-8")
    if DATA_MARKER not in template or TITLE_MARKER not in template:
        print("error: template markers missing in assets/template.html", file=sys.stderr)
        return 1

    rendered = template.replace(TITLE_MARKER, html.escape(data["title"]) + " — Exec Summary", 1)
    rendered = rendered.replace(DATA_MARKER, safe_inline_json(data), 1)

    if args.out:
        out_path = Path(args.out).expanduser().resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
    else:
        stamp = now.strftime("%Y%m%d-%H%M%S")
        out_path = Path("/tmp") / f"exec-summary-{slugify(data['title'])}-{stamp}.html"

    out_path.write_text(rendered, encoding="utf-8")
    if args.open:
        open_in_browser(out_path)

    print(str(out_path))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
