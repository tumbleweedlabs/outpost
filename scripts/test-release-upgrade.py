#!/usr/bin/env python3
"""Upgrades an Instance of the last release with a release candidate, then rolls back.

Runs the last release's binary, fills it through its own API, starts the
candidate on the same data directory and checks what carried over. Then it
restores the automatic pre-migration snapshot, runs the old release on it,
and upgrades again. A candidate with no new migrations takes no snapshot, so
the old release then runs on the same data instead. Everything happens in a new temporary directory, kept
when a step fails. Calendar and Contacts data is created before the upgrade
when the old release has them, and after it otherwise. When the candidate
has Mail, it checks Mail opens with no Mail Accounts; --expect-mail makes a
candidate without Mail fail instead.

    old=$(mktemp -d) && git archive <last release> | tar -x -C "$old"
    (cd "$old" && go build -o "$old/outpost-old" ./cmd/outpost)
    go build -o ./outpost-candidate ./cmd/outpost
    python3 -I scripts/test-release-upgrade.py "$old/outpost-old" ./outpost-candidate [--expect-mail]

OUTPOST_UPGRADE_EXPECT_SCHEMA is the candidate's newest migration number; the
probe fails unless the upgrade ends on it. OUTPOST_UPGRADE_PORT picks the port
(default 18081). Both binaries run with
no inherited OUTPOST_* settings, so they use only the temporary data
directory and local storage.
"""
import base64, glob, hashlib, hmac, http.cookiejar, json, os, shutil, sqlite3
import struct, subprocess, sys, tempfile, time, urllib.error, urllib.request

ARGS = [a for a in sys.argv[1:] if a != "--expect-mail"]
EXPECT_MAIL = len(ARGS) != len(sys.argv) - 1
OLD, NEW = (os.path.abspath(a) for a in ARGS[:2])
WORK = tempfile.mkdtemp(prefix="outpost-upgrade-")
running = []
PORT = int(os.environ.get("OUTPOST_UPGRADE_PORT", "18081"))
EXPECT_SCHEMA = int(os.environ.get("OUTPOST_UPGRADE_EXPECT_SCHEMA", "0"))
BASE = f"http://localhost:{PORT}"
DATA = os.path.join(WORK, "data")
PW_ADMIN, PW_BOB = "probe admin password 1", "probe bob password 1"
FILE_BYTES = b"bytes written by the old release\n"
NOTE = "\ufeff# Field notes\r\nlanternmoss line one\r\nline two\r\n"
SHARE_PW = "share password 1"


def log(*a):
    print(*a, flush=True)


class Client:
    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))

    def req(self, method, path, body=None, ctype="application/json", headers=None, auth=None, want=None):
        data = None
        h = {"Origin": BASE}
        if body is not None:
            data = json.dumps(body).encode() if ctype == "application/json" else body
            h["Content-Type"] = ctype
        if auth:
            h["Authorization"] = "Basic " + base64.b64encode(f"{auth[0]}:{auth[1]}".encode()).decode()
        h.update(headers or {})
        r = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
        try:
            with self.op.open(r, timeout=60) as resp:
                status, raw = resp.status, resp.read()
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()
        if want is not None and status != want:
            raise SystemExit(f"FAIL {method} {path}: {status} {raw[:400]!r}")
        return status, raw

    def json(self, *a, **k):
        return json.loads(self.req(*a, **k)[1])


def totp(secret, step):
    key = base64.b32decode(secret.upper() + "=" * (-len(secret) % 8))
    mac = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    o = mac[-1] & 15
    return "%06d" % ((struct.unpack(">I", mac[o:o + 4])[0] & 0x7FFFFFFF) % 1000000)


used_steps = set()


def fresh_code(secret):
    while int(time.time()) // 30 in used_steps:
        time.sleep(1)
    step = int(time.time()) // 30
    used_steps.add(step)
    return totp(secret, step)


