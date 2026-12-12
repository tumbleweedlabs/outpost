#!/usr/bin/env python3
"""Unit and stand-in integration tests for scripts/test-release-upgrade.py.

Exercises the drill's helpers and runs the full script against fast in-process
stand-in Outpost binaries (with and without an old `backup` command, with and
without schema migrations, plus negative checks for wrong Master Key, mutated
old schema, failed reconciliation and missing pre-migration snapshots) with no
Go build or network access. Run with `make test-release-upgrade`.
"""
import base64
import concurrent.futures
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "scripts", "test-release-upgrade.py")


def load_module():
    loader = importlib.machinery.SourceFileLoader("test_release_upgrade", SCRIPT)
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


MOD = load_module()


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


FAKE_OUTPOST_SRC = r'''#!/usr/bin/env python3
import base64, glob, hashlib, http.server, json, os, shutil, signal, sqlite3
import struct, sys, tarfile, tempfile, threading, time, urllib.parse

CFG = json.loads(os.environ.get("FAKE_CFG_JSON", "{}"))
ROLE = os.environ["FAKE_ROLE"]
ROLE_CFG = CFG[ROLE]
SCHEMA_VER = int(ROLE_CFG["schema"])
HAS_BACKUP = bool(ROLE_CFG.get("has_backup", False))
HAS_CALENDAR = bool(ROLE_CFG.get("has_calendar", True))
HAS_MAIL = bool(ROLE_CFG.get("has_mail", False))
FAULTS = set(ROLE_CFG.get("faults", []))
CALL_LOG = CFG["call_log"]

def record_call(entry):
    with open(CALL_LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps({"role": ROLE, **entry}) + "\n")

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

def read_master_key(data_dir):
    env_k = os.environ.get("OUTPOST_MASTER_KEY", "").strip()
    if env_k:
        return env_k
    p = os.path.join(data_dir, "master.key")
    if os.path.exists(p):
        return open(p, "r", encoding="utf-8").read().strip()
    return None

def ensure_master_key(data_dir):
    k = read_master_key(data_dir)
    if k:
        return k
    raw = base64.b64encode(os.urandom(32)).decode("ascii")
    k = f"auto-1:{raw}"
    with open(os.path.join(data_dir, "master.key"), "w", encoding="utf-8") as f:
        f.write(k + "\n")
    return k

def init_db(db_path, key_text):
    c = sqlite3.connect(db_path)
    c.executescript("""
        CREATE TABLE IF NOT EXISTS goose_db_version (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            version_id INTEGER NOT NULL,
            is_applied INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            username TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            storage_slug TEXT NOT NULL,
            totp_secret TEXT,
            totp_last_step INTEGER,
            recovery_json TEXT DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS drive_items (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            rel_path TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS notes (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            content TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS shares (
            token TEXT PRIMARY KEY,
            item_id TEXT NOT NULL,
            password TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS app_passwords (
            secret TEXT PRIMARY KEY
        );
        CREATE TABLE IF NOT EXISTS calendars (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            slug TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS events (
            id TEXT PRIMARY KEY,
            calendar_id TEXT NOT NULL,
            summary TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS address_books (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            slug TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS contacts (
            id TEXT PRIMARY KEY,
            book_id TEXT NOT NULL,
            first_name TEXT NOT NULL,
            last_name TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS jobs (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            queue TEXT NOT NULL,
            status TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS audit_logs (
            id TEXT PRIMARY KEY,
            actor_type TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            action TEXT NOT NULL,
            target_id TEXT NOT NULL DEFAULT ''
        );
    """)
    if c.execute("SELECT COUNT(*) FROM goose_db_version").fetchone()[0] == 0:
        c.execute("INSERT INTO goose_db_version(version_id, is_applied) VALUES (?, 1)", (SCHEMA_VER,))
    if c.execute("SELECT COUNT(*) FROM meta WHERE k='key_hash'").fetchone()[0] == 0:
        c.execute("INSERT INTO meta(k, v) VALUES ('key_hash', ?)", (hashlib.sha256(key_text.encode()).hexdigest(),))
    c.commit()
    c.close()

def verify_key_matches(db_path, key_text, context="any"):
    if "ignore_wrong_key" in FAULTS:
        return True
    if context == "serve" and "ignore_wrong_key_on_serve" in FAULTS:
        return True
    if not key_text:
        return False
    c = sqlite3.connect(db_path)
    row = c.execute("SELECT v FROM meta WHERE k='key_hash'").fetchone()
    c.close()
    if not row:
        return True
    return row[0] == hashlib.sha256(key_text.encode()).hexdigest()

def current_schema(db_path):
    c = sqlite3.connect(db_path)
    v = c.execute("SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").fetchone()[0]
    c.close()
    return v

def cmd_backup(args):
    if not HAS_BACKUP:
        print('outpost: unknown command "backup"', file=sys.stderr)
        sys.exit(1)
    if args and args[0] == "verify":
        return cmd_backup_verify(args[1:])
    if "--help" in args or "-h" in args:
        print("Usage: outpost backup")
        sys.exit(0)
    data_dir = os.environ["OUTPOST_DATA_DIR"]
    out_path = ""
    i = 0
    while i < len(args):
        if args[i] == "--output":
            out_path = args[i + 1]
            i += 2
        else:
            i += 1
    db_path = os.path.join(data_dir, "outpost.db")
    record_call({"cmd": "backup", "data_dir": data_dir})
    if "migrate_on_backup" in FAULTS:
        c = sqlite3.connect(db_path)
        c.execute("INSERT INTO goose_db_version(version_id, is_applied) VALUES (?, 1)", (SCHEMA_VER,))
        c.commit()
        c.close()
    sver = current_schema(db_path)
    dest_dir = out_path if out_path else os.path.join(data_dir, "backups", "manual")
    os.makedirs(dest_dir, exist_ok=True)
    archive = os.path.join(dest_dir, f"outpost-backup-{int(time.time())}-{os.getpid()}.tar.gz")
    sha = sha256_file(db_path)
    manifest = {
        "format_version": 1,
        "outpost_version": "test",
        "schema_version": sver,
        "created_at": "2026-12-03T00:00:00Z",
        "database_file": "outpost.db",
        "database_size": os.path.getsize(db_path),
        "database_sha256": sha,
    }
    with tempfile.TemporaryDirectory() as td:
        mp = os.path.join(td, "manifest.json")
        with open(mp, "w", encoding="utf-8") as f:
            json.dump(manifest, f)
        with tarfile.open(archive, "w:gz") as tf:
            tf.add(mp, arcname="manifest.json")
            tf.add(db_path, arcname="outpost.db")
    print(json.dumps({
        "path": archive,
        "name": os.path.basename(archive),
        "kind": "manual",
        "size_bytes": os.path.getsize(archive),
        "outpost_version": "test",
        "schema_version": sver,
        "created_at": manifest["created_at"],
        "database_size": manifest["database_size"],
        "database_sha256": sha,
    }))

def cmd_backup_verify(args):
    archive = [a for a in args if not a.startswith("--")][0]
    with tempfile.TemporaryDirectory() as td:
        with tarfile.open(archive, "r:gz") as tf:
            tf.extractall(td)
        manifest = json.load(open(os.path.join(td, "manifest.json"), encoding="utf-8"))
        dbp = os.path.join(td, "outpost.db")
        assert sha256_file(dbp) == manifest["database_sha256"]
    print(json.dumps({
        "path": archive,
        "verified": True,
        "outpost_version": manifest["outpost_version"],
        "schema_version": manifest["schema_version"],
        "created_at": manifest["created_at"],
        "database_size": manifest["database_size"],
        "database_sha256": manifest["database_sha256"],
        "integrity_check": "ok",
    }))

def cmd_restore(args):
    data_dir = os.environ["OUTPOST_DATA_DIR"]
    archive = [a for a in args if not a.startswith("--")][0]
    lock_file = os.path.join(data_dir, "outpost.lock")
    if os.path.exists(lock_file):
        print("Outpost data directory is in use; stop outpost serve or wait for the other Outpost command to finish", file=sys.stderr)
        sys.exit(1)
    with tempfile.TemporaryDirectory() as td:
        with tarfile.open(archive, "r:gz") as tf:
            tf.extractall(td)
        manifest = json.load(open(os.path.join(td, "manifest.json"), encoding="utf-8"))
        staged = os.path.join(td, "outpost.db")
        key_text = read_master_key(data_dir)
        if not verify_key_matches(staged, key_text, context="restore"):
            print("backup: restore refused; crypto: master key mismatch", file=sys.stderr)
            sys.exit(1)
        db_path = os.path.join(data_dir, "outpost.db")
        safety_copy = ""
        if os.path.exists(db_path):
            safety_copy = os.path.join(data_dir, f"outpost-pre-restore-{int(time.time())}-{os.getpid()}.db")
            shutil.move(db_path, safety_copy)
        shutil.copy2(staged, db_path)
        marker = os.path.join(data_dir, "restore_reconcile")
        with open(marker, "w", encoding="utf-8") as f:
            json.dump({"archive_name": os.path.basename(archive)}, f)
        c = sqlite3.connect(db_path)
        c.execute(
            "INSERT INTO audit_logs(id, actor_type, actor_id, action, target_id) VALUES (?, 'cli', 'cli', 'backup.restored', ?)",
            (f"aud_{int(time.time()*1000000)}", os.path.basename(archive)),
        )
        c.commit()
        c.close()
    out = {
        "archive": archive,
        "database": db_path,
        "reconcile_marker": marker,
        "outpost_version": manifest["outpost_version"],
        "schema_version": manifest["schema_version"],
        "created_at": manifest["created_at"],
        "database_size": manifest["database_size"],
        "database_sha256": manifest["database_sha256"],
        "audit_recorded": True,
    }
    if safety_copy:
        out["safety_copy"] = safety_copy
    print(json.dumps(out))

def reconcile_disk(data_dir, db_path):
    if "skip_reconcile" in FAULTS:
        return
    c = sqlite3.connect(db_path)
    row = c.execute("SELECT storage_slug FROM users WHERE username = 'admin'").fetchone()
    if not row:
        c.close()
        return
    root = os.path.join(data_dir, "storage", "users", row[0])
    os.makedirs(root, exist_ok=True)
    disk_files = {n for n in os.listdir(root) if os.path.isfile(os.path.join(root, n))}
    db_rows = c.execute("SELECT id, name FROM drive_items").fetchall()
    db_by_name = {name: iid for iid, name in db_rows}
    for name in sorted(disk_files):
        if name not in db_by_name:
            iid = f"drv_{hashlib.sha1(name.encode()).hexdigest()[:12]}"
            c.execute("INSERT INTO drive_items(id, name, rel_path) VALUES (?, ?, ?)", (iid, name, name))
    for iid, name in db_rows:
        if name not in disk_files:
            c.execute("DELETE FROM drive_items WHERE id = ?", (iid,))
    c.commit()
    c.close()

def cmd_serve():
    data_dir = os.environ["OUTPOST_DATA_DIR"]
    listen_addr = os.environ["OUTPOST_LISTEN_ADDR"]
    host, port_s = listen_addr.rsplit(":", 1)
    port = int(port_s)
    os.makedirs(data_dir, exist_ok=True)
    lock_file = os.path.join(data_dir, "outpost.lock")
    with open(lock_file, "w", encoding="utf-8") as f:
        f.write(str(os.getpid()))
    try:
        db_path = os.path.join(data_dir, "outpost.db")
        existed = os.path.exists(db_path)
        key_text = ensure_master_key(data_dir)
        if existed:
            old_v = current_schema(db_path)
            if SCHEMA_VER > old_v:
                if "skip_premigration" not in FAULTS:
                    pre_dir = os.path.join(data_dir, "backups", "pre-migration")
                    os.makedirs(pre_dir, exist_ok=True)
                    shutil.copy2(db_path, os.path.join(pre_dir, f"outpost-pre-migration-v{old_v}-20261203T000000Z.db"))
                c = sqlite3.connect(db_path)
                c.execute("INSERT INTO goose_db_version(version_id, is_applied) VALUES (?, 1)", (SCHEMA_VER,))
                c.commit()
                c.close()
            if not verify_key_matches(db_path, key_text, context="serve"):
                print('{"msg":"app: verify master key against stored DEKs: crypto: master key mismatch"}', flush=True)
                sys.exit(1)
        else:
            init_db(db_path, key_text)

        if HAS_BACKUP:
            marker = os.path.join(data_dir, "restore_reconcile")
            if os.path.exists(marker):
                reconcile_disk(data_dir, db_path)
                if "keep_marker" not in FAULTS:
                    os.remove(marker)
                c = sqlite3.connect(db_path)
                c.execute("INSERT INTO jobs(id, kind, queue, status) VALUES (?, 'backup.restore_reconcile', 'maintenance', 'succeeded')",
                          (f"job_{int(time.time()*1000000)}",))
                c.commit()
                c.close()
                print('{"msg":"completed post-restore Storage Backend reconciliation","workspaces_scanned":2}', flush=True)
            else:
                reconcile_disk(data_dir, db_path)

        sessions = {}
        unlocked_shares = set()
        mfa_tokens = {}
        id_seq = [100]

        def next_id(prefix):
            id_seq[0] += 1
            return f"{prefix}_{id_seq[0]}_{int(time.time()*1000)}"

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def send_json(self, code, obj, extra_headers=None):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                for k, v in (extra_headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(raw)

            def read_json(self):
                n = int(self.headers.get("Content-Length", "0"))
                return json.loads(self.rfile.read(n)) if n else {}

            def current_user(self):
                cookie = self.headers.get("Cookie", "")
                for part in cookie.split(";"):
                    part = part.strip()
                    if part.startswith("sid="):
                        return sessions.get(part[4:])
                return None

            def storage_root(self):
                c = sqlite3.connect(db_path)
                slug = c.execute("SELECT storage_slug FROM users WHERE username = 'admin'").fetchone()[0]
                c.close()
                root = os.path.join(data_dir, "storage", "users", slug)
                os.makedirs(root, exist_ok=True)
                return root

            def do_PROPFIND(self):
                if self.path.startswith("/dav/"):
                    self.send_response(207)
                    self.end_headers()
                    self.wfile.write(b"<multistatus/>")
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self):
                parsed = urllib.parse.urlparse(self.path)
                p = parsed.path
                if p == "/readyz":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"ok")
                    return
                if p.startswith("/api/v1/public/shares/") and p.endswith("/download"):
                    tok = p.split("/")[5]
                    c = sqlite3.connect(db_path)
                    row = c.execute("SELECT item_id, password FROM shares WHERE token = ?", (tok,)).fetchone()
                    c.close()
                    if not row:
                        self.send_response(404); self.end_headers(); return
                    if row[1] and tok not in unlocked_shares:
                        self.send_response(401); self.end_headers(); return
                    c = sqlite3.connect(db_path)
                    frow = c.execute("SELECT rel_path FROM drive_items WHERE id = ?", (row[0],)).fetchone()
                    c.close()
                    data = open(os.path.join(self.storage_root(), frow[0]), "rb").read()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                if p.startswith("/dav/"):
                    c = sqlite3.connect(db_path)
                    if p.endswith(".ics"):
                        ev = c.execute("SELECT summary FROM events LIMIT 1").fetchone()
                        c.close()
                        body = f"BEGIN:VCALENDAR\nSUMMARY:{ev[0]}\nEND:VCALENDAR\n".encode()
                    else:
                        ct = c.execute("SELECT first_name, last_name FROM contacts LIMIT 1").fetchone()
                        c.close()
                        body = f"BEGIN:VCARD\nFN:{ct[0]} {ct[1]}\nEND:VCARD\n".encode()
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                uid = self.current_user()
                if not uid:
                    self.send_response(401); self.end_headers(); return
                c = sqlite3.connect(db_path)
                try:
                    if p == "/api/v1/me":
                        self.send_json(200, {"id": uid})
                    elif p == "/api/v1/me/dav":
                        self.send_json(200, {"username": "admin"})
                    elif p == "/api/v1/me/capabilities":
                        feats = {"mail": True} if HAS_MAIL else {}
                        self.send_json(200, {"features": feats})
                    elif p == "/api/v1/drive/items":
                        rows = c.execute("SELECT id, name FROM drive_items ORDER BY name").fetchall()
                        self.send_json(200, {"items": [{"id": r[0], "name": r[1]} for r in rows]})
                    elif p.startswith("/api/v1/drive/items/") and p.endswith("/download"):
                        iid = p.split("/")[5]
                        is_admin = c.execute("SELECT username FROM users WHERE id = ?", (uid,)).fetchone()[0] == "admin"
                        row = c.execute("SELECT rel_path FROM drive_items WHERE id = ?", (iid,)).fetchone()
                        if not is_admin or not row:
                            self.send_response(404); self.end_headers(); return
                        data = open(os.path.join(self.storage_root(), row[0]), "rb").read()
                        self.send_response(200)
                        self.send_header("Content-Length", str(len(data)))
                        self.end_headers()
                        self.wfile.write(data)
                    elif p.startswith("/api/v1/drive/items/"):
                        iid = p.split("/")[5]
                        row = c.execute("SELECT id, name FROM drive_items WHERE id = ?", (iid,)).fetchone()
                        if not row:
                            self.send_response(404); self.end_headers(); return
                        self.send_json(200, {"id": row[0], "name": row[1]})
                    elif p == "/api/v1/drive/watch":
                        self.send_json(200, {"state": "idle"})
                    elif p.startswith("/api/v1/notes/"):
                        nid = p.split("/")[4]
                        row = c.execute("SELECT id, name, content FROM notes WHERE id = ?", (nid,)).fetchone()
                        self.send_json(200, {"id": row[0], "name": row[1], "content": row[2]})
                    elif p == "/api/v1/search":
                        evs = [{"id": r[0]} for r in c.execute("SELECT id FROM events").fetchall()]
                        cts = [{"id": r[0]} for r in c.execute("SELECT id FROM contacts").fetchall()]
                        res = {"calendar": evs, "contacts": cts}
                        if HAS_MAIL:
                            res["mail"] = []
                        self.send_json(200, res)
                    elif p in ("/api/v1/mail/accounts", "/api/v1/mail/conversations", "/api/v1/mail/folders"):
                        self.send_json(200, {"items": []})
                    elif p == "/api/v1/address-books":
                        rows = c.execute("SELECT id, name, slug FROM address_books").fetchall()
                        self.send_json(200, {"items": [{"id": r[0], "name": r[1], "slug": r[2]} for r in rows]})
                    elif p == "/api/v1/admin/jobs":
                        rows = c.execute("SELECT id, kind, queue, status FROM jobs ORDER BY rowid DESC").fetchall()
                        self.send_json(200, {"items": [{"id": r[0], "kind": r[1], "queue": r[2], "status": r[3]} for r in rows]})
                    elif p == "/api/v1/admin/audit-log":
                        qs = urllib.parse.parse_qs(parsed.query)
                        act = (qs.get("action") or [None])[0]
                        if act:
                            rows = c.execute("SELECT id, actor_type, actor_id, action, target_id FROM audit_logs WHERE action = ?", (act,)).fetchall()
                        else:
                            rows = c.execute("SELECT id, actor_type, actor_id, action, target_id FROM audit_logs").fetchall()
                        self.send_json(200, {"items": [{"id": r[0], "actor_type": r[1], "actor_id": r[2], "action": r[3], "target_id": r[4]} for r in rows]})
                    elif p in ("/api/v1/events", "/api/v1/admin/events"):
                        self.send_response(200)
                        self.send_header("Content-Type", "text/event-stream")
                        self.end_headers()
                        self.wfile.write(b": ping\n\n")
                        self.wfile.flush()
                    else:
                        self.send_response(404); self.end_headers()
                finally:
                    c.close()

            def do_POST(self):
                parsed = urllib.parse.urlparse(self.path)
                p = parsed.path
                c = sqlite3.connect(db_path)
                try:
                    if p == "/api/v1/auth/setup":
                        b = self.read_json()
                        uid = "usr_admin"
                        c.execute("INSERT INTO users(id, email, username, password_hash, storage_slug) VALUES (?, ?, ?, ?, 'admin-slug')",
                                  (uid, b["email"], b["username"], "hash:" + b["password"]))
                        c.commit()
                        os.makedirs(os.path.join(data_dir, "storage", "users", "admin-slug"), exist_ok=True)
                        sid = next_id("sid")
                        sessions[sid] = uid
                        self.send_json(201, {"user": {"id": uid}}, {"Set-Cookie": f"sid={sid}; Path=/"})
                    elif p == "/api/v1/auth/login":
                        b = self.read_json()
                        row = c.execute("SELECT id, password_hash, totp_secret, recovery_json FROM users WHERE username = ? OR email = ?",
                                        (b["identifier"], b["identifier"])).fetchone()
                        if not row or row[1] != "hash:" + b["password"]:
                            self.send_response(401); self.end_headers(); return
                        uid, _, tsec, rec_json = row
                        if tsec:
                            rec = b.get("recovery_code")
                            if rec:
                                codes = json.loads(rec_json)
                                if rec not in codes:
                                    self.send_response(401); self.end_headers(); return
                                codes.remove(rec)
                                c.execute("UPDATE users SET recovery_json = ? WHERE id = ?", (json.dumps(codes), uid))
                                c.commit()
                                sid = next_id("sid")
                                sessions[sid] = uid
                                self.send_json(200, {"user": {"id": uid}}, {"Set-Cookie": f"sid={sid}; Path=/"})
                            else:
                                tok = next_id("mfa")
                                mfa_tokens[tok] = uid
                                self.send_json(200, {"mfa_token": tok})
                        else:
                            sid = next_id("sid")
                            sessions[sid] = uid
                            self.send_json(200, {"user": {"id": uid}}, {"Set-Cookie": f"sid={sid}; Path=/"})
                    elif p == "/api/v1/auth/login/totp":
                        b = self.read_json()
                        uid = mfa_tokens.pop(b["mfa_token"], None)
                        if not uid:
                            self.send_response(401); self.end_headers(); return
                        sid = next_id("sid")
                        sessions[sid] = uid
                        self.send_json(200, {"user": {"id": uid}}, {"Set-Cookie": f"sid={sid}; Path=/"})
                    elif p == "/api/v1/me/security/totp/enroll":
                        self.send_json(200, {"secret": "JBSWY3DPEHPK3PXP"})
                    elif p == "/api/v1/me/security/totp/confirm":
                        uid = self.current_user()
                        codes = [f"REC-{i:04d}" for i in range(10)]
                        c.execute("UPDATE users SET totp_secret = 'JBSWY3DPEHPK3PXP', recovery_json = ? WHERE id = ?",
                                  (json.dumps(codes), uid))
                        c.commit()
                        self.send_json(200, {"recovery_codes": codes})
                    elif p == "/api/v1/admin/users":
                        b = self.read_json()
                        uid = "usr_bob"
                        c.execute("INSERT INTO users(id, email, username, password_hash, storage_slug) VALUES (?, ?, ?, ?, 'bob-slug')",
                                  (uid, b["email"], b["username"], "hash:" + b["password"]))
                        c.commit()
                        os.makedirs(os.path.join(data_dir, "storage", "users", "bob-slug"), exist_ok=True)
                        self.send_json(201, {"id": uid})
                    elif p == "/api/v1/me/app-passwords":
                        sec = "app-pw-secret"
                        c.execute("INSERT OR IGNORE INTO app_passwords(secret) VALUES (?)", (sec,))
                        c.commit()
                        self.send_json(201, {"password": sec})
                    elif p == "/api/v1/drive/items/upload":
                        name = urllib.parse.parse_qs(parsed.query)["name"][0]
                        n = int(self.headers.get("Content-Length", "0"))
                        data = self.rfile.read(n)
                        with open(os.path.join(self.storage_root(), name), "wb") as f:
                            f.write(data)
                        iid = next_id("drv")
                        c.execute("INSERT INTO drive_items(id, name, rel_path) VALUES (?, ?, ?)", (iid, name, name))
                        c.commit()
                        self.send_json(201, {"id": iid, "name": name})
                    elif p == "/api/v1/drive/rescan":
                        reconcile_disk(data_dir, db_path)
                        self.send_json(202, {"state": "idle"})
                    elif p == "/api/v1/notes":
                        b = self.read_json()
                        nid = next_id("not")
                        c.execute("INSERT INTO notes(id, name, content) VALUES (?, ?, ?)", (nid, b["name"], b["content"]))
                        c.commit()
                        self.send_json(201, {"id": nid})
                    elif p == "/api/v1/shares":
                        b = self.read_json()
                        tok = next_id("shr")
                        c.execute("INSERT INTO shares(token, item_id, password) VALUES (?, ?, ?)",
                                  (tok, b["item_id"], b.get("password", "")))
                        c.commit()
                        self.send_json(201, {"url": f"http://localhost/s/{tok}"})
                    elif p.startswith("/api/v1/public/shares/") and p.endswith("/unlock"):
                        tok = p.split("/")[5]
                        b = self.read_json()
                        row = c.execute("SELECT password FROM shares WHERE token = ?", (tok,)).fetchone()
                        if not row or row[0] != b.get("password"):
                            self.send_response(403); self.end_headers(); return
                        unlocked_shares.add(tok)
                        self.send_response(204); self.end_headers()
                    elif p == "/api/v1/calendars":
                        if not HAS_CALENDAR:
                            self.send_response(404); self.end_headers(); return
                        b = self.read_json()
                        cid = next_id("cal")
                        c.execute("INSERT INTO calendars(id, name, slug) VALUES (?, ?, 'cal-slug')", (cid, b["name"]))
                        c.commit()
                        self.send_json(201, {"id": cid, "slug": "cal-slug"})
                    elif p == "/api/v1/calendar/events":
                        b = self.read_json()
                        eid = next_id("evt")
                        c.execute("INSERT INTO events(id, calendar_id, summary) VALUES (?, ?, ?)",
                                  (eid, b["calendar_id"], b["summary"]))
                        c.commit()
                        self.send_json(201, {"id": eid})
                    elif p == "/api/v1/address-books":
                        b = self.read_json()
                        bid = next_id("abk")
                        slug = "book-" + bid
                        c.execute("INSERT INTO address_books(id, name, slug) VALUES (?, ?, ?)", (bid, b["name"], slug))
                        c.commit()
                        self.send_json(201, {"id": bid, "slug": slug})
                    elif p.startswith("/api/v1/address-books/") and p.endswith("/contacts"):
                        bid = p.split("/")[4]
                        b = self.read_json()
                        cid = next_id("cnt")
                        c.execute("INSERT INTO contacts(id, book_id, first_name, last_name) VALUES (?, ?, ?, ?)",
                                  (cid, bid, b["first_name"], b["last_name"]))
                        c.commit()
                        self.send_json(201, {"id": cid})
                    else:
                        self.send_response(404); self.end_headers()
                finally:
                    c.close()

        http.server.ThreadingHTTPServer.allow_reuse_address = True
        srv = http.server.ThreadingHTTPServer((host, port), Handler)

        def handle_term(_signum, _frame):
            threading.Thread(target=srv.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, handle_term)
        signal.signal(signal.SIGINT, handle_term)
        print(json.dumps({"msg": "listening", "addr": f"{host}:{port}"}, separators=(",", ":")), flush=True)
        srv.serve_forever(poll_interval=0.05)
        srv.server_close()
    finally:
        if os.path.exists(lock_file):
            os.remove(lock_file)

cmd = sys.argv[1] if len(sys.argv) > 1 else ""
if cmd == "serve":
    cmd_serve()
elif cmd == "backup":
    cmd_backup(sys.argv[2:])
elif cmd == "restore":
    cmd_restore(sys.argv[2:])
else:
    print(f"unknown command {cmd}", file=sys.stderr)
    sys.exit(1)
'''


