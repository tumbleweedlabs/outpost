#!/usr/bin/env python3
"""Upgrades a v0.1.0-alpha Instance with a release candidate, then rolls back.

Runs the shipped v0.1.0-alpha binary, fills it through its own API, starts
the candidate on the same data directory and checks what carried over. Then
it restores the automatic pre-migration snapshot, runs v0.1.0-alpha on it,
and upgrades again. Everything happens in a new temporary directory, kept
when a step fails.

    git archive v0.1.0-alpha | tar -x -C /tmp/outpost-v010
    (cd /tmp/outpost-v010 && go build -o /tmp/outpost-v010.bin ./cmd/outpost)
    go build -o /tmp/outpost-candidate ./cmd/outpost
    python3 -I scripts/test-release-upgrade.py /tmp/outpost-v010.bin /tmp/outpost-candidate
"""
import base64, glob, hashlib, hmac, http.cookiejar, json, os, shutil, sqlite3
import struct, subprocess, sys, tempfile, time, urllib.error, urllib.request

OLD, NEW = sys.argv[1:3]
WORK = tempfile.mkdtemp(prefix="outpost-upgrade-")
running = []
PORT = 18081
BASE = f"http://localhost:{PORT}"
DATA = os.path.join(WORK, "data")
PW_ADMIN, PW_BOB = "probe admin password 1", "probe bob password 1"
FILE_BYTES = b"bytes written by v0.1.0-alpha\n"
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
            with self.op.open(r) as resp:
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
    logf = open(os.path.join(WORK, f"{name}.log"), "w")
    env = dict(os.environ, OUTPOST_LISTEN_ADDR=f"127.0.0.1:{PORT}", OUTPOST_PUBLIC_URL=BASE,
               OUTPOST_DATA_DIR=DATA)
    p = subprocess.Popen([binary, "serve"], env=env, stdout=logf, stderr=subprocess.STDOUT)
    running.append(p)
    for _ in range(120):
        try:
            with urllib.request.urlopen(BASE + "/readyz") as r:
                if r.status == 200:
                    return p
        except Exception:
            pass
        if p.poll() is not None:
            raise SystemExit(f"FAIL {name} exited; see {logf.name}")
        time.sleep(0.5)
    raise SystemExit(f"FAIL {name} not ready")


def stop(p):
    p.terminate()
    p.wait(timeout=30)
    running.remove(p)


def schema(path):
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
    if st == 200 and resp.get("mfa_token"):
        c.req("POST", "/api/v1/auth/login/totp", {"mfa_token": resp["mfa_token"], "code": fresh_code(secret)}, want=200)
    elif st != 200:
        raise SystemExit(f"FAIL login {ident}: {st} {raw!r}")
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


def main():
    os.makedirs(DATA)
    state = {}

    log("Phase 1: v0.1.0-alpha")
    p = start(OLD, "v010")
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
    stop(p)
    v, ok, users_before = schema(os.path.join(DATA, "outpost.db"))
    key_before = open(os.path.join(DATA, "master.key"), "rb").read()
    log(f"  populated: schema {v}, quick_check {ok}, {len(users_before)} accounts, TOTP, App Password, file, Note, 2 Share Links")
    shutil.copytree(DATA, os.path.join(WORK, "data-v010-backup"))

    log("Phase 2: upgrade with v0.2.0-alpha")
    p = start(NEW, "v020")
    backups = glob.glob(os.path.join(DATA, "backups/pre-migration/outpost-pre-migration-v19-*.db"))
    assert len(backups) == 1, backups
    bv, bok, busers = schema(backups[0])
    assert (bv, bok, busers) == (19, "ok", users_before), (bv, bok)
    log(f"  backup {os.path.basename(backups[0])}: schema {bv}, quick_check {bok}, account rows match")
    admin = login(secret=secret)
    login(recovery=recovery[0])
    check_carryover(state, admin, "upgraded")
    note = admin.json("GET", f"/api/v1/notes/{state['note_id']}", want=200)
    assert note["content"] == NOTE, repr(note["content"])
    dav = admin.json("GET", "/api/v1/me/dav", want=200)
    user = dav["username"]
    st, raw = admin.req("PROPFIND", f"/dav/{user}/calendars/", b"", ctype="application/xml",
                        headers={"Depth": "1"}, auth=(user, state["app_password"]))
    assert st == 207, (st, raw[:300])
    cal = admin.json("POST", "/api/v1/calendars", {"name": "After upgrade"}, want=201)
    ev = admin.json("POST", "/api/v1/calendar/events", {"calendar_id": cal["id"], "summary": "Probe fernquill", "start": "2027-03-14"}, want=201)
    book = admin.json("POST", "/api/v1/address-books", {"name": "Family"}, want=201)
    ct = admin.json("POST", f"/api/v1/address-books/{book['id']}/contacts", {"first_name": "Wren", "last_name": "Fernquill"}, want=201)
    _, ics = admin.req("GET", f"/dav/{user}/calendars/{cal['slug']}/{ev['id']}.ics", auth=(user, state["app_password"]), want=200)
    _, vcf = admin.req("GET", f"/dav/{user}/contacts/{book['slug']}/{ct['id']}.vcf", auth=(user, state["app_password"]), want=200)
    assert b"SUMMARY:Probe fernquill" in ics and b"FN:Wren Fernquill" in vcf
    found = admin.json("GET", "/api/v1/search?q=fernquill", want=200)
    assert [x["id"] for x in found["calendar"]] == [ev["id"]] and [x["id"] for x in found["contacts"]] == [ct["id"]], found
    stop(p)
    v, ok, users_after = schema(os.path.join(DATA, "outpost.db"))
    assert open(os.path.join(DATA, "master.key"), "rb").read() == key_before
    log(f"  upgraded to schema {v} (quick_check {ok}); Note bytes, TOTP, recovery code, App Password over DAV, Calendar, Contacts, search OK; Master Key unchanged")

    log("Phase 3: roll back with the automatic snapshot, then upgrade again")
    for suffix in ("", "-wal", "-shm"):
        path = os.path.join(DATA, "outpost.db" + suffix)
        if os.path.exists(path):
            os.remove(path)
    shutil.copy(backups[0], os.path.join(DATA, "outpost.db"))
    p = start(OLD, "v010-rollback")
    admin = login(secret=secret)
    _, raw = admin.req("GET", f"/api/v1/drive/items/{state['file_id']}/download", want=200)
    assert raw == FILE_BYTES
    stop(p)
    log("  v0.1.0-alpha runs on the restored snapshot: Admin signs in with TOTP, file bytes OK")
    p = start(NEW, "v020-retry")
    admin = login(secret=secret)
    check_carryover(state, admin, "re-upgraded")
    stop(p)
    n = len(glob.glob(os.path.join(DATA, "backups/pre-migration/outpost-pre-migration-v19-*.db")))
    log(f"  second upgrade OK; {n} pre-migration snapshots")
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