def start(binary, name):
    """Starts binary on PORT and returns once it answers /readyz. It first
    waits for the child's own "listening" log line, so a server that was
    already on the port is never mistaken for it."""
    logpath = os.path.join(WORK, f"{name}.log")
    logf = open(logpath, "w")
    env = {k: v for k, v in os.environ.items() if not k.startswith("OUTPOST_")}
    env.update(OUTPOST_LISTEN_ADDR=f"127.0.0.1:{PORT}", OUTPOST_PUBLIC_URL=BASE, OUTPOST_DATA_DIR=DATA)
    p = subprocess.Popen([binary, "serve"], env=env, stdout=logf, stderr=subprocess.STDOUT, cwd=WORK)
    running.append(p)
    listening = f'"addr":"127.0.0.1:{PORT}"'
    for _ in range(240):
        if p.poll() is not None:
            raise SystemExit(f"FAIL {name} exited; see {logpath}")
        with open(logpath) as f:
            bound = any('"msg":"listening"' in line and listening in line for line in f)
        if bound:
            try:
                with urllib.request.urlopen(BASE + "/readyz", timeout=10) as r:
                    if r.status == 200:
                        return p
            except Exception:
                pass
        time.sleep(0.5)
    raise SystemExit(f"FAIL {name} not ready; see {logpath}")


def stop(p):
    p.terminate()
    p.wait(timeout=30)
    running.remove(p)


def schema(path):
    """Returns the schema version, quick_check result and account rows."""
    c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    v = c.execute("SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").fetchone()[0]
    ok = c.execute("PRAGMA quick_check").fetchone()[0]
    rows = c.execute("SELECT id, email, password_hash FROM users ORDER BY id").fetchall()
    c.close()
    return v, ok, rows


def login(secret=None, recovery=None, ident="admin", pw=PW_ADMIN):
    c = Client()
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
        c.req("POST", "/api/v1/auth/login/totp", {"mfa_token": resp["mfa_token"], "code": fresh_code(secret)}, want=200)
    elif resp.get("mfa_token"):
        raise SystemExit(f"FAIL login {ident}: unexpected second step: {raw!r}")
    return c


def check_carryover(state, admin, label):
    bob = login(ident="bob", pw=PW_BOB)
    assert me_id(admin) == state["admin_id"]
    _, raw = admin.req("GET", f"/api/v1/drive/items/{state['file_id']}/download", want=200)
    assert raw == FILE_BYTES, raw
    st, _ = bob.req("GET", f"/api/v1/drive/items/{state['file_id']}/download")
    assert st == 404, st
    anon = Client()
    _, raw = anon.req("GET", f"/api/v1/public/shares/{state['share_token']}/download", want=200)
    assert raw == FILE_BYTES
    st, _ = anon.req("GET", f"/api/v1/public/shares/{state['pshare_token']}/download")
    assert st in (401, 403), st
    anon.req("POST", f"/api/v1/public/shares/{state['pshare_token']}/unlock", {"password": SHARE_PW}, want=204)
    _, raw = anon.req("GET", f"/api/v1/public/shares/{state['pshare_token']}/download", want=200)
    assert raw == FILE_BYTES
    log(f"  {label}: both accounts sign in, file bytes, Workspace isolation and both Share Links OK")


def me_id(client):
    me = client.json("GET", "/api/v1/me", want=200)
    return me["user"]["id"] if "user" in me else me["id"]


def add_calendar_and_contact(admin, label):
    """Creates a Calendar with an event and an Address Book with a Contact.
    Returns None when this build has no Calendar."""
    st, raw = admin.req("POST", "/api/v1/calendars", {"name": label})
    if st == 404:
        return None
    if st != 201:
        raise SystemExit(f"FAIL create calendar {st} {raw!r}")
    cal = json.loads(raw)
    ev = admin.json("POST", "/api/v1/calendar/events", {"calendar_id": cal["id"], "summary": "Probe fernquill", "start": "2027-03-14"}, want=201)
    book = admin.json("POST", "/api/v1/address-books", {"name": "Family"}, want=201)
    ct = admin.json("POST", f"/api/v1/address-books/{book['id']}/contacts", {"first_name": "Wren", "last_name": "Fernquill"}, want=201)
    return {"cal": cal, "ev": ev, "book": book, "ct": ct}


