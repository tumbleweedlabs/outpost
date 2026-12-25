#!/usr/bin/env python3
"""Unit and CLI integration tests for scripts/report-perf-drift.

Exercises metric extraction (outpost-loadgate and Playwright perf matrix JSON),
static and history-bootstrapped runner baselines, 2-consecutive-breach gating,
single-run spike suppression, 2-consecutive-recovery auto-close, per-run
idempotency, rolling history retention, and --dry-run safety against a stateful
stand-in `gh` binary with zero network access.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / "scripts" / "report-perf-drift"


MOCK_GH_SCRIPT = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json
    import os
    import sys


    def load_state(path: str) -> dict:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        return {"next_number": 1, "issues": []}


    def save_state(path: str, state: dict) -> None:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(state, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, path)


    def main() -> int:
        state_path = os.environ["MOCK_GH_STATE"]
        log_path = os.environ["MOCK_GH_LOG"]
        argv = sys.argv[1:]
        with open(log_path, "a", encoding="utf-8") as lfh:
            lfh.write(json.dumps(argv) + "\\n")

        if len(argv) < 2 or argv[0] != "issue":
            print(f"mock gh: unsupported command: {argv}", file=sys.stderr)
            return 2

        sub = argv[1]
        rest = argv[2:]
        fail_sub = os.environ.get("MOCK_GH_FAIL_SUBCOMMAND", "")
        if fail_sub and sub == fail_sub:
            print(f"mock gh: injected failure for {sub}", file=sys.stderr)
            return 1

        state = load_state(state_path)

        if sub == "list":
            if "--search" in rest or "-S" in rest:
                print("mock gh: forbidden --search flag used", file=sys.stderr)
                return 2
            want_state = "open"
            want_labels = []
            limit = 30
            i = 0
            while i < len(rest):
                tok = rest[i]
                if tok == "--state":
                    want_state = rest[i + 1]
                    i += 2
                elif tok == "--label":
                    want_labels.append(rest[i + 1])
                    i += 2
                elif tok == "--limit":
                    limit = int(rest[i + 1])
                    i += 2
                elif tok in ("--repo", "-R", "--json"):
                    i += 2
                else:
                    i += 1
            out = []
            for iss in state["issues"]:
                if want_state != "all" and iss.get("state", "open") != want_state:
                    continue
                iss_labels = set(iss.get("labels") or [])
                if any(lbl not in iss_labels for lbl in want_labels):
                    continue
                out.append({"number": iss["number"], "title": iss["title"]})
            print(json.dumps(out[:limit]))
            return 0

        if sub == "view":
            number = int(rest[0])
            for iss in state["issues"]:
                if iss["number"] == number:
                    print(
                        json.dumps(
                            {
                                "body": iss.get("body", ""),
                                "comments": iss.get("comments", []),
                            }
                        )
                    )
                    return 0
            print(f"mock gh: issue #{number} not found", file=sys.stderr)
            return 1

        if sub == "create":
            repo = "owner/repo"
            title = ""
            body = ""
            labels = []
            i = 0
            while i < len(rest):
                tok = rest[i]
                if tok in ("--repo", "-R"):
                    repo = rest[i + 1]
                    i += 2
                elif tok == "--title":
                    title = rest[i + 1]
                    i += 2
                elif tok == "--label":
                    labels.append(rest[i + 1])
                    i += 2
                elif tok == "--body":
                    body = rest[i + 1]
                    i += 2
                elif tok == "--body-file":
                    with open(rest[i + 1], "r", encoding="utf-8") as bfh:
                        body = bfh.read()
                    i += 2
                else:
                    i += 1
            num = state["next_number"]
            state["next_number"] = num + 1
            state["issues"].append(
                {
                    "number": num,
                    "state": "open",
                    "title": title,
                    "labels": labels,
                    "body": body,
                    "comments": [],
                }
            )
            save_state(state_path, state)
            print(f"https://github.com/{repo}/issues/{num}")
            return 0

        if sub == "comment":
            number = int(rest[0])
            body = ""
            i = 1
            while i < len(rest):
                tok = rest[i]
                if tok in ("--repo", "-R"):
                    i += 2
                elif tok == "--body":
                    body = rest[i + 1]
                    i += 2
                elif tok == "--body-file":
                    with open(rest[i + 1], "r", encoding="utf-8") as bfh:
                        body = bfh.read()
                    i += 2
                else:
                    i += 1
            for iss in state["issues"]:
                if iss["number"] == number:
                    iss.setdefault("comments", []).append({"body": body})
                    save_state(state_path, state)
                    return 0
            print(f"mock gh: issue #{number} not found", file=sys.stderr)
            return 1

        if sub == "close":
            number = int(rest[0])
            reason = ""
            i = 1
            while i < len(rest):
                tok = rest[i]
                if tok in ("--repo", "-R"):
                    i += 2
                elif tok == "--reason":
                    reason = rest[i + 1]
                    i += 2
                elif tok == "--comment":
                    i += 2
                else:
                    i += 1
            for iss in state["issues"]:
                if iss["number"] == number:
                    iss["state"] = "closed"
                    iss["close_reason"] = reason
                    save_state(state_path, state)
                    return 0
            print(f"mock gh: issue #{number} not found", file=sys.stderr)
            return 1

        print(f"mock gh: unsupported subcommand: {sub}", file=sys.stderr)
        return 2


    sys.exit(main())
    """
)


class ReportPerfDriftTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="report-perf-drift-test-")
        self.root = Path(self._tmp.name)
        self.mock_bin = self.root / "mock-bin"
        self.mock_bin.mkdir()
        self.mock_gh = self.mock_bin / "gh"
        self.mock_gh.write_text(MOCK_GH_SCRIPT, encoding="utf-8")
        self.mock_gh.chmod(self.mock_gh.stat().st_mode | stat.S_IXUSR)
        self.gh_state = self.root / "gh-state.json"
        self.gh_log = self.root / "gh-calls.jsonl"
        self.history = self.root / "perf-history.json"
        self.baseline = self.root / "baseline.json"
        self._write_json(
            self.baseline,
            {
                "headroom": 1.5,
                "min_headroom_ms": 10,
                "runners": {
                    "github-ubuntu-latest": {
                        "recorded_at": "2026-12-03T15:44:11Z",
                        "commit": "abc1234",
                        "list_p95_ms": 100.0,
                        "search_p95_ms": 200.0,
                        "endpoint_p95_ms": {
                            "/api/v1/notes?preview=true": 40.0,
                        },
                    }
                },
            },
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_json(self, path: Path, data: object) -> Path:
        path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        return path

    def _read_gh_state(self) -> dict:
        if not self.gh_state.exists():
            return {"next_number": 1, "issues": []}
        return json.loads(self.gh_state.read_text(encoding="utf-8"))

    def _read_gh_calls(self) -> list[list[str]]:
        if not self.gh_log.exists():
            return []
        return [
            json.loads(line)
            for line in self.gh_log.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def _write_loadgate(
        self,
        name: str,
        *,
        list_p95: float,
        search_p95: float,
        notes_p95: float = 35.0,
        cold_start: float = 120.0,
        idle_rss: float = 42.0,
        runner: str = "github-ubuntu-latest",
    ) -> Path:
        return self._write_json(
            self.root / f"{name}.json",
            {
                "runner": runner,
                "commit": f"sha-{name}",
                "list": {
                    "samples": 200,
                    "p50_ms": list_p95 * 0.5,
                    "p95_ms": list_p95,
                    "max_ms": list_p95 * 1.2,
                    "endpoint_p95_ms": {
                        "/api/v1/notes?preview=true": notes_p95,
                    },
                },
                "search": {
                    "samples": 200,
                    "p50_ms": search_p95 * 0.5,
                    "p95_ms": search_p95,
                    "max_ms": search_p95 * 1.2,
                },
                "cold_start_median_ms": cold_start,
                "idle_rss_mb": idle_rss,
                "pass": True,
            },
        )

    def _write_web_perf(
        self,
        name: str,
        *,
        idle_switch: float = 20.0,
        throttled_switch: float = 60.0,
        throttled_reload: float = 400.0,
        runner: str = "github-ubuntu-latest",
    ) -> Path:
        return self._write_json(
            self.root / f"{name}.json",
            {
                "schema_version": 1,
                "runner": runner,
                "commit": f"sha-{name}",
                "profiles": {
                    "idle": {
                        "label": "Idle / Broadband",
                        "metrics": {
                            "warm_app_switch_p95_ms": {
                                "value": idle_switch,
                                "unit": "ms",
                                "samples": 18,
                            },
                        },
                    },
                    "throttled": {
                        "label": "Throttled (6x CPU / Fast 3G)",
                        "metrics": {
                            "warm_app_switch_p95_ms": {
                                "value": throttled_switch,
                                "unit": "ms",
                                "samples": 18,
                            },
                            "cold_reload_fmp_ms": {
                                "value": throttled_reload,
                                "unit": "ms",
                                "samples": 3,
                            },
                        },
                    },
                },
            },
        )

    def _run(
        self,
        args: list[str],
        *,
        expect_rc: int = 0,
        extra_env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        env = {
            "PATH": f"{self.mock_bin}{os.pathsep}{os.environ.get('PATH', '')}",
            "HOME": os.environ.get("HOME", str(self.root)),
            "MOCK_GH_STATE": str(self.gh_state),
            "MOCK_GH_LOG": str(self.gh_log),
        }
        if extra_env:
            env.update(extra_env)
        proc = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), *args],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        if proc.returncode != expect_rc:
            self.fail(
                f"Expected exit code {expect_rc}, got {proc.returncode}\n"
                f"ARGS: {args}\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        return proc

    def test_single_breach_does_not_open_issue_and_second_breach_opens_single_issue(self) -> None:
        # Baseline for loadgate.list_p95_ms is 100.0 -> 1.5x threshold is 150.0.
        # Run 1: single noisy spike (160.0 > 150.0) must NOT create an issue.
        lg1 = self._write_loadgate("r1", list_p95=160.0, search_p95=210.0)
        rep1 = self.root / "rep1.json"
        self._run(
            [
                "--loadgate-json", str(lg1),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--report-out", str(rep1),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "1001",
                "--sha", "aaa1111",
                "--timestamp", "2026-12-20T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(state["issues"], [], "Single noisy breach must not file an issue")
        data1 = json.loads(rep1.read_text(encoding="utf-8"))
        self.assertEqual(data1["metrics"]["loadgate.list_p95_ms"]["status"], "breach_pending")
        self.assertEqual(data1["metrics"]["loadgate.list_p95_ms"]["consecutive_breaches"], 1)

        # Run 2: second consecutive breach (175.0 > 150.0) MUST file one issue.
        lg2 = self._write_loadgate("r2", list_p95=175.0, search_p95=205.0)
        rep2 = self.root / "rep2.json"
        self._run(
            [
                "--loadgate-json", str(lg2),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--report-out", str(rep2),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "1002",
                "--sha", "bbb2222",
                "--timestamp", "2026-12-21T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        iss = state["issues"][0]
        self.assertEqual(iss["title"], "Performance drift: loadgate.list_p95_ms")
        self.assertEqual(iss["state"], "open")
        self.assertEqual(sorted(iss["labels"]), ["bug", "needs-triage"])
        self.assertIn("<!-- perf-drift-run:1002:loadgate.list_p95_ms -->", iss["body"])
        self.assertIn("175.0", iss["body"])
        self.assertIn("150.0", iss["body"])

        # Re-running the exact same run_id (1002) MUST be strictly idempotent (no duplicate issue or comment).
        self._run(
            [
                "--loadgate-json", str(lg2),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "1002",
                "--sha", "bbb2222",
                "--timestamp", "2026-12-21T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(state["issues"][0]["comments"], [])

        # Run 3: third consecutive breach (185.0 > 150.0) updates the SAME single issue via comment.
        lg3 = self._write_loadgate("r3", list_p95=185.0, search_p95=200.0)
        self._run(
            [
                "--loadgate-json", str(lg3),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "1003",
                "--sha", "ccc3333",
                "--timestamp", "2026-12-22T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(len(state["issues"][0]["comments"]), 1)
        self.assertIn("<!-- perf-drift-run:1003:loadgate.list_p95_ms -->", state["issues"][0]["comments"][0]["body"])
        self.assertIn("185.0", state["issues"][0]["comments"][0]["body"])

    def test_auto_closes_only_after_two_consecutive_recoveries(self) -> None:
        # Open issue via two breaches: 160 -> 170.
        for idx, val in enumerate((160.0, 170.0), start=1):
            lg = self._write_loadgate(f"b{idx}", list_p95=val, search_p95=190.0)
            self._run(
                [
                    "--loadgate-json", str(lg),
                    "--baseline-file", str(self.baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"200{idx}",
                    "--timestamp", f"2026-12-2{idx}T09:00:00Z",
                ]
            )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(state["issues"][0]["state"], "open")

        # Recovery 1 (150.0 == exactly 1.5x -> <= threshold -> recovery #1): issue MUST stay open.
        lg_rec1 = self._write_loadgate("rec1", list_p95=150.0, search_p95=190.0)
        self._run(
            [
                "--loadgate-json", str(lg_rec1),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "2003",
                "--timestamp", "2026-12-23T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(state["issues"][0]["state"], "open", "1 recovery must not close the issue")
        self.assertEqual(state["issues"][0]["comments"], [])

        # Recovery 2 (120.0 <= 150.0 -> 2nd consecutive recovery): issue MUST auto-close!
        lg_rec2 = self._write_loadgate("rec2", list_p95=120.0, search_p95=190.0)
        self._run(
            [
                "--loadgate-json", str(lg_rec2),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "2004",
                "--timestamp", "2026-12-24T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(state["issues"][0]["state"], "closed")
        self.assertEqual(state["issues"][0]["close_reason"], "completed")
        self.assertEqual(len(state["issues"][0]["comments"]), 1)
        self.assertIn("2 consecutive", state["issues"][0]["comments"][0]["body"])
        self.assertIn("<!-- perf-drift-run:2004:loadgate.list_p95_ms -->", state["issues"][0]["comments"][0]["body"])

    def test_interrupted_recovery_resets_counter(self) -> None:
        # Open issue: 165 -> 170 -> recover once (110) -> spike once (165) -> recover once (110) => still open!
        vals = [165.0, 170.0, 110.0, 165.0, 110.0]
        for idx, val in enumerate(vals, start=1):
            lg = self._write_loadgate(f"flap{idx}", list_p95=val, search_p95=190.0)
            self._run(
                [
                    "--loadgate-json", str(lg),
                    "--baseline-file", str(self.baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"300{idx}",
                    "--timestamp", f"2026-12-1{idx}T09:00:00Z",
                ]
            )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(state["issues"][0]["state"], "open")
        # Only the initial create happened; neither the 1-run spike nor the 1-run recoveries commented/closed.
        self.assertEqual(state["issues"][0]["comments"], [])

    def test_bootstrap_baseline_from_initial_runs_without_false_alerts(self) -> None:
        # Web perf metrics have NO entry in baseline.json; they must bootstrap over 3 initial runs
        # cleanly without false alerts, even if run 2 or 3 is higher than run 1.
        # Bootstrap runs: 100, 200, 120 -> median = 120.0 -> 1.5x threshold = 180.0.
        for idx, reload_ms in enumerate((100.0, 200.0, 120.0), start=1):
            wp = self._write_web_perf(f"boot{idx}", throttled_reload=reload_ms)
            rep = self.root / f"boot-rep{idx}.json"
            self._run(
                [
                    "--web-perf-json", str(wp),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--report-out", str(rep),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"400{idx}",
                    "--min-baseline-runs", "3",
                    "--timestamp", f"2026-12-0{idx}T09:00:00Z",
                ]
            )
            self.assertEqual(self._read_gh_state()["issues"], [], f"No alerts during bootstrap run {idx}")

        hist = json.loads(self.history.read_text(encoding="utf-8"))
        b = hist["runners"]["github-ubuntu-latest"]["baselines"]["web.throttled.cold_reload_fmp_ms"]
        self.assertAlmostEqual(b["value"], 120.0)
        self.assertEqual(b["source"], "history_bootstrap")

        # Run 4 (190.0 > 180.0): 1st post-bootstrap breach -> still no alert.
        wp4 = self._write_web_perf("boot4", throttled_reload=190.0)
        self._run(
            [
                "--web-perf-json", str(wp4),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "4004",
                "--min-baseline-runs", "3",
                "--timestamp", "2026-12-04T09:00:00Z",
            ]
        )
        self.assertEqual(self._read_gh_state()["issues"], [])

        # Run 5 (195.0 > 180.0): 2nd consecutive post-bootstrap breach -> files issue!
        wp5 = self._write_web_perf("boot5", throttled_reload=195.0)
        self._run(
            [
                "--web-perf-json", str(wp5),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "4005",
                "--min-baseline-runs", "3",
                "--timestamp", "2026-12-05T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(state["issues"][0]["title"], "Performance drift: web.throttled.cold_reload_fmp_ms")

    def test_dry_run_never_mutates_github_issues(self) -> None:
        # Seed history with 1 prior breach so current run would be breach #2.
        lg1 = self._write_loadgate("dry1", list_p95=170.0, search_p95=190.0)
        self._run(
            [
                "--loadgate-json", str(lg1),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--run-id", "5001",
                "--dry-run",
                "--timestamp", "2026-12-20T09:00:00Z",
            ]
        )
        lg2 = self._write_loadgate("dry2", list_p95=180.0, search_p95=190.0)
        proc = self._run(
            [
                "--loadgate-json", str(lg2),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "5002",
                "--dry-run",
                "--timestamp", "2026-12-21T09:00:00Z",
            ]
        )
        self.assertIn("[dry-run] create: Performance drift: loadgate.list_p95_ms", proc.stdout)
        self.assertEqual(self._read_gh_state()["issues"], [])
        calls = self._read_gh_calls()
        # Only read-only `issue list` may be called during --dry-run with --repo.
        self.assertTrue(all(c[:2] == ["issue", "list"] for c in calls), f"Unexpected mutating gh calls: {calls}")

    def test_rolling_history_retention_preserves_bootstrapped_baseline(self) -> None:
        for idx in range(1, 7):
            wp = self._write_web_perf(f"ret{idx}", throttled_reload=100.0 + idx)
            self._run(
                [
                    "--web-perf-json", str(wp),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--run-id", f"600{idx}",
                    "--min-baseline-runs", "3",
                    "--max-history", "4",
                    "--dry-run",
                    "--timestamp", f"2026-12-0{idx}T09:00:00Z",
                ]
            )
        hist = json.loads(self.history.read_text(encoding="utf-8"))
        runner_hist = hist["runners"]["github-ubuntu-latest"]
        self.assertEqual([r["run_id"] for r in runner_hist["runs"]], ["6003", "6004", "6005", "6006"])
        # Bootstrapped baseline from runs 6001..6003 (101, 102, 103 -> median 102) must still be preserved!
        self.assertAlmostEqual(runner_hist["baselines"]["web.throttled.cold_reload_fmp_ms"]["value"], 102.0)

    def test_per_endpoint_static_baseline_and_summary_markdown(self) -> None:
        # /api/v1/notes?preview=true baseline is 40.0 -> 1.5x threshold is 60.0.
        summary_path = self.root / "summary.md"
        for idx, notes_p95 in enumerate((65.0, 70.0), start=1):
            lg = self._write_loadgate(f"ep{idx}", list_p95=90.0, search_p95=180.0, notes_p95=notes_p95)
            self._run(
                [
                    "--loadgate-json", str(lg),
                    "--baseline-file", str(self.baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--summary-out", str(summary_path),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"700{idx}",
                    "--timestamp", f"2026-12-2{idx}T09:00:00Z",
                ]
            )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(state["issues"][0]["title"], "Performance drift: loadgate.endpoint./api/v1/notes?preview=true")
        md = summary_path.read_text(encoding="utf-8")
        self.assertIn("Nightly Performance Drift Summary", md)
        self.assertIn("loadgate.endpoint./api/v1/notes?preview=true", md)

    def test_invalid_inputs_fail_clearly(self) -> None:
        # Missing measurement inputs
        self._run(["--run-id", "8001", "--dry-run"], expect_rc=1)
        # Missing repo when not dry-run
        lg = self._write_loadgate("inv1", list_p95=90.0, search_p95=180.0)
        self._run(["--loadgate-json", str(lg), "--run-id", "8002"], expect_rc=1)
        # Invalid run-id with comment terminator
        self._run(["--loadgate-json", str(lg), "--run-id", "bad-->id", "--dry-run"], expect_rc=1)
        # Invalid threshold multiplier < 1
        self._run(["--loadgate-json", str(lg), "--run-id", "8003", "--threshold-multiplier", "0.9", "--dry-run"], expect_rc=1)

    def test_exact_boundary_prefix_matching_does_not_collide_between_metrics(self) -> None:
        # Pre-seed an open issue for a metric that is a prefix of another metric name.
        self._write_json(
            self.gh_state,
            {
                "next_number": 10,
                "issues": [
                    {
                        "number": 9,
                        "state": "open",
                        "title": "Performance drift: loadgate.endpoint./api/v1/drive/items?recursive=true",
                        "labels": ["bug", "needs-triage"],
                        "body": "existing",
                        "comments": [],
                    }
                ],
            },
        )
        # Breach a different metric whose title is a prefix of #9's title:
        # `loadgate.endpoint./api/v1/drive/items` vs `loadgate.endpoint./api/v1/drive/items?recursive=true`
        custom_baseline = self.root / "prefix-baseline.json"
        self._write_json(
            custom_baseline,
            {
                "headroom": 1.5,
                "min_headroom_ms": 0,
                "runners": {
                    "github-ubuntu-latest": {
                        "recorded_at": "2026-12-03T15:44:11Z",
                        "list_p95_ms": 100.0,
                        "search_p95_ms": 200.0,
                        "endpoint_p95_ms": {
                            "/api/v1/drive/items": 20.0,
                        },
                    }
                },
            },
        )
        for idx, val in enumerate((35.0, 40.0), start=1):
            lg = self._write_json(
                self.root / f"pref{idx}.json",
                {
                    "runner": "github-ubuntu-latest",
                    "list": {
                        "samples": 200,
                        "p95_ms": 90.0,
                        "endpoint_p95_ms": {"/api/v1/drive/items": val},
                    },
                    "search": {"samples": 200, "p95_ms": 180.0},
                },
            )
            self._run(
                [
                    "--loadgate-json", str(lg),
                    "--baseline-file", str(custom_baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"900{idx}",
                    "--timestamp", f"2026-12-2{idx}T09:00:00Z",
                ]
            )
        state = self._read_gh_state()
        titles = [iss["title"] for iss in state["issues"]]
        self.assertIn("Performance drift: loadgate.endpoint./api/v1/drive/items", titles)
        self.assertEqual(len(state["issues"]), 2, "Prefix-similar metrics must NOT collide on existing issues")

    def test_rerunning_first_breach_same_run_id_does_not_trigger_second_breach(self) -> None:
        lg = self._write_loadgate("same1", list_p95=175.0, search_p95=190.0)
        for _ in range(3):
            self._run(
                [
                    "--loadgate-json", str(lg),
                    "--baseline-file", str(self.baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", "11001",
                    "--timestamp", "2026-12-24T09:00:00Z",
                ]
            )
        self.assertEqual(self._read_gh_state()["issues"], [])
        hist = json.loads(self.history.read_text(encoding="utf-8"))
        self.assertEqual(len(hist["runners"]["github-ubuntu-latest"]["runs"]), 1)

    def test_dry_run_close_preview_leaves_open_issue_untouched(self) -> None:
        # Open an issue first via 2 live breaches.
        for idx, val in enumerate((165.0, 175.0), start=1):
            lg = self._write_loadgate(f"dc{idx}", list_p95=val, search_p95=190.0)
            self._run(
                [
                    "--loadgate-json", str(lg),
                    "--baseline-file", str(self.baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"1200{idx}",
                    "--timestamp", f"2026-12-2{idx}T09:00:00Z",
                ]
            )
        # Now run 2 recoveries in --dry-run mode.
        self.gh_log.unlink(missing_ok=True)
        for idx, val in enumerate((120.0, 115.0), start=3):
            lg = self._write_loadgate(f"dc{idx}", list_p95=val, search_p95=190.0)
            proc = self._run(
                [
                    "--loadgate-json", str(lg),
                    "--baseline-file", str(self.baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"1200{idx}",
                    "--dry-run",
                    "--timestamp", f"2026-12-2{idx}T09:00:00Z",
                ]
            )
        self.assertIn("[dry-run] close #1: Performance drift: loadgate.list_p95_ms", proc.stdout)
        state = self._read_gh_state()
        self.assertEqual(state["issues"][0]["state"], "open")
        calls = self._read_gh_calls()
        self.assertTrue(all(c[:2] == ["issue", "list"] for c in calls))

    def test_partial_run_missing_web_perf_preserves_consecutive_state(self) -> None:
        # Bootstrap web perf in 2 runs (custom min-baseline-runs=2), then 1 breach, then a loadgate-only run,
        # then a 2nd web-perf breach -> must open the web-perf drift issue cleanly.
        for idx, val in enumerate((100.0, 100.0), start=1):
            wp = self._write_web_perf(f"pboot{idx}", throttled_reload=val)
            self._run(
                [
                    "--web-perf-json", str(wp),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"1300{idx}",
                    "--min-baseline-runs", "2",
                    "--timestamp", f"2026-12-0{idx}T09:00:00Z",
                ]
            )
        # Breach #1 on web perf
        wp3 = self._write_web_perf("p3", throttled_reload=170.0)
        self._run(
            [
                "--web-perf-json", str(wp3),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "13003",
                "--min-baseline-runs", "2",
                "--timestamp", "2026-12-03T09:00:00Z",
            ]
        )
        # Partial run with only loadgate (web perf failed to run)
        lg4 = self._write_loadgate("p4", list_p95=90.0, search_p95=180.0)
        self._run(
            [
                "--loadgate-json", str(lg4),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "13004",
                "--min-baseline-runs", "2",
                "--timestamp", "2026-12-04T09:00:00Z",
            ]
        )
        self.assertEqual(self._read_gh_state()["issues"], [])
        # Breach #2 on web perf -> files issue
        wp5 = self._write_web_perf("p5", throttled_reload=180.0)
        self._run(
            [
                "--web-perf-json", str(wp5),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "13005",
                "--min-baseline-runs", "2",
                "--timestamp", "2026-12-05T09:00:00Z",
            ]
        )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(state["issues"][0]["title"], "Performance drift: web.throttled.cold_reload_fmp_ms")

    def test_runner_histories_are_isolated(self) -> None:
        # Breach on local-darwin-arm64 must NOT count toward github-ubuntu-latest.
        lg_mac = self._write_loadgate("mac1", list_p95=200.0, search_p95=180.0, runner="local-darwin-arm64")
        self._run(
            [
                "--loadgate-json", str(lg_mac),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "local-darwin-arm64",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "14001",
                "--timestamp", "2026-12-20T09:00:00Z",
            ]
        )
        lg_gh = self._write_loadgate("gh1", list_p95=175.0, search_p95=180.0, runner="github-ubuntu-latest")
        self._run(
            [
                "--loadgate-json", str(lg_gh),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "14002",
                "--timestamp", "2026-12-21T09:00:00Z",
            ]
        )
        self.assertEqual(self._read_gh_state()["issues"], [])

    def test_gh_create_failure_returns_nonzero(self) -> None:
        lg1 = self._write_loadgate("err1", list_p95=165.0, search_p95=180.0)
        self._run(
            [
                "--loadgate-json", str(lg1),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "15001",
                "--timestamp", "2026-12-20T09:00:00Z",
            ]
        )
        lg2 = self._write_loadgate("err2", list_p95=175.0, search_p95=180.0)
        self._run(
            [
                "--loadgate-json", str(lg2),
                "--baseline-file", str(self.baseline),
                "--history-file", str(self.history),
                "--write-history", str(self.history),
                "--runner", "github-ubuntu-latest",
                "--repo", "tumbleweedlabs/outpost",
                "--run-id", "15002",
                "--timestamp", "2026-12-21T09:00:00Z",
            ],
            expect_rc=1,
            extra_env={"MOCK_GH_FAIL_SUBCOMMAND": "create"},
        )

    def test_min_headroom_ms_prevents_sub_20ms_jitter_alerts_while_preserving_1_5x_above_20ms(self) -> None:
        # Baseline 4ms with --min-headroom-ms 10 -> threshold is max(6ms, 14ms) = 14ms.
        # Two runs at 8ms (2.0x baseline, < 14ms) must NOT trigger an issue,
        # while two runs at 15ms (> 14ms) MUST trigger an issue.
        fast_baseline = self.root / "fast-baseline.json"
        self._write_json(
            fast_baseline,
            {
                "headroom": 1.5,
                "min_headroom_ms": 10,
                "runners": {
                    "github-ubuntu-latest": {
                        "recorded_at": "2026-12-03T15:44:11Z",
                        "metrics": {"web.idle.warm_app_switch_ms": 4.0},
                    }
                },
            },
        )
        for idx, val in enumerate((8.0, 9.0), start=1):
            m = self._write_json(
                self.root / f"fast{idx}.json",
                {"runner": "github-ubuntu-latest", "metrics": {"web.idle.warm_app_switch_ms": val}},
            )
            self._run(
                [
                    "--metrics-json", str(m),
                    "--baseline-file", str(fast_baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--min-headroom-ms", "10",
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"1600{idx}",
                    "--timestamp", f"2026-12-2{idx}T09:00:00Z",
                ]
            )
        self.assertEqual(self._read_gh_state()["issues"], [])

        for idx, val in enumerate((15.0, 16.0), start=3):
            m = self._write_json(
                self.root / f"fast{idx}.json",
                {"runner": "github-ubuntu-latest", "metrics": {"web.idle.warm_app_switch_ms": val}},
            )
            self._run(
                [
                    "--metrics-json", str(m),
                    "--baseline-file", str(fast_baseline),
                    "--history-file", str(self.history),
                    "--write-history", str(self.history),
                    "--min-headroom-ms", "10",
                    "--runner", "github-ubuntu-latest",
                    "--repo", "tumbleweedlabs/outpost",
                    "--run-id", f"1600{idx}",
                    "--timestamp", f"2026-12-2{idx}T09:00:00Z",
                ]
            )
        state = self._read_gh_state()
        self.assertEqual(len(state["issues"]), 1)
        self.assertEqual(state["issues"][0]["title"], "Performance drift: web.idle.warm_app_switch_ms")


if __name__ == "__main__":
    unittest.main()
