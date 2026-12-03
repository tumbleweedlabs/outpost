#!/usr/bin/env python3
"""Backup, restore and upgrade drill for an Outpost release candidate.

Runs the last release's binary, populates it through its own API, takes a
database backup of the stopped old-version data directory (using the old
release's `backup` command when it has one, or the candidate's `outpost backup`
for releases like v0.3.0-beta and v0.1.0-alpha that predate it, proving an older
schema can be snapshotted without migrating it), verifies the archive, restores
it onto a clean data directory (verifying wrong Master Key refusal on both
restore and startup), starts with the right Master Key, mutates files in the
Storage Backend before restarting to verify reconciliation, upgrades to the
candidate and checks the automatic pre-migration copy, rolls back and upgrades
again, and finally runs backup, verify, wrong-key refusal, restore, safety copy
preservation and post-restore reconciliation once more on the upgraded Instance.

Everything happens in a new temporary directory, kept when a step fails.
Calendar and Contacts data is created before the upgrade when the old release
has them, and after it otherwise. When the candidate has Mail, it checks Mail
opens with no Mail Accounts; --expect-mail makes a candidate without Mail fail
instead. Every wait is driven by observable process logs, HTTP responses or SSE
events; this script never sleeps.

    old=$(mktemp -d) && git archive <last release> | tar -x -C "$old"
    (cd "$old" && go build -o "$old/outpost-old" ./cmd/outpost)
    go build -o ./outpost-candidate ./cmd/outpost
    python3 -I scripts/test-release-upgrade.py "$old/outpost-old" ./outpost-candidate [--expect-mail]

OUTPOST_UPGRADE_EXPECT_SCHEMA is the candidate's newest migration number; the
drill fails unless the upgrade ends on it. OUTPOST_UPGRADE_PORT picks the port
(default 18081). Both binaries run with no inherited OUTPOST_* settings, so
they use only the temporary data directories and local storage.
"""
import base64
import glob
import hashlib
import hmac
import http.cookiejar
import json
import os
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

PW_ADMIN = "probe admin password 1"
PW_BOB = "probe bob password 1"
FILE_BYTES = b"bytes written by the old release\n"
STALE_BYTES = b"bytes to remove from storage backend before reconcile\n"
ADDED_BYTES = b"bytes added in storage backend before upgrade reconcile\n"
POST_RESTORE_BYTES = b"bytes added in storage backend before post-upgrade restore\n"
NOTE = "\ufeff# Field notes\r\nlanternmoss line one\r\nline two\r\n"
SHARE_PW = "share password 1"
RECONCILE_LOG_MSG = '"msg":"completed post-restore Storage Backend reconciliation"'
RECONCILE_JOB_KIND = "backup.restore_reconcile"
DRIFT_BOOK_NAME = "Post-backup drift"


def log(*args):
    print(*args, flush=True)