def check_calendar_and_contact(admin, app_password, pim):
    dav = admin.json("GET", "/api/v1/me/dav", want=200)
    user = dav["username"]
    cal, ev, book, ct = pim["cal"], pim["ev"], pim["book"], pim["ct"]
    _, ics = admin.req("GET", f"/dav/{user}/calendars/{cal['slug']}/{ev['id']}.ics", auth=(user, app_password), want=200)
    _, vcf = admin.req("GET", f"/dav/{user}/contacts/{book['slug']}/{ct['id']}.vcf", auth=(user, app_password), want=200)
    assert b"SUMMARY:Probe fernquill" in ics and b"FN:Wren Fernquill" in vcf
    found = admin.json("GET", "/api/v1/search?q=fernquill", want=200)
    assert [x["id"] for x in found["calendar"]] == [ev["id"]] and [x["id"] for x in found["contacts"]] == [ct["id"]], found


def check_mail_without_accounts(admin):
    """Returns False when the candidate has no Mail, which --expect-mail
    turns into a failure."""
    caps = admin.json("GET", "/api/v1/me/capabilities", want=200)
    features = caps.get("features", {})
    if "mail" not in features and not EXPECT_MAIL:
        return False
    assert features.get("mail") is True, caps
    for path in ("/api/v1/mail/accounts", "/api/v1/mail/conversations", "/api/v1/mail/folders"):
        body = admin.json("GET", path, want=200)
        assert body.get("items") == [], (path, body)
    found = admin.json("GET", "/api/v1/search?q=fernquill", want=200)
    assert found.get("mail") == [], found
    return True