class HelpersTest(unittest.TestCase):
    def test_no_sleep_in_drill_script(self):
        with open(SCRIPT, encoding="utf-8") as f:
            src = f.read()
        self.assertIsNone(
            re.search(r"\btime\.sleep\s*\(", src),
            "test-release-upgrade.py must wait on observable state and never call time.sleep",
        )

    def test_make_wrong_master_key_preserves_id_and_flips_bytes(self):
        orig_bytes = bytes(range(32))
        raw = f"# comment\nauto-1:{base64.b64encode(orig_bytes).decode()}\n"
        wrong = MOD.make_wrong_master_key(raw)
        key_id, encoded = wrong.split(":", 1)
        self.assertEqual(key_id, "auto-1")
        decoded = base64.b64decode(encoded)
        self.assertEqual(len(decoded), 32)
        self.assertNotEqual(decoded, orig_bytes)
        self.assertEqual(decoded[0], orig_bytes[0] ^ 0xFF)
        self.assertEqual(decoded[1:], orig_bytes[1:])

    def test_next_totp_step_never_exceeds_skew_window(self):
        self.assertEqual(MOD.next_totp_step(None, now=300), 10)
        self.assertEqual(MOD.next_totp_step(10, now=300), 11)
        self.assertEqual(MOD.next_totp_step(10, now=330), 11)
        self.assertEqual(MOD.next_totp_step(10, now=360), 12)
        with self.assertRaises(RuntimeError):
            MOD.next_totp_step(11, now=300)

    def test_parse_sse_events(self):
        stream = io.BytesIO(
            b": ping\n\n"
            b"event: job.updated\n"
            b'data: {"job":{"kind":"backup.restore_reconcile","status":"running"}}\n\n'
            b"event: job.updated\n"
            b'data: {"job":{"kind":"backup.restore_reconcile","status":"succeeded"}}\n\n'
        )
        events = list(MOD.parse_sse_events(stream))
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0][0], "job.updated")
        self.assertIn('"running"', events[0][1])
        self.assertIn('"succeeded"', events[1][1])


    def test_wait_for_restore_reconcile_waits_on_admin_sse(self):
        td = tempfile.mkdtemp(prefix="upgrade-sse-admin-")
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", td], check=False))

        subscribed = threading.Event()
        job_state = {"status": "running"}

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                if self.path.startswith("/api/v1/admin/jobs"):
                    body = json.dumps({
                        "items": [{"id": "job_new", "kind": "backup.restore_reconcile", "status": job_state["status"]}],
                    }).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/api/v1/admin/events":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(b": connected\n\n")
                    self.wfile.flush()
                    subscribed.set()
                    job_state["status"] = "succeeded"
                    evt = (
                        b"event: job.updated\n"
                        b'data: {"job":{"id":"job_new","kind":"backup.restore_reconcile","status":"succeeded"}}\n\n'
                    )
                    self.wfile.write(evt)
                    self.wfile.flush()
                else:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close(), t.join(timeout=5)))

        class StubServer:
            def wait_for_log(self, predicate, desc, timeout=120):
                line = '{"msg":"completed post-restore Storage Backend reconciliation"}\n'
                assert predicate(line)
                return line

        drill = MOD.Drill("/bin/true", "/bin/true", td, port=port)
        admin = drill.client()
        got_id = drill.wait_for_restore_reconcile(StubServer(), admin, td, {"job_old"})
        self.assertEqual(got_id, "job_new")
        self.assertTrue(subscribed.is_set(), "expected wait_for_restore_reconcile to subscribe to Admin SSE")

    def test_wait_for_drive_reconciled_waits_on_user_sse(self):
        td = tempfile.mkdtemp(prefix="upgrade-sse-drive-")
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", td], check=False))

        subscribed = threading.Event()
        drive_state = {"items": [{"id": "drv_1", "name": "Stale.txt"}]}

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                if self.path.startswith("/api/v1/drive/items"):
                    body = json.dumps({"items": drive_state["items"]}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/api/v1/events":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(b": connected\n\n")
                    self.wfile.flush()
                    subscribed.set()
                    drive_state["items"] = [{"id": "drv_2", "name": "ReconcileAdded.txt"}]
                    self.wfile.write(b'event: delta\ndata: {"change":1}\n\n')
                    self.wfile.flush()
                else:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close(), t.join(timeout=5)))

        drill = MOD.Drill("/bin/true", "/bin/true", td, port=port)
        admin = drill.client()
        items = drill.wait_for_drive_reconciled(admin, ["ReconcileAdded.txt"], ["Stale.txt"])
        self.assertIn("ReconcileAdded.txt", items)
        self.assertNotIn("Stale.txt", items)
        self.assertTrue(subscribed.is_set(), "expected wait_for_drive_reconciled to subscribe to User SSE")


