#!/usr/bin/env python3
"""Unit and mocked-gh CLI tests for scripts/restore-perf-history."""

from __future__ import annotations

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "scripts" / "restore-perf-history"

MOCK_GH = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import base64
    import json
    import os
    import sys

    argv = sys.argv[1:]
    if len(argv) < 2 or argv[0] != "api":
        print(f"mock gh: unsupported args {argv}", file=sys.stderr)
        sys.exit(2)

    endpoint = argv[1]
    with open(os.environ["MOCK_API_MAP"], "r", encoding="utf-8") as fh:
        routes = json.load(fh)

    if endpoint not in routes:
        print(f"mock gh: unexpected endpoint {endpoint}", file=sys.stderr)
        sys.exit(2)

    resp = routes[endpoint]
    rc = int(resp.get("rc", 0))
    if resp.get("stderr"):
        print(resp["stderr"], file=sys.stderr)
    if "bytes_b64" in resp:
        sys.stdout.buffer.write(base64.b64decode(resp["bytes_b64"]))
    elif "json" in resp:
        sys.stdout.write(json.dumps(resp["json"]))
    elif "stdout" in resp:
        sys.stdout.write(resp["stdout"])
    sys.exit(rc)
    """
)


def make_zip_bytes(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name, data in entries.items():
            zf.writestr(name, data)
    return buf.getvalue()


class RestorePerfHistoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="restore-perf-history-test-")
        self.root = Path(self._tmp.name)
        self.mock_bin = self.root / "mock-bin"
        self.mock_bin.mkdir()
        self.mock_gh = self.mock_bin / "gh"
        self.mock_gh.write_text(MOCK_GH, encoding="utf-8")
        self.mock_gh.chmod(self.mock_gh.stat().st_mode | stat.S_IXUSR)
        self.api_map = self.root / "api-map.json"
        self.dest = self.root / "out" / "perf-history.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _run(self, routes: dict, *, expect_rc: int = 0) -> subprocess.CompletedProcess[str]:
        self.api_map.write_text(json.dumps(routes), encoding="utf-8")
        env = {
            "PATH": f"{self.mock_bin}{os.pathsep}{os.environ.get('PATH', '')}",
            "MOCK_API_MAP": str(self.api_map),
        }
        proc = subprocess.run(
            [
                sys.executable,
                "-I",
                str(SCRIPT),
                "--repo",
                "tumbleweedlabs/outpost",
                "--dest",
                str(self.dest),
            ],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        if proc.returncode != expect_rc:
            self.fail(
                f"Expected rc={expect_rc}, got {proc.returncode}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        return proc

    def test_existing_file_short_circuits_without_api_calls(self) -> None:
        self.dest.parent.mkdir(parents=True, exist_ok=True)
        self.dest.write_text('{"schema_version": 1, "runners": {}}\n', encoding="utf-8")
        # Empty routes map would fail with exit 2 if any API call were made.
        proc = self._run({}, expect_rc=0)
        self.assertIn("already present", proc.stdout)

    def test_restores_newest_non_expired_artifact(self) -> None:
        import base64

        history = {"schema_version": 1, "runners": {"github-ubuntu-latest": {"baselines": {}, "runs": []}}}
        zbytes = make_zip_bytes({"perf-history.json": json.dumps(history).encode("utf-8")})
        routes = {
            "repos/tumbleweedlabs/outpost/actions/workflows/nightly-perf.yml/runs?branch=main&per_page=15": {
                "json": {"workflow_runs": [{"id": 200}, {"id": 199}]}
            },
            "repos/tumbleweedlabs/outpost/actions/runs/200/artifacts": {
                "json": {"artifacts": [{"id": 900, "name": "perf-history", "expired": True}]}
            },
            "repos/tumbleweedlabs/outpost/actions/runs/199/artifacts": {
                "json": {"artifacts": [{"id": 899, "name": "perf-history", "expired": False}]}
            },
            "repos/tumbleweedlabs/outpost/actions/artifacts/899/zip": {
                "bytes_b64": base64.b64encode(zbytes).decode("ascii")
            },
        }
        self._run(routes, expect_rc=0)
        self.assertEqual(json.loads(self.dest.read_text(encoding="utf-8")), history)

    def test_starts_fresh_on_404_workflow_or_empty_runs(self) -> None:
        routes_404 = {
            "repos/tumbleweedlabs/outpost/actions/workflows/nightly-perf.yml/runs?branch=main&per_page=15": {
                "rc": 1,
                "stderr": "gh: Not Found (HTTP 404)",
            }
        }
        self._run(routes_404, expect_rc=0)
        self.assertFalse(self.dest.exists())

        routes_empty = {
            "repos/tumbleweedlabs/outpost/actions/workflows/nightly-perf.yml/runs?branch=main&per_page=15": {
                "json": {"workflow_runs": []}
            }
        }
        self._run(routes_empty, expect_rc=0)
        self.assertFalse(self.dest.exists())

    def test_fails_loudly_on_transient_api_error_instead_of_erasing_history(self) -> None:
        routes_500 = {
            "repos/tumbleweedlabs/outpost/actions/workflows/nightly-perf.yml/runs?branch=main&per_page=15": {
                "rc": 1,
                "stderr": "gh: Internal Server Error (HTTP 500)",
            }
        }
        proc = self._run(routes_500, expect_rc=1)
        self.assertIn("failed to query workflow runs", proc.stderr)
        self.assertFalse(self.dest.exists())

        routes_art_err = {
            "repos/tumbleweedlabs/outpost/actions/workflows/nightly-perf.yml/runs?branch=main&per_page=15": {
                "json": {"workflow_runs": [{"id": 300}]}
            },
            "repos/tumbleweedlabs/outpost/actions/runs/300/artifacts": {
                "rc": 1,
                "stderr": "gh: API rate limit exceeded (HTTP 403)",
            },
        }
        proc = self._run(routes_art_err, expect_rc=1)
        self.assertIn("failed to list artifacts", proc.stderr)

    def test_fails_loudly_on_corrupted_or_failed_artifact_download(self) -> None:
        import base64

        routes_bad_zip = {
            "repos/tumbleweedlabs/outpost/actions/workflows/nightly-perf.yml/runs?branch=main&per_page=15": {
                "json": {"workflow_runs": [{"id": 400}]}
            },
            "repos/tumbleweedlabs/outpost/actions/runs/400/artifacts": {
                "json": {"artifacts": [{"id": 401, "name": "perf-history", "expired": False}]}
            },
            "repos/tumbleweedlabs/outpost/actions/artifacts/401/zip": {
                "bytes_b64": base64.b64encode(b"not-a-zip").decode("ascii")
            },
        }
        proc = self._run(routes_bad_zip, expect_rc=1)
        self.assertIn("unusable", proc.stderr)


if __name__ == "__main__":
    unittest.main()