def main():
    os.makedirs(DATA)
    state = {}

    log("Phase 1: the old release")
    p = start(OLD, "old")
    admin = Client()
    admin.req("POST", "/api/v1/auth/setup", {"email": "admin@example.test", "username": "admin", "password": PW_ADMIN}, want=201)
    state["admin_id"] = me_id(admin)
    enroll = admin.json("POST", "/api/v1/me/security/totp/enroll", {}, want=200)
    secret = enroll["secret"]
    conf = admin.json("POST", "/api/v1/me/security/totp/confirm", {"code": fresh_code(secret)}, want=200)
    recovery = conf["recovery_codes"]
    admin.req("POST", "/api/v1/admin/users", {"email": "bob@example.test", "username": "bob", "password": PW_BOB}, want=201)
    ap = admin.json("POST", "/api/v1/me/app-passwords", {"label": "Phone from v0.1.0-alpha"}, want=201)
    state["app_password"] = ap.get("password") or ap.get("secret")
    up = admin.json("POST", "/api/v1/drive/items/upload?name=Report.txt", FILE_BYTES, ctype="application/octet-stream", want=201)
    state["file_id"] = up["id"]
    st, raw = admin.req("POST", "/api/v1/notes", {"name": "Field notes.md", "content": NOTE})
    if st != 201:
        raise SystemExit(f"FAIL create note {st} {raw!r}")
    state["note_id"] = json.loads(raw)["id"]
    s1 = admin.json("POST", "/api/v1/shares", {"item_id": state["file_id"], "label": "open"}, want=201)
    s2 = admin.json("POST", "/api/v1/shares", {"item_id": state["file_id"], "label": "protected", "password": SHARE_PW}, want=201)
    state["share_token"] = s1["url"].rstrip("/").rsplit("/", 1)[-1]
    state["pshare_token"] = s2["url"].rstrip("/").rsplit("/", 1)[-1]
    pim = add_calendar_and_contact(admin, "Before upgrade")
    stop(p)
    v, ok, users_before = schema(os.path.join(DATA, "outpost.db"))
    key_before = open(os.path.join(DATA, "master.key"), "rb").read()
    assert ok == "ok", ok
    old_schema = v
    extra = ", Calendar, Contact" if pim else ""
    log(f"  populated: schema {v}, quick_check {ok}, {len(users_before)} accounts, TOTP, App Password, file, Note, 2 Share Links{extra}")
    shutil.copytree(DATA, os.path.join(WORK, "data-old-backup"))

    log("Phase 2: upgrade with the candidate")
    p = start(NEW, "candidate")
    backup_glob = os.path.join(DATA, f"backups/pre-migration/outpost-pre-migration-v{old_schema}-*.db")
    # A candidate with no new migrations changes nothing in the database, so
    # it takes no snapshot. That case is confirmed below, once it has stopped.
    backups = glob.glob(backup_glob)
    assert len(backups) <= 1, backups
    if backups:
        bv, bok, busers = schema(backups[0])
        assert (bv, bok, busers) == (old_schema, "ok", users_before), (bv, bok)
        log(f"  backup {os.path.basename(backups[0])}: schema {bv}, quick_check {bok}, account rows match")
    admin = login(secret=secret)
    assert me_id(login(recovery=recovery[0])) == state["admin_id"]
    check_carryover(state, admin, "upgraded")
    note = admin.json("GET", f"/api/v1/notes/{state['note_id']}", want=200)
    assert note["content"] == NOTE, repr(note["content"])
    dav = admin.json("GET", "/api/v1/me/dav", want=200)
    user = dav["username"]
    st, raw = admin.req("PROPFIND", f"/dav/{user}/calendars/", b"", ctype="application/xml",
                        headers={"Depth": "1"}, auth=(user, state["app_password"]))
    assert st == 207, (st, raw[:300])
    pim_label = "Calendar and Contact from the old release"
    if pim is None:
        pim = add_calendar_and_contact(admin, "After upgrade")
        pim_label = "Calendar and Contact made after the upgrade"
    check_calendar_and_contact(admin, state["app_password"], pim)
    mail = ", Mail with no Mail Accounts" if check_mail_without_accounts(admin) else ""
    stop(p)
    v, ok, users_after = schema(os.path.join(DATA, "outpost.db"))
    assert ok == "ok", ok
    if backups:
        assert v > old_schema, (v, old_schema)
    else:
        assert v == old_schema, f"schema went from {old_schema} to {v} with no pre-migration snapshot"
        log(f"  the candidate has no new migrations (schema {v}), so it took no snapshot")
    if EXPECT_SCHEMA:
        assert v == EXPECT_SCHEMA, f"upgraded to schema {v}, but the candidate's newest migration is {EXPECT_SCHEMA}"
    new_schema = v
    assert open(os.path.join(DATA, "master.key"), "rb").read() == key_before
    log(f"  upgraded to schema {v} (quick_check {ok}); Note bytes, TOTP, recovery code, App Password over DAV, {pim_label}, search{mail} OK; Master Key unchanged")

    if backups:
        log("Phase 3: roll back with the automatic snapshot, then upgrade again")
        for suffix in ("", "-wal", "-shm"):
            path = os.path.join(DATA, "outpost.db" + suffix)
            if os.path.exists(path):
                os.remove(path)
        shutil.copy(backups[0], os.path.join(DATA, "outpost.db"))
        restored = "the restored snapshot"
    else:
        log("Phase 3: roll back by running the old release on the same data, then upgrade again")
        restored = "the data the candidate used"
    p = start(OLD, "old-rollback")
    admin = login(secret=secret)
    _, raw = admin.req("GET", f"/api/v1/drive/items/{state['file_id']}/download", want=200)
    assert raw == FILE_BYTES
    stop(p)
    log(f"  the old release runs on {restored}: Admin signs in with TOTP, file bytes OK")
    p = start(NEW, "candidate-retry")
    admin = login(secret=secret)
    check_carryover(state, admin, "re-upgraded")
    stop(p)
    v, ok, _ = schema(os.path.join(DATA, "outpost.db"))
    assert (v, ok) == (new_schema, "ok"), (v, ok)
    n = len(glob.glob(backup_glob))
    log(f"  second upgrade OK: schema {v}, quick_check {ok}; {n} pre-migration snapshots")
    log("PASS")


try:
    main()
except BaseException:
    print(f"Kept {WORK} for inspection", file=sys.stderr)
    raise
else:
    shutil.rmtree(WORK)
finally:
    for proc in running:
        proc.kill()
        proc.wait()