def clean_env(data_dir=None, public_url=None, extra_env=None):
    """Returns a copy of os.environ with all OUTPOST_* variables stripped."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("OUTPOST_")}
    if data_dir is not None:
        env["OUTPOST_DATA_DIR"] = data_dir
    if public_url is not None:
        env["OUTPOST_PUBLIC_URL"] = public_url
    if extra_env:
        env.update(extra_env)
    return env


def totp(secret, step):
    key = base64.b32decode(secret.upper() + "=" * (-len(secret) % 8))
    mac = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    o = mac[-1] & 15
    return "%06d" % ((struct.unpack(">I", mac[o:o + 4])[0] & 0x7FFFFFFF) % 1000000)


def next_totp_step(last_step, now=None):
    """Returns a valid RFC 6238 step strictly greater than last_step within the
    server's [cur, cur + 1] window so TOTP verification never sleeps or flakes
    on a 30-second boundary."""
    cur = int(time.time() if now is None else now) // 30
    step = cur if last_step is None else max(cur, last_step + 1)
    if step > cur + 1:
        raise RuntimeError(f"TOTP step {step} exceeds +1 skew window for current step {cur}")
    return step


def make_wrong_master_key(raw_key_text):
    """Builds a syntactically valid 32-byte Master Key with the same key_id as
    raw_key_text but flipped key material so AEAD DEK unwrapping fails with a
    real Master Key mismatch instead of a parse error."""
    entry = None
    for line in raw_key_text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        entry = s.split(",", 1)[0].strip()
        break
    if not entry:
        raise ValueError("empty master key file")
    if ":" in entry:
        key_id, encoded = (part.strip() for part in entry.split(":", 1))
    else:
        key_id, encoded = None, entry
    if len(encoded) == 64:
        try:
            raw = bytes.fromhex(encoded)
        except ValueError:
            raw = base64.b64decode(encoded)
    else:
        raw = base64.b64decode(encoded)
    if len(raw) != 32:
        raise ValueError(f"unexpected master key length {len(raw)}")
    wrong = bytes([raw[0] ^ 0xFF]) + raw[1:]
    wrong_b64 = base64.b64encode(wrong).decode("ascii")
    return f"{key_id}:{wrong_b64}" if key_id else wrong_b64


def parse_sse_events(resp):
    """Yields (event_name, data) pairs from a text/event-stream HTTPResponse."""
    event_name = "message"
    data_lines = []
    while True:
        raw = resp.readline()
        if not raw:
            break
        line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
        if line == "":
            if data_lines:
                yield event_name, "\n".join(data_lines)
                event_name = "message"
                data_lines = []
            continue
        if line.startswith(":"):
            continue
        if ":" in line:
            field, value = line.split(":", 1)
            if value.startswith(" "):
                value = value[1:]
        else:
            field, value = line, ""
        if field == "event":
            event_name = value
        elif field == "data":
            data_lines.append(value)


def schema(path):
    """Returns the schema version, quick_check result and account rows."""
    c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        v = c.execute("SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").fetchone()[0]
        ok = c.execute("PRAGMA quick_check").fetchone()[0]
        rows = c.execute("SELECT id, email, password_hash FROM users ORDER BY id").fetchall()
        return v, ok, rows
    finally:
        c.close()


def user_storage_slug(db_path, user_id):
    c = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        row = c.execute("SELECT storage_slug FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row or not row[0]:
            raise SystemExit(f"FAIL missing storage_slug for user {user_id} in {db_path}")
        return row[0]
    finally:
        c.close()


def db_has_address_book(db_path, name):
    c = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        row = c.execute("SELECT 1 FROM address_books WHERE name = ? LIMIT 1", (name,)).fetchone()
        return row is not None
    finally:
        c.close()


class Client:
    def __init__(self, base):
        self.base = base
        self.jar = http.cookiejar.CookieJar()
        self.op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def req(self, method, path, body=None, ctype="application/json", headers=None, auth=None, want=None):
        data = None
        h = {"Origin": self.base}
        if body is not None:
            data = json.dumps(body).encode() if ctype == "application/json" else body
            h["Content-Type"] = ctype
        if auth:
            h["Authorization"] = "Basic " + base64.b64encode(f"{auth[0]}:{auth[1]}".encode()).decode()
        h.update(headers or {})
        r = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with self.op.open(r, timeout=60) as resp:
                status, raw = resp.status, resp.read()
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()
        if want is not None and status != want:
            raise SystemExit(f"FAIL {method} {path}: {status} {raw[:400]!r}")
        return status, raw

    def json(self, *args, **kwargs):
        return json.loads(self.req(*args, **kwargs)[1])

    def open_sse(self, path, timeout=60):
        req = urllib.request.Request(
            self.base + path,
            method="GET",
            headers={"Origin": self.base, "Accept": "text/event-stream"},
        )
        resp = self.op.open(req, timeout=timeout)
        if resp.status != 200:
            body = resp.read()[:400]
            resp.close()
            raise SystemExit(f"FAIL SSE {path}: {resp.status} {body!r}")
        return resp


class ServerProcess:
    """Runs an Outpost server with a pipe reader thread so waits block on log
    events instead of sleeping."""

    def __init__(self, proc, name, logpath):
        self.proc = proc
        self.name = name
        self.logpath = logpath
        self._cond = threading.Condition()
        self._lines = []
        self._eof = False
        self._thread = threading.Thread(target=self._pump, daemon=True)
        self._thread.start()

    def _pump(self):
        with open(self.logpath, "w", encoding="utf-8") as logf:
            try:
                for line in self.proc.stdout:
                    logf.write(line)
                    logf.flush()
                    with self._cond:
                        self._lines.append(line)
                        self._cond.notify_all()
            finally:
                try:
                    self.proc.stdout.close()
                except Exception:
                    pass
                with self._cond:
                    self._eof = True
                    self._cond.notify_all()

    def wait_for_log(self, predicate, desc, timeout=120):
        deadline = time.monotonic() + timeout
        checked = 0
        with self._cond:
            while True:
                while checked < len(self._lines):
                    line = self._lines[checked]
                    checked += 1
                    if predicate(line):
                        return line
                if self._eof:
                    tail = "".join(self._lines[-20:])
                    raise SystemExit(f"FAIL {self.name} exited before {desc}; see {self.logpath}\n{tail}")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    tail = "".join(self._lines[-20:])
                    raise SystemExit(f"FAIL {self.name} timed out waiting for {desc}; see {self.logpath}\n{tail}")
                self._cond.wait(timeout=remaining)

    def stop(self):
        self.proc.terminate()
        self.proc.wait(timeout=120)
        self._thread.join(timeout=30)

    def kill(self):
        self.proc.kill()
        self.proc.wait(timeout=30)
        self._thread.join(timeout=10)


class Drill:
    def __init__(self, old_bin, new_bin, work_dir, port=18081, expect_schema=0, expect_mail=False):
        self.old_bin = os.path.abspath(old_bin)
        self.new_bin = os.path.abspath(new_bin)
        self.work = work_dir
        self.port = port
        self.expect_schema = expect_schema
        self.expect_mail = expect_mail
        self.base = f"http://localhost:{port}"
        self.running = []

    def cleanup_processes(self):
        for srv in list(self.running):
            try:
                srv.kill()
            finally:
                if srv in self.running:
                    self.running.remove(srv)

    def run_cli(self, binary, args, data_dir=None, extra_env=None, want_ok=True):
        env = clean_env(
            data_dir=data_dir,
            public_url=self.base if data_dir is not None else None,
            extra_env=extra_env,
        )
        proc = subprocess.run(
            [binary, *args],
            env=env,
            cwd=self.work,
            capture_output=True,
            text=True,
            timeout=120,
        )
        if want_ok is True and proc.returncode != 0:
            raise SystemExit(
                f"FAIL CLI {os.path.basename(binary)} {' '.join(args)} exited {proc.returncode}:\n"
                f"stdout: {proc.stdout[:600]}\nstderr: {proc.stderr[:600]}"
            )
        if want_ok is False and proc.returncode == 0:
            raise SystemExit(
                f"FAIL CLI {os.path.basename(binary)} {' '.join(args)} unexpectedly succeeded:\n"
                f"stdout: {proc.stdout[:600]}\nstderr: {proc.stderr[:600]}"
            )
        return proc

    def supports_backup(self, binary):
        return self.run_cli(binary, ["backup", "--help"], want_ok=None).returncode == 0

    def start(self, binary, name, data_dir, extra_env=None):
        """Starts binary on self.port and returns once its own listening log
        line is emitted and /readyz answers 200."""
        logpath = os.path.join(self.work, f"{name}.log")
        env = clean_env(data_dir=data_dir, public_url=self.base, extra_env=extra_env)
        env["OUTPOST_LISTEN_ADDR"] = f"127.0.0.1:{self.port}"
        proc = subprocess.Popen(
            [binary, "serve"],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd=self.work,
            text=True,
            bufsize=1,
        )
        srv = ServerProcess(proc, name, logpath)
        self.running.append(srv)
        listening = f'"addr":"127.0.0.1:{self.port}"'
        srv.wait_for_log(
            lambda line: '"msg":"listening"' in line and listening in line,
            "server listening",
        )
        try:
            with urllib.request.urlopen(self.base + "/readyz", timeout=120) as resp:
                if resp.status != 200:
                    raise SystemExit(f"FAIL {name} /readyz returned {resp.status}; see {logpath}")
        except Exception as exc:
            raise SystemExit(f"FAIL {name} /readyz failed: {exc}; see {logpath}") from exc
        return srv

    def start_expect_refusal(self, binary, name, data_dir, extra_env=None, expect_substr="master key mismatch"):
        """Starts binary expecting it to refuse startup and exit non-zero.
        Fails immediately if the server emits its listening log line."""
        logpath = os.path.join(self.work, f"{name}.log")
        env = clean_env(data_dir=data_dir, public_url=self.base, extra_env=extra_env)
        env["OUTPOST_LISTEN_ADDR"] = f"127.0.0.1:{self.port}"
        proc = subprocess.Popen(
            [binary, "serve"],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd=self.work,
            text=True,
            bufsize=1,
        )
        srv = ServerProcess(proc, name, logpath)
        try:
            deadline = time.monotonic() + 120
            checked = 0
            with srv._cond:
                while True:
                    while checked < len(srv._lines):
                        line = srv._lines[checked]
                        checked += 1
                        if '"msg":"listening"' in line:
                            srv.kill()
                            raise SystemExit(
                                f"FAIL {name} started listening instead of refusing startup; see {logpath}"
                            )
                    if srv._eof:
                        break
                    rem = deadline - time.monotonic()
                    if rem <= 0:
                        srv.kill()
                        raise SystemExit(f"FAIL {name} did not refuse startup within 120s; see {logpath}")
                    srv._cond.wait(timeout=rem)
            rc = proc.wait(timeout=30)
            srv._thread.join(timeout=10)
            out = "".join(srv._lines)
        finally:
            if proc.poll() is None:
                srv.kill()
        if rc == 0:
            raise SystemExit(f"FAIL {name} unexpectedly exited 0; see {logpath}")
        if expect_substr and expect_substr.lower() not in out.lower():
            raise SystemExit(f"FAIL {name} refusal log missing {expect_substr!r}; see {logpath}\n{out[:600]}")
        return out

    def stop(self, srv):
        srv.stop()
        if srv in self.running:
            self.running.remove(srv)

    def client(self):
        return Client(self.base)

    def login(self, secret=None, totp_step=None, recovery=None, ident="admin", pw=PW_ADMIN, expect_mfa=False):
        c = self.client()
        if expect_mfa and recovery:
            st, raw = c.req("POST", "/api/v1/auth/login", {"identifier": ident, "password": pw})
            if st != 200 or not json.loads(raw).get("mfa_token"):
                raise SystemExit(f"FAIL login {ident}: password-only login did not require MFA: {st} {raw!r}")
        body = {"identifier": ident, "password": pw}
        if recovery:
            body["recovery_code"] = recovery
        st, raw = c.req("POST", "/api/v1/auth/login", body)
        resp = json.loads(raw)
        if st != 200:
            raise SystemExit(f"FAIL login {ident}: {st} {raw!r}")
        if secret and not recovery:
            if not resp.get("mfa_token"):
                raise SystemExit(f"FAIL login {ident}: TOTP was not asked for: {raw!r}")
            code = totp(secret, totp_step)
            c.req("POST", "/api/v1/auth/login/totp", {"mfa_token": resp["mfa_token"], "code": code}, want=200)
        elif resp.get("mfa_token"):
            raise SystemExit(f"FAIL login {ident}: unexpected second step: {raw!r}")
        return c

    def me_id(self, client):
        me = client.json("GET", "/api/v1/me", want=200)
        return me["user"]["id"] if "user" in me else me["id"]

    def check_carryover(self, state, admin, label):
        bob = self.login(ident="bob", pw=PW_BOB)
        assert self.me_id(admin) == state["admin_id"]
        _, raw = admin.req("GET", f"/api/v1/drive/items/{state['file_id']}/download", want=200)
        assert raw == FILE_BYTES, raw
        st, _ = bob.req("GET", f"/api/v1/drive/items/{state['file_id']}/download")
        assert st == 404, st
        anon = self.client()
        _, raw = anon.req("GET", f"/api/v1/public/shares/{state['share_token']}/download", want=200)
        assert raw == FILE_BYTES
        st, _ = anon.req("GET", f"/api/v1/public/shares/{state['pshare_token']}/download")
        assert st in (401, 403), st
        anon.req("POST", f"/api/v1/public/shares/{state['pshare_token']}/unlock", {"password": SHARE_PW}, want=204)
        _, raw = anon.req("GET", f"/api/v1/public/shares/{state['pshare_token']}/download", want=200)
        assert raw == FILE_BYTES
        log(f"  {label}: both accounts sign in, file bytes, Workspace isolation and both Share Links OK")

    def add_calendar_and_contact(self, admin, label):
        """Creates a Calendar with an event and an Address Book with a Contact.
        Returns None when this build has no Calendar."""
        st, raw = admin.req("POST", "/api/v1/calendars", {"name": label})
        if st == 404:
            return None
        if st != 201:
            raise SystemExit(f"FAIL create calendar {st} {raw!r}")
        cal = json.loads(raw)
        ev = admin.json(
            "POST",
            "/api/v1/calendar/events",
            {"calendar_id": cal["id"], "summary": "Probe fernquill", "start": "2027-03-14"},
            want=201,
        )
        book = admin.json("POST", "/api/v1/address-books", {"name": "Family"}, want=201)
        ct = admin.json(
            "POST",
            f"/api/v1/address-books/{book['id']}/contacts",
            {"first_name": "Wren", "last_name": "Fernquill"},
            want=201,
        )
        return {"cal": cal, "ev": ev, "book": book, "ct": ct}

    def check_calendar_and_contact(self, admin, app_password, pim):
        dav = admin.json("GET", "/api/v1/me/dav", want=200)
        user = dav["username"]
        cal, ev, book, ct = pim["cal"], pim["ev"], pim["book"], pim["ct"]
        _, ics = admin.req("GET", f"/dav/{user}/calendars/{cal['slug']}/{ev['id']}.ics", auth=(user, app_password), want=200)
        _, vcf = admin.req("GET", f"/dav/{user}/contacts/{book['slug']}/{ct['id']}.vcf", auth=(user, app_password), want=200)
        assert b"SUMMARY:Probe fernquill" in ics and b"FN:Wren Fernquill" in vcf
        found = admin.json("GET", "/api/v1/search?q=fernquill", want=200)
        assert [x["id"] for x in found["calendar"]] == [ev["id"]] and [x["id"] for x in found["contacts"]] == [ct["id"]], found

    def check_mail_without_accounts(self, admin):
        caps = admin.json("GET", "/api/v1/me/capabilities", want=200)
        features = caps.get("features", {})
        if "mail" not in features and not self.expect_mail:
            return False
        assert features.get("mail") is True, caps
        for path in ("/api/v1/mail/accounts", "/api/v1/mail/conversations", "/api/v1/mail/folders"):
            body = admin.json("GET", path, want=200)
            assert body.get("items") == [], (path, body)
        found = admin.json("GET", "/api/v1/search?q=fernquill", want=200)
        assert found.get("mail") == [], found
        return True

    def drive_items_by_name(self, admin):
        page = admin.json("GET", "/api/v1/drive/items?limit=200", want=200)
        return {item["name"]: item for item in page.get("items", [])}

    def find_new_reconcile_job(self, admin, prev_job_ids):
        page = admin.json("GET", "/api/v1/admin/jobs?queue=maintenance&limit=200", want=200)
        for item in page.get("items", []):
            if item.get("kind") == RECONCILE_JOB_KIND and item.get("id") not in prev_job_ids:
                return item
        return None

    def wait_for_restore_reconcile(self, srv, admin, data_dir, prev_job_ids):
        """Waits on the server log pipe and Admin Jobs/SSE state until
        backup.restore_reconcile succeeds and the marker file is cleared."""
        srv.wait_for_log(lambda line: RECONCILE_LOG_MSG in line, "post-restore reconcile completion")
        marker = os.path.join(data_dir, "restore_reconcile")
        if os.path.exists(marker):
            raise SystemExit(f"FAIL restore_reconcile marker still exists after reconcile log: {marker}")

        job = self.find_new_reconcile_job(admin, prev_job_ids)
        if job is not None:
            if job["status"] == "failed":
                raise SystemExit(f"FAIL {RECONCILE_JOB_KIND} job failed: {job!r}")
            if job["status"] == "succeeded":
                return job["id"]

        # Subscribe to the Admin SSE stream before re-checking stored job state
        # so the transition from running -> succeeded cannot be missed.
        resp = admin.open_sse("/api/v1/admin/events", timeout=120)
        try:
            job = self.find_new_reconcile_job(admin, prev_job_ids)
            if job is not None:
                if job["status"] == "failed":
                    raise SystemExit(f"FAIL {RECONCILE_JOB_KIND} job failed: {job!r}")
                if job["status"] == "succeeded":
                    return job["id"]
            for event_name, data in parse_sse_events(resp):
                if event_name != "job.updated":
                    continue
                payload = json.loads(data)
                j = payload.get("job") or {}
                if j.get("kind") != RECONCILE_JOB_KIND or j.get("id") in prev_job_ids:
                    continue
                if j.get("status") == "failed":
                    raise SystemExit(f"FAIL {RECONCILE_JOB_KIND} job failed: {j!r}")
                if j.get("status") == "succeeded":
                    return j["id"]
        finally:
            resp.close()
        raise SystemExit(f"FAIL Admin SSE stream ended before {RECONCILE_JOB_KIND} succeeded")

    def wait_for_drive_reconciled(self, admin, present_names, absent_names):
        """Waits on the per-User SSE stream until the server's own startup scan
        lists every name in present_names and omits every name in absent_names."""
        def satisfied():
            items = self.drive_items_by_name(admin)
            if all(n in items for n in present_names) and all(n not in items for n in absent_names):
                return items
            return None

        items = satisfied()
        if items is not None:
            return items

        resp = admin.open_sse("/api/v1/events", timeout=120)
        try:
            items = satisfied()
            if items is not None:
                return items
            for _event_name, _data in parse_sse_events(resp):
                items = satisfied()
                if items is not None:
                    return items
        finally:
            resp.close()
        raise SystemExit(f"FAIL Drive SSE stream ended before {present_names} present and {absent_names} absent")

    def verify_backup_archive(self, archive_path, want_schema, want_sha256):
        proc = self.run_cli(self.new_bin, ["backup", "verify", "--json", archive_path])
        res = json.loads(proc.stdout)
        assert res.get("verified") is True, res
        assert res.get("integrity_check") == "ok", res
        assert res.get("schema_version") == want_schema, (res, want_schema)
        assert res.get("database_sha256") == want_sha256, (res, want_sha256)
        return res

    def run(self):
        old_data = os.path.join(self.work, "data-old")
        clean_data = os.path.join(self.work, "data-clean")
        old_backups_dir = os.path.join(self.work, "old-backups")
        os.makedirs(old_data)
        os.makedirs(old_backups_dir)
        state = {}

        log("Phase 1: populate the old release")
        srv = self.start(self.old_bin, "old", old_data)
        admin = self.client()
        admin.req(
            "POST",
            "/api/v1/auth/setup",
            {"email": "admin@example.test", "username": "admin", "password": PW_ADMIN},
            want=201,
        )
        state["admin_id"] = self.me_id(admin)
        enroll = admin.json("POST", "/api/v1/me/security/totp/enroll", {}, want=200)
        secret = enroll["secret"]
        totp_base_step = next_totp_step(None)
        conf = admin.json(
            "POST",
            "/api/v1/me/security/totp/confirm",
            {"code": totp(secret, totp_base_step)},
            want=200,
        )
        recovery = conf["recovery_codes"]
        assert len(recovery) >= 4, recovery
        admin.req(
            "POST",
            "/api/v1/admin/users",
            {"email": "bob@example.test", "username": "bob", "password": PW_BOB},
            want=201,
        )
        ap = admin.json("POST", "/api/v1/me/app-passwords", {"label": "Phone from old release"}, want=201)
        state["app_password"] = ap.get("password") or ap.get("secret")
        up = admin.json(
            "POST",
            "/api/v1/drive/items/upload?name=Report.txt",
            FILE_BYTES,
            ctype="application/octet-stream",
            want=201,
        )
        state["file_id"] = up["id"]
        stale = admin.json(
            "POST",
            "/api/v1/drive/items/upload?name=Stale.txt",
            STALE_BYTES,
            ctype="application/octet-stream",
            want=201,
        )
        state["stale_id"] = stale["id"]
        st, raw = admin.req("POST", "/api/v1/notes", {"name": "Field notes.md", "content": NOTE})
        if st != 201:
            raise SystemExit(f"FAIL create note {st} {raw!r}")
        state["note_id"] = json.loads(raw)["id"]
        s1 = admin.json("POST", "/api/v1/shares", {"item_id": state["file_id"], "label": "open"}, want=201)
        s2 = admin.json(
            "POST",
            "/api/v1/shares",
            {"item_id": state["file_id"], "label": "protected", "password": SHARE_PW},
            want=201,
        )
        state["share_token"] = s1["url"].rstrip("/").rsplit("/", 1)[-1]
        state["pshare_token"] = s2["url"].rstrip("/").rsplit("/", 1)[-1]
        pim = self.add_calendar_and_contact(admin, "Before upgrade")
        pim_from_old = pim is not None
        self.stop(srv)

        old_db_path = os.path.join(old_data, "outpost.db")
        old_schema, ok, users_before = schema(old_db_path)
        assert ok == "ok", ok
        admin_slug = user_storage_slug(old_db_path, state["admin_id"])
        with open(os.path.join(old_data, "master.key"), "rb") as f:
            key_before_bytes = f.read()
        wrong_master_key = make_wrong_master_key(key_before_bytes.decode("utf-8"))
        extra = ", Calendar, Contact" if pim else ""
        log(f"  populated: schema {old_schema}, quick_check {ok}, {len(users_before)} accounts, TOTP, App Password, 2 files, Note, 2 Share Links{extra}")

        log("Phase 2: back up the stopped old-version data directory and verify the archive")
        old_has_backup = self.supports_backup(self.old_bin)
        backup_bin = self.old_bin if old_has_backup else self.new_bin
        backup_source = "old release" if old_has_backup else "candidate (old release has no backup command)"
        bproc = self.run_cli(backup_bin, ["backup", "--json", "--output", old_backups_dir], data_dir=old_data)
        old_backup = json.loads(bproc.stdout)
        old_archive = old_backup["path"]
        assert os.path.isfile(old_archive), old_archive
        assert old_backup["schema_version"] == old_schema, (old_backup, old_schema)
        # Confirm taking a backup with the candidate did not migrate the old database.
        v_after_backup, ok_after_backup, users_after_backup = schema(old_db_path)
        assert (v_after_backup, ok_after_backup, users_after_backup) == (old_schema, "ok", users_before), (
            v_after_backup,
            ok_after_backup,
        )
        self.verify_backup_archive(old_archive, old_schema, old_backup["database_sha256"])
        log(f"  backed up with {backup_source}: {os.path.basename(old_archive)} (schema {old_schema}, source DB unmigrated, verify OK)")

        log("Phase 3: restore onto a clean data directory, test wrong Master Key refusal, start with right key")
        os.makedirs(clean_data)
        shutil.copy2(os.path.join(old_data, "master.key"), os.path.join(clean_data, "master.key"))
        shutil.copytree(os.path.join(old_data, "storage"), os.path.join(clean_data, "storage"))
        clean_db_path = os.path.join(clean_data, "outpost.db")
        assert not os.path.exists(clean_db_path)

        bad_restore = self.run_cli(
            self.new_bin,
            ["restore", old_archive],
            data_dir=clean_data,
            extra_env={"OUTPOST_MASTER_KEY": wrong_master_key},
            want_ok=False,
        )
        assert "master key mismatch" in (bad_restore.stderr + bad_restore.stdout).lower(), bad_restore.stderr
        assert not os.path.exists(clean_db_path), "refused restore must not write outpost.db"

        rproc = self.run_cli(self.new_bin, ["restore", "--json", old_archive], data_dir=clean_data)
        restore_res = json.loads(rproc.stdout)
        assert restore_res["schema_version"] == old_schema, restore_res
        assert restore_res.get("audit_recorded") is True, restore_res
        assert "safety_copy" not in restore_res, f"clean restore should have no safety copy: {restore_res}"
        assert os.path.isfile(clean_db_path), clean_db_path
        assert os.path.isfile(os.path.join(clean_data, "restore_reconcile"))
        rv, rok, rusers = schema(clean_db_path)
        assert (rv, rok, rusers) == (old_schema, "ok", users_before), (rv, rok)

        self.start_expect_refusal(
            self.old_bin,
            "old-wrong-key",
            clean_data,
            extra_env={"OUTPOST_MASTER_KEY": wrong_master_key},
            expect_substr="master key mismatch",
        )
        log("  wrong Master Key refused by both restore and startup")

        srv = self.start(self.old_bin, "old-restored", clean_data)
        admin = self.login(recovery=recovery[0], expect_mfa=True)
        if old_has_backup:
            # A v1.0.0+ old release knows about restore_reconcile and consumes
            # the marker on startup; wait for it to finish cleanly before
            # stopping so Phase 4's state is deterministic.
            self.wait_for_restore_reconcile(srv, admin, clean_data, set())
        self.check_carryover(state, admin, "restored-old")
        _, stale_raw = admin.req("GET", f"/api/v1/drive/items/{state['stale_id']}/download", want=200)
        assert stale_raw == STALE_BYTES, stale_raw
        self.stop(srv)
        log("  clean restore verified with right Master Key on old release")

        log("Phase 4: mutate Storage Backend before restart, upgrade with pre-migration copy and reconcile")
        admin_storage = os.path.join(clean_data, "storage", "users", admin_slug)
        stale_disk = os.path.join(admin_storage, "Stale.txt")
        added_disk = os.path.join(admin_storage, "ReconcileAdded.txt")
        assert os.path.isfile(stale_disk), stale_disk
        os.remove(stale_disk)
        with open(added_disk, "wb") as f:
            f.write(ADDED_BYTES)

        had_reconcile_marker = os.path.isfile(os.path.join(clean_data, "restore_reconcile"))
        if old_has_backup:
            assert not had_reconcile_marker, "expected v1.0.0+ old release to clear restore_reconcile marker"
        else:
            assert had_reconcile_marker, "expected restore_reconcile marker to remain until candidate starts"

        srv = self.start(self.new_bin, "candidate", clean_data)
        backup_glob = os.path.join(clean_data, f"backups/pre-migration/outpost-pre-migration-v{old_schema}-*.db")
        backups = glob.glob(backup_glob)
        assert len(backups) <= 1, backups
        if backups:
            bv, bok, busers = schema(backups[0])
            assert (bv, bok, busers) == (old_schema, "ok", users_before), (bv, bok)
            log(f"  pre-migration copy {os.path.basename(backups[0])}: schema {bv}, quick_check {bok}, account rows match")

        admin = self.login(recovery=recovery[1], expect_mfa=True)
        seen_reconcile_jobs = set()
        if had_reconcile_marker:
            job_id = self.wait_for_restore_reconcile(srv, admin, clean_data, seen_reconcile_jobs)
            seen_reconcile_jobs.add(job_id)
            items = self.drive_items_by_name(admin)
        else:
            items = self.wait_for_drive_reconciled(admin, ["ReconcileAdded.txt"], ["Stale.txt"])

        assert "ReconcileAdded.txt" in items, items
        assert "Stale.txt" not in items, items
        assert items["Report.txt"]["id"] == state["file_id"], items["Report.txt"]
        state["added_id"] = items["ReconcileAdded.txt"]["id"]
        _, added_raw = admin.req("GET", f"/api/v1/drive/items/{state['added_id']}/download", want=200)
        assert added_raw == ADDED_BYTES, added_raw
        st, _ = admin.req("GET", f"/api/v1/drive/items/{state['stale_id']}")
        assert st == 404, f"expected removed Stale.txt to return 404, got {st}"
        log("  Storage Backend reconciliation OK: ReconcileAdded.txt indexed, Stale.txt removed, Report.txt ID preserved")

        if backups:
            # Phase 5 rolls back to backups[0] (whose totp_last_used_step is still
            # totp_base_step), so we can also exercise TOTP login right here without
            # consuming the step needed for Phase 6.
            totp_admin = self.login(secret=secret, totp_step=next_totp_step(totp_base_step))
            assert self.me_id(totp_admin) == state["admin_id"]
        self.check_carryover(state, admin, "upgraded")
        note = admin.json("GET", f"/api/v1/notes/{state['note_id']}", want=200)
        assert note["content"] == NOTE, repr(note["content"])
        dav = admin.json("GET", "/api/v1/me/dav", want=200)
        user = dav["username"]
        st, raw = admin.req(
            "PROPFIND",
            f"/dav/{user}/calendars/",
            b"",
            ctype="application/xml",
            headers={"Depth": "1"},
            auth=(user, state["app_password"]),
        )
        assert st == 207, (st, raw[:300])
        pim_label = "Calendar and Contact from the old release"
        if pim is None:
            pim = self.add_calendar_and_contact(admin, "After upgrade")
            pim_label = "Calendar and Contact made after the upgrade"
        self.check_calendar_and_contact(admin, state["app_password"], pim)
        mail = ", Mail with no Mail Accounts" if self.check_mail_without_accounts(admin) else ""
        self.stop(srv)

        v, ok, _ = schema(clean_db_path)
        assert ok == "ok", ok
        if backups:
            assert v > old_schema, (v, old_schema)
        else:
            assert v == old_schema, f"schema went from {old_schema} to {v} with no pre-migration snapshot"
            log(f"  the candidate has no new migrations (schema {v}), so it took no snapshot")
        if self.expect_schema:
            assert v == self.expect_schema, f"upgraded to schema {v}, but the candidate's newest migration is {self.expect_schema}"
        new_schema = v
        with open(os.path.join(clean_data, "master.key"), "rb") as f:
            assert f.read() == key_before_bytes
        log(f"  upgraded to schema {v} (quick_check {ok}); Note bytes, TOTP/MFA, recovery code, App Password over DAV, {pim_label}, search{mail} OK; Master Key unchanged")

        if backups:
            log("Phase 5: roll back with the automatic pre-migration snapshot, then upgrade again")
            for suffix in ("", "-wal", "-shm"):
                path = clean_db_path + suffix
                if os.path.exists(path):
                    os.remove(path)
            shutil.copy(backups[0], clean_db_path)
            restored_desc = "the restored pre-migration snapshot"
        else:
            log("Phase 5: roll back by running the old release on the same data, then upgrade again")
            restored_desc = "the data the candidate used"
        srv = self.start(self.old_bin, "old-rollback", clean_data)
        admin = self.login(recovery=recovery[2], expect_mfa=True)
        _, raw = admin.req("GET", f"/api/v1/drive/items/{state['file_id']}/download", want=200)
        assert raw == FILE_BYTES
        self.stop(srv)
        log(f"  the old release runs on {restored_desc}: Admin signs in with MFA, file bytes OK")

        srv = self.start(self.new_bin, "candidate-retry", clean_data)
        admin = self.login(recovery=recovery[3], expect_mfa=True)
        self.check_carryover(state, admin, "re-upgraded")
        if not pim_from_old:
            pim = self.add_calendar_and_contact(admin, "After re-upgrade")
        self.check_calendar_and_contact(admin, state["app_password"], pim)
        items = self.wait_for_drive_reconciled(admin, ["ReconcileAdded.txt"], ["Stale.txt"])
        reconcile_added_id = items["ReconcileAdded.txt"]["id"]

        log("Phase 6: backup, verify and restore once more on the upgraded Instance")
        # Take an online backup into the default <dataDir>/backups/manual/ folder
        # while the upgraded server is running.
        up_bproc = self.run_cli(self.new_bin, ["backup", "--json"], data_dir=clean_data)
        up_backup = json.loads(up_bproc.stdout)
        up_archive = up_backup["path"]
        assert os.path.isfile(up_archive), up_archive
        assert os.path.dirname(up_archive) == os.path.join(clean_data, "backups", "manual"), up_archive
        assert up_backup["schema_version"] == new_schema, (up_backup, new_schema)
        self.verify_backup_archive(up_archive, new_schema, up_backup["database_sha256"])

        # Add a DB-only change after the backup so restore proves rollback and
        # safety copy preservation.
        admin.json("POST", "/api/v1/address-books", {"name": DRIFT_BOOK_NAME}, want=201)

        # Restore must refuse while the server holds the data-directory lock.
        locked_restore = self.run_cli(self.new_bin, ["restore", up_archive], data_dir=clean_data, want_ok=False)
        assert "data directory is in use" in (locked_restore.stderr + locked_restore.stdout).lower(), locked_restore.stderr
        self.stop(srv)

        # Mutate the Storage Backend while stopped before restoring the upgraded archive.
        post_restore_disk = os.path.join(admin_storage, "PostRestoreAdded.txt")
        os.remove(added_disk)
        with open(post_restore_disk, "wb") as f:
            f.write(POST_RESTORE_BYTES)

        # Wrong Master Key must be refused before moving or replacing the DB.
        bad_up_restore = self.run_cli(
            self.new_bin,
            ["restore", up_archive],
            data_dir=clean_data,
            extra_env={"OUTPOST_MASTER_KEY": wrong_master_key},
            want_ok=False,
        )
        assert "master key mismatch" in (bad_up_restore.stderr + bad_up_restore.stdout).lower(), bad_up_restore.stderr
        assert db_has_address_book(clean_db_path, DRIFT_BOOK_NAME), "refused restore modified database"

        up_rproc = self.run_cli(self.new_bin, ["restore", "--json", up_archive], data_dir=clean_data)
        up_restore = json.loads(up_rproc.stdout)
        assert up_restore["schema_version"] == new_schema, up_restore
        assert up_restore.get("audit_recorded") is True, up_restore
        safety_copy = up_restore.get("safety_copy")
        assert safety_copy and os.path.isfile(safety_copy), up_restore
        assert db_has_address_book(safety_copy, DRIFT_BOOK_NAME), "safety copy missing post-backup DB state"
        assert os.path.isfile(os.path.join(clean_data, "restore_reconcile"))

        # Upgraded server must also refuse startup with the wrong Master Key.
        self.start_expect_refusal(
            self.new_bin,
            "candidate-wrong-key",
            clean_data,
            extra_env={"OUTPOST_MASTER_KEY": wrong_master_key},
            expect_substr="master key mismatch",
        )

        # Record any existing reconcile jobs in the restored snapshot before starting.
        c = sqlite3.connect(f"file:{clean_db_path}?mode=ro", uri=True)
        try:
            prev_reconcile_ids = {
                row[0] for row in c.execute("SELECT id FROM jobs WHERE kind = ?", (RECONCILE_JOB_KIND,)).fetchall()
            }
        finally:
            c.close()

        srv = self.start(self.new_bin, "candidate-restored", clean_data)
        admin = self.login(secret=secret, totp_step=next_totp_step(totp_base_step))
        self.wait_for_restore_reconcile(srv, admin, clean_data, prev_reconcile_ids)

        items = self.drive_items_by_name(admin)
        assert "PostRestoreAdded.txt" in items, items
        assert "ReconcileAdded.txt" not in items, items
        assert items["Report.txt"]["id"] == state["file_id"], items["Report.txt"]
        _, post_raw = admin.req("GET", f"/api/v1/drive/items/{items['PostRestoreAdded.txt']['id']}/download", want=200)
        assert post_raw == POST_RESTORE_BYTES, post_raw
        st, _ = admin.req("GET", f"/api/v1/drive/items/{reconcile_added_id}")
        assert st == 404, f"expected removed ReconcileAdded.txt to return 404, got {st}"

        books = admin.json("GET", "/api/v1/address-books", want=200)
        book_names = [b["name"] for b in (books.get("items") if isinstance(books, dict) else books)]
        assert DRIFT_BOOK_NAME not in book_names, f"post-backup drift survived restore: {book_names}"

        audit = admin.json("GET", "/api/v1/admin/audit-log?action=backup.restored", want=200)
        up_archive_name = os.path.basename(up_archive)
        assert any(
            entry.get("actor_type") == "cli"
            and entry.get("actor_id") == "cli"
            and entry.get("target_id") == up_archive_name
            for entry in audit.get("items", [])
        ), (up_archive_name, audit)

        self.check_carryover(state, admin, "restored-upgraded")
        note = admin.json("GET", f"/api/v1/notes/{state['note_id']}", want=200)
        assert note["content"] == NOTE, repr(note["content"])
        self.check_calendar_and_contact(admin, state["app_password"], pim)
        self.check_mail_without_accounts(admin)
        self.stop(srv)

        v, ok, _ = schema(clean_db_path)
        assert (v, ok) == (new_schema, "ok"), (v, ok)
        with open(os.path.join(clean_data, "master.key"), "rb") as f:
            assert f.read() == key_before_bytes
        n_pre = len(glob.glob(backup_glob))
        log(f"  upgraded backup/verify/restore OK: schema {v}, quick_check {ok}, safety copy {os.path.basename(safety_copy)}, reconcile & CLI audit OK; {n_pre} pre-migration snapshots")
        log("PASS")


def parse_args(argv):
    args = [a for a in argv if a != "--expect-mail"]
    expect_mail = len(args) != len(argv)
    if len(args) != 2:
        raise SystemExit("Usage: test-release-upgrade.py <old-binary> <candidate-binary> [--expect-mail]")
    return args[0], args[1], expect_mail


def main(argv=None):
    old_bin, new_bin, expect_mail = parse_args(sys.argv[1:] if argv is None else argv)
    work = tempfile.mkdtemp(prefix="outpost-upgrade-")
    port = int(os.environ.get("OUTPOST_UPGRADE_PORT", "18081"))
    expect_schema = int(os.environ.get("OUTPOST_UPGRADE_EXPECT_SCHEMA", "0"))
    drill = Drill(old_bin, new_bin, work, port=port, expect_schema=expect_schema, expect_mail=expect_mail)
    try:
        drill.run()
    except BaseException:
        print(f"Kept {work} for inspection", file=sys.stderr)
        raise
    else:
        shutil.rmtree(work)
    finally:
        drill.cleanup_processes()


if __name__ == "__main__":
    main()