class StandInDrillTest(unittest.TestCase):
    def run_with_standin(self, old_cfg, new_cfg, expect_schema=0, expect_mail=True, port=None):
        td = tempfile.mkdtemp(prefix="upgrade-drill-unit-")
        try:
            fake_impl = os.path.join(td, "fake_outpost.py")
            with open(fake_impl, "w", encoding="utf-8") as f:
                f.write(FAKE_OUTPOST_SRC)
            os.chmod(fake_impl, os.stat(fake_impl).st_mode | stat.S_IXUSR)

            call_log = os.path.join(td, "calls.jsonl")
            cfg = {"old": old_cfg, "new": new_cfg, "call_log": call_log}

            def make_wrapper(role):
                p = os.path.join(td, f"outpost-{role}")
                with open(p, "w", encoding="utf-8") as f:
                    f.write(
                        "#!/usr/bin/env bash\n"
                        f'export FAKE_ROLE="{role}"\n'
                        f"exec {sys.executable} -I {fake_impl} \"$@\"\n"
                    )
                os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)
                return p

            old_bin = make_wrapper("old")
            new_bin = make_wrapper("new")
            env = os.environ.copy()
            env["FAKE_CFG_JSON"] = json.dumps(cfg)
            env["OUTPOST_UPGRADE_PORT"] = str(port if port is not None else free_port())
            if expect_schema:
                env["OUTPOST_UPGRADE_EXPECT_SCHEMA"] = str(expect_schema)
            else:
                env.pop("OUTPOST_UPGRADE_EXPECT_SCHEMA", None)
            cmd = [sys.executable, "-I", SCRIPT, old_bin, new_bin]
            if expect_mail:
                cmd.append("--expect-mail")
            proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=180)
            calls = []
            if os.path.exists(call_log):
                with open(call_log, encoding="utf-8") as f:
                    calls = [json.loads(line) for line in f if line.strip()]
            return proc, calls
        finally:
            subprocess.run(["rm", "-rf", td], check=False)

    def test_standin_drills_concurrent(self):
        cases = [
            (
                "pre_v1_uses_candidate_backup",
                {"schema": 19, "has_backup": False, "has_calendar": False, "has_mail": False},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True},
                74,
                True,
                0,
                "PASS",
                ["new", "new"],
            ),
            (
                "v1_plus_uses_old_backup_no_new_migrations",
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True},
                74,
                True,
                0,
                "PASS",
                ["old", "new"],
            ),
            (
                "fails_when_candidate_backup_migrates_old_db",
                {"schema": 68, "has_backup": False, "has_calendar": True, "has_mail": True},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True, "faults": ["migrate_on_backup"]},
                74,
                True,
                None,
                'assert old_backup["schema_version"] == old_schema',
                None,
            ),
            (
                "fails_when_wrong_master_key_is_not_refused_on_restore",
                {"schema": 68, "has_backup": False, "has_calendar": True, "has_mail": True},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True, "faults": ["ignore_wrong_key"]},
                74,
                True,
                None,
                "unexpectedly succeeded",
                None,
            ),
            (
                "fails_when_wrong_master_key_is_accepted_on_startup",
                {"schema": 68, "has_backup": False, "has_calendar": True, "has_mail": True, "faults": ["ignore_wrong_key_on_serve"]},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True},
                74,
                True,
                None,
                "FAIL old-wrong-key started listening instead of refusing startup",
                None,
            ),
            (
                "fails_when_reconcile_skips_storage_backend_changes",
                {"schema": 68, "has_backup": False, "has_calendar": True, "has_mail": True},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True, "faults": ["skip_reconcile"]},
                74,
                True,
                None,
                'assert "ReconcileAdded.txt" in items',
                None,
            ),
            (
                "fails_when_premigration_copy_is_missing",
                {"schema": 68, "has_backup": False, "has_calendar": True, "has_mail": True},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True, "faults": ["skip_premigration"]},
                74,
                True,
                None,
                "with no pre-migration snapshot",
                None,
            ),
            (
                "fails_when_reconcile_marker_is_not_cleared",
                {"schema": 68, "has_backup": False, "has_calendar": True, "has_mail": True},
                {"schema": 74, "has_backup": True, "has_calendar": True, "has_mail": True, "faults": ["keep_marker"]},
                74,
                True,
                None,
                "FAIL restore_reconcile marker still exists after reconcile log",
                None,
            ),
        ]

        # Reserve distinct ports sequentially before fanning out so threads never collide.
        ports = []
        socks = []
        try:
            for _ in cases:
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                s.bind(("127.0.0.1", 0))
                ports.append(s.getsockname()[1])
                socks.append(s)
        finally:
            for s in socks:
                s.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=len(cases)) as pool:
            futures = {
                pool.submit(self.run_with_standin, old_cfg, new_cfg, expect_schema, expect_mail, port): (
                    name, want_rc, want_text, want_backup_roles
                )
                for (name, old_cfg, new_cfg, expect_schema, expect_mail, want_rc, want_text, want_backup_roles), port in zip(cases, ports)
            }
            for fut in concurrent.futures.as_completed(futures):
                name, want_rc, want_text, want_backup_roles = futures[fut]
                proc, calls = fut.result()
                with self.subTest(case=name):
                    if want_rc == 0:
                        self.assertEqual(proc.returncode, 0, f"{name} stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}")
                        self.assertIn(want_text, proc.stdout)
                        backup_roles = [c["role"] for c in calls if c.get("cmd") == "backup"]
                        self.assertEqual(backup_roles, want_backup_roles)
                    else:
                        self.assertNotEqual(proc.returncode, 0, f"{name} unexpectedly passed")
                        self.assertIn(want_text, proc.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
