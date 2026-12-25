#!/usr/bin/env python3
"""Zero-sleep live signed Apple Development daily-driver verification harness for
Outpost Drive for macOS (Ticket #1357 / Spec #1345).

Exercises the REAL signed:
  - ~/Applications/Outpost Drive.app (menu-bar companion app, testing-mode)
  - OutpostDriveFileProvider.appex (sandboxed NSFileProviderReplicatedExtension)
  - Contents/Helpers/outpost-drive.app (profile-backed Data Protection Keychain helper)
  - Contents/MacOS/outpost-drive via $PATH symlink (NSFileProviderManager + XPC)
against a REAL compiled `outpost` HTTPS server (ephemeral self-signed PEM CA)
fronted by a controllable local TCP proxy for deterministic offline/reconnect tests.

Zero `time.sleep` waits: synchronizes strictly on observable events:
  - `outpost serve` JSON stdout `"listening with TLS"`
  - Live backend SSE (`GET /api/v1/events?pillars=drive`) via threading.Condition
  - `outpost-drive status --watch --json` streaming NDJSON frames
  - `outpost-drive sync now` (`NSFileProviderManager.waitForStabilization()`)
  - macOS `select.kqueue()` (`EVFILT_VNODE` / `EVFILT_PROC`)
"""

from __future__ import annotations

import argparse
import datetime
import errno
import http.client
import json
import os
import re
import select
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import urllib.parse
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional

TEAM_ID = os.environ.get("OUTPOST_TEAM_ID", "89YC3TME7T")
APP_BUNDLE_ID = os.environ.get("OUTPOST_APP_BUNDLE_ID", "com.tumbleweedlabs.outpost.drive")
EXT_BUNDLE_ID = f"{APP_BUNDLE_ID}.file-provider"
APP_GROUP_ID = f"{TEAM_ID}.{APP_BUNDLE_ID}"
LSREGISTER = (
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/"
    "LaunchServices.framework/Support/lsregister"
)
SF_DATALESS = 0x40000000


@dataclass
class CheckResult:
    name: str
    passed: bool
    summary: str
    elapsed_sec: float


class HarnessError(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# Controllable raw-TLS TCP proxy (deterministic offline / reconnect, 0 sleep)
# ---------------------------------------------------------------------------


class ControllableTCPProxy:
    """Forwards raw TLS TCP connections to `target_host:target_port`.
    Toggling `set_online(False)` closes active connections and stops accepting/forwarding
    (simulating instant network loss / Wi-Fi disconnect without touching host Wi-Fi)."""

    def __init__(self, target_host: str, target_port: int) -> None:
        self.target_host = target_host
        self.target_port = target_port
        self._lock = threading.Lock()
        self._online = True
        self._stopped = False
        self._active_sockets: set[socket.socket] = set()

        self._server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._server.bind(("127.0.0.1", 0))
        self._server.listen(128)
        self.port: int = self._server.getsockname()[1]

        self._wake_r, self._wake_w = socket.socketpair()
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    def set_online(self, online: bool) -> None:
        to_close: list[socket.socket] = []
        with self._lock:
            self._online = online
            if not online:
                to_close = list(self._active_sockets)
                self._active_sockets.clear()
        for s in to_close:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass

    def stop(self) -> None:
        self.set_online(False)
        with self._lock:
            self._stopped = True
        try:
            self._wake_w.send(b"x")
        except OSError:
            pass
        try:
            self._server.close()
        except OSError:
            pass
        self._thread.join(timeout=5.0)
        for s in (self._wake_r, self._wake_w):
            try:
                s.close()
            except OSError:
                pass

    def _accept_loop(self) -> None:
        while True:
            with self._lock:
                if self._stopped:
                    return
            try:
                readable, _, _ = select.select([self._server, self._wake_r], [], [])
            except OSError:
                return
            if self._wake_r in readable:
                return
            if self._server in readable:
                try:
                    client_sock, _ = self._server.accept()
                except OSError:
                    return
                with self._lock:
                    is_online = self._online
                    if is_online:
                        self._active_sockets.add(client_sock)
                if not is_online:
                    # Immediate RST/close so client observes instant connection failure.
                    try:
                        client_sock.close()
                    except OSError:
                        pass
                    continue
                threading.Thread(
                    target=self._handle_client, args=(client_sock,), daemon=True
                ).start()

    def _handle_client(self, client_sock: socket.socket) -> None:
        upstream: Optional[socket.socket] = None
        try:
            upstream = socket.create_connection((self.target_host, self.target_port), timeout=5.0)
            # Clear the connect timeout so idle long-lived SSE streams stay connected indefinitely.
            upstream.settimeout(None)
            with self._lock:
                if not self._online or self._stopped:
                    raise OSError("proxy offline")
                self._active_sockets.add(upstream)
            t1 = threading.Thread(
                target=self._pipe, args=(client_sock, upstream), daemon=True
            )
            t2 = threading.Thread(
                target=self._pipe, args=(upstream, client_sock), daemon=True
            )
            t1.start()
            t2.start()
            t1.join()
            t2.join()
        except OSError:
            pass
        finally:
            for s in (client_sock, upstream):
                if s is None:
                    continue
                with self._lock:
                    self._active_sockets.discard(s)
                try:
                    s.close()
                except OSError:
                    pass

    @staticmethod
    def _pipe(src: socket.socket, dst: socket.socket) -> None:
        try:
            while True:
                data = src.recv(65536)
                if not data:
                    break
                dst.sendall(data)
        except OSError:
            pass
        finally:
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass


# ---------------------------------------------------------------------------
# Ephemeral PKI + Live Outpost Server + Observable Backend SSE Stream
# ---------------------------------------------------------------------------


def generate_pki(pki_dir: Path) -> tuple[Path, Path, Path]:
    pki_dir.mkdir(parents=True, exist_ok=True)
    ca_key = pki_dir / "ca.key"
    ca_pem = pki_dir / "ca.pem"
    ca_cnf = pki_dir / "ca.cnf"
    srv_key = pki_dir / "server.key"
    srv_csr = pki_dir / "server.csr"
    srv_crt = pki_dir / "server.crt"
    ext_cnf = pki_dir / "leaf-ext.cnf"
    ca_cnf.write_text(
        "[req]\n"
        "distinguished_name = dn\n"
        "x509_extensions = v3_ca\n"
        "prompt = no\n"
        "[dn]\n"
        "CN = Outpost macOS Daily-Driver CA\n"
        "[v3_ca]\n"
        "basicConstraints = critical,CA:TRUE\n"
        "keyUsage = critical,keyCertSign,cRLSign\n"
        "subjectKeyIdentifier = hash\n"
        "authorityKeyIdentifier = keyid:always,issuer\n",
        encoding="utf-8",
    )
    ext_cnf.write_text(
        "basicConstraints=CA:FALSE\n"
        "keyUsage=digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\n"
        "subjectKeyIdentifier=hash\n"
        "authorityKeyIdentifier=keyid,issuer\n"
        "subjectAltName=IP:127.0.0.1,DNS:localhost\n",
        encoding="utf-8",
    )
    subprocess.run(
        [
            "/usr/bin/openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            str(ca_key),
            "-out",
            str(ca_pem),
            "-days",
            "2",
            "-config",
            str(ca_cnf),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        [
            "/usr/bin/openssl",
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            str(srv_key),
            "-out",
            str(srv_csr),
            "-subj",
            "/CN=127.0.0.1",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        [
            "/usr/bin/openssl",
            "x509",
            "-req",
            "-in",
            str(srv_csr),
            "-CA",
            str(ca_pem),
            "-CAkey",
            str(ca_key),
            "-CAcreateserial",
            "-out",
            str(srv_crt),
            "-days",
            "2",
            "-extfile",
            str(ext_cnf),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return ca_pem, srv_crt, srv_key


def allocate_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class BackendSSEWatcher:
    """Subscribes directly to the backend `outpost` SSE endpoint (`/api/v1/events?pillars=drive`)
    with admin session cookie so tests wait on real server commits with zero sleeps."""

    def __init__(self, host: str, port: int, ssl_ctx: ssl.SSLContext, cookie: str) -> None:
        self._host = host
        self._port = port
        self._ssl_ctx = ssl_ctx
        self._cookie = cookie
        self._cond = threading.Condition()
        self._events: list[tuple[str, dict[str, Any]]] = []
        self._connected = False
        self._stopped = False
        self._conn: Optional[http.client.HTTPSConnection] = None
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def wait_connected(self, timeout: float = 15.0) -> None:
        with self._cond:
            ok = self._cond.wait_for(lambda: self._connected or self._stopped, timeout=timeout)
            if not ok or not self._connected:
                raise HarnessError("Timed out connecting backend SSE watcher")

    def event_count(self) -> int:
        with self._cond:
            return len(self._events)

    def wait_for(
        self,
        predicate: Callable[[str, dict[str, Any]], bool],
        start_index: int = 0,
        timeout: float = 20.0,
    ) -> tuple[str, dict[str, Any]]:
        def _find() -> Optional[tuple[str, dict[str, Any]]]:
            for ev_name, payload in self._events[start_index:]:
                if predicate(ev_name, payload):
                    return (ev_name, payload)
            return None

        with self._cond:
            found: list[tuple[str, dict[str, Any]]] = []

            def _check() -> bool:
                res = _find()
                if res is not None:
                    found.append(res)
                    return True
                return self._stopped

            self._cond.wait_for(_check, timeout=timeout)
            if found:
                return found[0]
            raise HarnessError(
                f"Timed out waiting for backend SSE event (saw {len(self._events) - start_index} events since {start_index})"
            )

    def stop(self) -> None:
        with self._cond:
            self._stopped = True
            self._cond.notify_all()
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass

    def _run(self) -> None:
        try:
            conn = http.client.HTTPSConnection(self._host, self._port, context=self._ssl_ctx, timeout=None)
            self._conn = conn
            conn.request(
                "GET",
                "/api/v1/events?pillars=drive",
                headers={"Cookie": self._cookie, "Accept": "text/event-stream"},
            )
            resp = conn.getresponse()
            if resp.status != 200:
                return
            with self._cond:
                self._connected = True
                self._cond.notify_all()

            event_name = "message"
            data_lines: list[str] = []
            while True:
                raw_line = resp.readline()
                if not raw_line:
                    break
                line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                if not line:
                    if data_lines:
                        raw_data = "\n".join(data_lines)
                        try:
                            parsed = json.loads(raw_data)
                        except json.JSONDecodeError:
                            parsed = {"raw": raw_data}
                        with self._cond:
                            self._events.append((event_name, parsed))
                            self._cond.notify_all()
                        data_lines = []
                    event_name = "message"
                elif line.startswith("event:"):
                    event_name = line[len("event:") :].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[len("data:") :].strip())
        except Exception:
            pass
        finally:
            with self._cond:
                self._stopped = True
                self._cond.notify_all()


class LiveOutpostBackend:
    """Starts a real `outpost serve` TLS server behind a ControllableTCPProxy."""

    def __init__(self, outpost_bin: str, temp_root: Path) -> None:
        self.outpost_bin = outpost_bin
        self.temp_root = temp_root
        self.ca_pem, self.srv_crt, self.srv_key = generate_pki(temp_root / "pki")
        self.ssl_ctx = ssl.create_default_context(cafile=str(self.ca_pem))
        self.data_dir = temp_root / "outpost-data"
        self.data_dir.mkdir(parents=True, exist_ok=True)

        self.backend_port = 0
        self.proxy: Optional[ControllableTCPProxy] = None
        self.proxy_url = ""
        self.backend_url = ""
        self.proc: Optional[subprocess.Popen[str]] = None
        self._stderr_lines: list[str] = []

        last_err: Optional[Exception] = None
        for attempt in range(1, 4):
            self._stderr_lines = []
            attempt_data = self.data_dir / f"attempt-{attempt}"
            attempt_data.mkdir(parents=True, exist_ok=True)
            proxy: Optional[ControllableTCPProxy] = None
            proc: Optional[subprocess.Popen[str]] = None
            try:
                backend_port = allocate_loopback_port()
                proxy = ControllableTCPProxy("127.0.0.1", backend_port)
                proxy_url = f"https://127.0.0.1:{proxy.port}"
                backend_url = f"https://127.0.0.1:{backend_port}"

                env = {k: v for k, v in os.environ.items() if not k.startswith("OUTPOST_")}
                env.update(
                    {
                        "OUTPOST_DATA_DIR": str(attempt_data),
                        "OUTPOST_LISTEN_ADDR": f"127.0.0.1:{backend_port}",
                        "OUTPOST_PUBLIC_URL": proxy_url,
                        "OUTPOST_LOG_FORMAT": "json",
                        "OUTPOST_TLS_CERT_FILE": str(self.srv_crt),
                        "OUTPOST_TLS_KEY_FILE": str(self.srv_key),
                        "OUTPOST_HTTPS_ENFORCEMENT": "enforce",
                    }
                )
                proc = subprocess.Popen(
                    [self.outpost_bin, "serve"],
                    cwd=str(attempt_data),
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    bufsize=1,
                )
                self.backend_port = backend_port
                self.proxy = proxy
                self.proxy_url = proxy_url
                self.backend_url = backend_url
                self.proc = proc
                threading.Thread(target=self._drain_stderr, daemon=True).start()
                self._wait_listening()
                break
            except Exception as exc:
                last_err = exc
                if proc is not None and proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
                if proxy is not None:
                    proxy.stop()
        else:
            raise HarnessError(f"outpost serve failed after 3 attempts: {last_err}")

        self.admin_cookie = ""
        self.admin_user_id = ""
        self.sse: Optional[BackendSSEWatcher] = None

        # Verify /readyz via backend.
        status, _, _ = self.request("GET", "/readyz")
        if status != 200:
            raise HarnessError(f"/readyz failed with HTTP {status}")

    def _drain_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self._stderr_lines.append(line.rstrip())

    def _wait_listening(self) -> None:
        assert self.proc.stdout is not None
        ready = threading.Event()
        collected: list[str] = []

        def _reader() -> None:
            assert self.proc.stdout is not None
            for line in self.proc.stdout:
                collected.append(line.rstrip())
                if '"listening with TLS"' in line:
                    ready.set()
                    break
            # Keep draining stdout after ready so pipe never fills.
            for _ in self.proc.stdout:
                pass

        threading.Thread(target=_reader, daemon=True).start()
        if not ready.wait(timeout=30.0):
            raise HarnessError(
                f"outpost serve did not become ready.\nstdout:\n{''.join(collected)}\nstderr:\n{''.join(self._stderr_lines)}"
            )

    def stop(self) -> None:
        if self.sse is not None:
            self.sse.stop()
        self.proxy.stop()
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()

    def request(
        self,
        method: str,
        path: str,
        body: Optional[bytes] = None,
        headers: Optional[dict[str, str]] = None,
        via_proxy: bool = False,
    ) -> tuple[int, dict[str, str], bytes]:
        port = self.proxy.port if via_proxy else self.backend_port
        conn = http.client.HTTPSConnection("127.0.0.1", port, context=self.ssl_ctx, timeout=20)
        try:
            req_headers = dict(headers or {})
            if self.admin_cookie and "Cookie" not in req_headers:
                req_headers["Cookie"] = self.admin_cookie
            if method in ("POST", "PUT", "PATCH", "DELETE") and "Origin" not in req_headers:
                req_headers["Origin"] = self.proxy_url
            conn.request(method, path, body=body, headers=req_headers)
            resp = conn.getresponse()
            resp_body = resp.read()
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            # Collect Set-Cookie explicitly so we never lose it.
            set_cookies = resp.headers.get_all("Set-Cookie") or []
            if set_cookies:
                resp_headers["_set_cookies"] = "\n".join(set_cookies)
            return resp.status, resp_headers, resp_body
        finally:
            conn.close()

    def setup_admin(self) -> None:
        payload = json.dumps(
            {
                "email": "daily-driver@example.test",
                "username": "dailydriver",
                "password": "correct horse battery staple",
            }
        ).encode("utf-8")
        status, headers, body = self.request(
            "POST", "/api/v1/auth/setup", body=payload, headers={"Content-Type": "application/json"}
        )
        if status != 201:
            raise HarnessError(f"POST /api/v1/auth/setup failed: {status} {body!r}")
        for raw_sc in headers.get("_set_cookies", "").splitlines():
            first = raw_sc.split(";", 1)[0].strip()
            if first.startswith("__Host-outpost_session=") or first.startswith("outpost_session="):
                self.admin_cookie = first
                break
        if not self.admin_cookie:
            raise HarnessError("Missing session cookie from /api/v1/auth/setup")
        data = json.loads(body)
        self.admin_user_id = (data.get("user") or {}).get("id") or data.get("id") or ""
        self.sse = BackendSSEWatcher("127.0.0.1", self.backend_port, self.ssl_ctx, self.admin_cookie)
        self.sse.wait_connected(timeout=15.0)

    def approve_authorize_url(self, auth_url: str) -> None:
        parsed = urllib.parse.urlparse(auth_url)
        path_and_query = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        status, headers, body = self.request("GET", path_and_query)
        if status != 302 or "location" not in headers:
            raise HarnessError(f"GET authorize failed: {status} {body!r}")
        loc = headers["location"]
        loc_parsed = urllib.parse.urlparse(loc)
        qs = urllib.parse.parse_qs(loc_parsed.query)
        approval = (qs.get("approval") or [""])[0]
        if not approval:
            raise HarnessError(f"No approval id in Location: {loc}")
        c_status, _, c_body = self.request(
            "POST",
            f"/api/v1/oauth/consent/{approval}",
            body=json.dumps({"decision": "allow"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        if c_status != 200:
            raise HarnessError(f"POST consent failed: {c_status} {c_body!r}")
        redirect_to = json.loads(c_body)["redirect_to"]
        cb = urllib.parse.urlparse(redirect_to)
        cb_conn = http.client.HTTPConnection(cb.hostname or "127.0.0.1", cb.port or 80, timeout=15)
        try:
            cb_path = cb.path + (f"?{cb.query}" if cb.query else "")
            cb_conn.request("GET", cb_path)
            cb_resp = cb_conn.getresponse()
            cb_resp.read()
            if cb_resp.status != 200:
                raise HarnessError(f"Loopback callback returned {cb_resp.status}")
        finally:
            cb_conn.close()

    def list_devices(self) -> list[dict[str, Any]]:
        status, _, body = self.request("GET", "/api/v1/me/devices")
        if status != 200:
            raise HarnessError(f"GET /api/v1/me/devices failed: {status}")
        return json.loads(body).get("items", [])

    def sign_out_other_devices(self) -> None:
        status, _, body = self.request("POST", "/api/v1/me/devices/sign-out-others")
        if status != 204:
            raise HarnessError(f"sign-out-others failed: {status} {body!r}")

    def revoke_device(self, device_id: str) -> None:
        status, _, body = self.request("DELETE", f"/api/v1/me/devices/{device_id}")
        if status != 204:
            raise HarnessError(f"DELETE device {device_id} failed: {status} {body!r}")

    def wipe_locked_device(self, device_id: str) -> None:
        status, _, body = self.request("POST", f"/api/v1/me/devices/{device_id}/wipe")
        if status != 204:
            raise HarnessError(f"POST wipe device {device_id} failed: {status} {body!r}")

    def list_items(self, parent_id: Optional[str] = None) -> list[dict[str, Any]]:
        path = "/api/v1/drive/items" + (f"?parent_id={urllib.parse.quote(parent_id)}" if parent_id else "")
        status, _, body = self.request("GET", path)
        if status != 200:
            raise HarnessError(f"GET {path} failed: {status} {body!r}")
        return json.loads(body).get("items", [])

    def get_item(self, item_id: str) -> Optional[dict[str, Any]]:
        status, _, body = self.request("GET", f"/api/v1/drive/items/{item_id}")
        if status == 404:
            return None
        if status != 200:
            raise HarnessError(f"GET item {item_id} failed: {status} {body!r}")
        return json.loads(body)

    def upload_file(
        self,
        name: str,
        content: bytes,
        parent_id: Optional[str] = None,
        collision: Optional[str] = None,
        if_match: Optional[str] = None,
    ) -> dict[str, Any]:
        params: dict[str, str] = {"name": name}
        if parent_id:
            params["parent_id"] = parent_id
        if collision:
            params["collision"] = collision
        path = "/api/v1/drive/items/upload?" + urllib.parse.urlencode(params)
        headers = {"Content-Type": "application/octet-stream"}
        if if_match:
            headers["If-Match"] = if_match
        status, _, body = self.request("POST", path, body=content, headers=headers)
        if status not in (200, 201):
            raise HarnessError(f"upload {name} failed: {status} {body!r}")
        return json.loads(body)

    def replace_file(self, item_id: str, name: str, content: bytes, parent_id: Optional[str] = None) -> dict[str, Any]:
        item = self.get_item(item_id)
        if not item:
            raise HarnessError(f"Item {item_id} not found for replace")
        return self.upload_file(
            name=name,
            content=content,
            parent_id=parent_id,
            collision="replace",
            if_match=item.get("write_etag"),
        )

    def download_item(self, item_id: str) -> bytes:
        status, _, body = self.request("GET", f"/api/v1/drive/items/{item_id}/download")
        if status != 200:
            raise HarnessError(f"download {item_id} failed: {status} {body!r}")
        return body

    def list_shares(self, item_id: Optional[str] = None, lifecycle: str = "current") -> list[dict[str, Any]]:
        params: dict[str, str] = {"lifecycle": lifecycle}
        if item_id:
            params["item_id"] = item_id
        status, _, body = self.request("GET", "/api/v1/shares?" + urllib.parse.urlencode(params))
        if status != 200:
            raise HarnessError(f"GET /api/v1/shares failed: {status} {body!r}")
        return json.loads(body).get("items", [])

    def list_trash(self) -> list[dict[str, Any]]:
        status, _, body = self.request("GET", "/api/v1/drive/trash")
        if status != 200:
            raise HarnessError(f"GET /api/v1/drive/trash failed: {status} {body!r}")
        return json.loads(body).get("items", [])


# ---------------------------------------------------------------------------
# Zero-sleep Status Watch & kqueue Helpers
# ---------------------------------------------------------------------------


class StatusWatchStream:
    """Streams live NDJSON frames from `outpost-drive status --watch --json`
    (driven by DispatchSource in Swift) with zero sleeps."""

    def __init__(self, cli_env: dict[str, str]) -> None:
        self._cond = threading.Condition()
        self._frames: list[dict[str, Any]] = []
        self._stopped = False
        self._proc = subprocess.Popen(
            ["outpost-drive", "status", "--watch", "--json"],
            env=cli_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        threading.Thread(target=self._read_loop, daemon=True).start()

    def _read_loop(self) -> None:
        assert self._proc.stdout is not None
        try:
            for line in self._proc.stdout:
                line = line.strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except json.JSONDecodeError:
                    continue
                with self._cond:
                    self._frames.append(frame)
                    self._cond.notify_all()
        finally:
            with self._cond:
                self._stopped = True
                self._cond.notify_all()

    def frame_count(self) -> int:
        with self._cond:
            return len(self._frames)

    def wait_for(
        self,
        predicate: Callable[[dict[str, Any]], bool],
        start_index: int = 0,
        timeout: float = 25.0,
    ) -> dict[str, Any]:
        with self._cond:
            found: list[dict[str, Any]] = []

            def _check() -> bool:
                for f in self._frames[start_index:]:
                    if predicate(f):
                        found.append(f)
                        return True
                return self._stopped

            self._cond.wait_for(_check, timeout=timeout)
            if found:
                return found[0]
            last = self._frames[-1] if self._frames else None
            raise HarnessError(f"Timed out waiting for status --watch frame; last={last}")

    def stop(self) -> None:
        if self._proc.poll() is None:
            self._proc.terminate()
            try:
                self._proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._proc.kill()
                self._proc.wait()


def kqueue_wait_for_condition(
    watch_dir: Path,
    condition: Callable[[], Optional[Any]],
    timeout: float = 20.0,
) -> Any:
    """Zero-sleep macOS kqueue EVFILT_VNODE waiter on `watch_dir`."""
    res = condition()
    if res is not None:
        return res

    watch_dir.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(watch_dir), os.O_EVTONLY)
    kq = select.kqueue()
    try:
        ev = select.kevent(
            fd,
            filter=select.KQ_FILTER_VNODE,
            flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR,
            fflags=(
                select.KQ_NOTE_WRITE
                | select.KQ_NOTE_EXTEND
                | select.KQ_NOTE_ATTRIB
                | select.KQ_NOTE_RENAME
                | select.KQ_NOTE_DELETE
            ),
        )
        kq.control([ev], 0, 0)
        deadline = datetime.datetime.now(datetime.timezone.utc).timestamp() + timeout
        while True:
            res = condition()
            if res is not None:
                return res
            remaining = deadline - datetime.datetime.now(datetime.timezone.utc).timestamp()
            if remaining <= 0:
                raise HarnessError(f"Timed out in kqueue waiting on {watch_dir}")
            kq.control(None, 4, remaining)
    finally:
        kq.close()
        os.close(fd)


def wait_for_process_exit(pid: int, timeout: float = 10.0) -> bool:
    """Zero-sleep macOS kqueue EVFILT_PROC NOTE_EXIT waiter. Returns True if process exited."""
    kq = select.kqueue()
    try:
        ev = select.kevent(
            pid,
            filter=select.KQ_FILTER_PROC,
            flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
            fflags=select.KQ_NOTE_EXIT,
        )
        try:
            kq.control([ev], 0, 0)
        except OSError as exc:
            if exc.errno == errno.ESRCH:
                return True
            raise
        events = kq.control(None, 1, timeout)
        return bool(events)
    finally:
        kq.close()


def kill_outpost_drive_app() -> None:
    res = subprocess.run(["pgrep", "-x", "Outpost Drive"], capture_output=True, text=True)
    pids = [int(p) for p in res.stdout.split() if p.strip().isdigit()]
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for pid in pids:
        exited = wait_for_process_exit(pid, timeout=10.0)
        if not exited:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            wait_for_process_exit(pid, timeout=5.0)


def is_dataless(path: Path) -> tuple[bool, int]:
    st = os.lstat(path)
    flags = getattr(st, "st_flags", 0)
    return bool(flags & SF_DATALESS), int(st.st_blocks)


# ---------------------------------------------------------------------------
# CLI Runner Helpers
# ---------------------------------------------------------------------------


def run_cli(
    args: list[str],
    env: dict[str, str],
    cwd: Optional[Path] = None,
    check: bool = True,
) -> tuple[int, str, str]:
    proc = subprocess.run(
        ["outpost-drive", *args],
        env=env,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
    )
    if check and proc.returncode != 0:
        raise HarnessError(
            f"outpost-drive {' '.join(args)} failed (exit={proc.returncode}):\nstdout: {proc.stdout}\nstderr: {proc.stderr}"
        )
    return proc.returncode, proc.stdout, proc.stderr


def cli_login_no_browser(
    backend: LiveOutpostBackend,
    env: dict[str, str],
    device_name: str = "MacBook-DailyDriver",
) -> dict[str, Any]:
    """Runs `outpost-drive login --server <proxy_url> --ca-cert <ca.pem> --no-browser --json`,
    reads the authorization URL from stderr, and drives real browser consent with zero sleeps."""
    proc = subprocess.Popen(
        [
            "outpost-drive",
            "login",
            "--server",
            backend.proxy_url,
            "--ca-cert",
            str(backend.ca_pem),
            "--device-name",
            device_name,
            "--no-browser",
            "--json",
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    assert proc.stderr is not None and proc.stdout is not None
    auth_url_box: list[str] = []
    stderr_lines: list[str] = []
    url_event = threading.Event()

    stdout_chunks: list[str] = []

    def _read_stdout() -> None:
        assert proc.stdout is not None
        stdout_chunks.append(proc.stdout.read())

    def _read_stderr() -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            stderr_lines.append(line.rstrip())
            m = re.search(r"(https://127\.0\.0\.1:\d+/api/v1/oauth/authorize\S+)", line)
            if m and not auth_url_box:
                auth_url_box.append(m.group(1))
                url_event.set()

    t_out = threading.Thread(target=_read_stdout, daemon=True)
    t_err = threading.Thread(target=_read_stderr, daemon=True)
    t_out.start()
    t_err.start()
    if not url_event.wait(timeout=20.0):
        proc.kill()
        raise HarnessError(f"outpost-drive login did not emit authorize URL. stderr={stderr_lines}")

    backend.approve_authorize_url(auth_url_box[0])
    try:
        proc.wait(timeout=20)
    except subprocess.TimeoutExpired:
        sample_out = subprocess.run(["sample", str(proc.pid), "1", "-mayDie"], capture_output=True, text=True).stdout
        proc.kill()
        proc.wait()
        raise HarnessError(
            f"outpost-drive login timed out after callback.\nstderr={stderr_lines}\nstdout={''.join(stdout_chunks)}\nsample:\n{sample_out[:2500]}"
        )
    t_out.join(timeout=5)
    t_err.join(timeout=5)
    stdout_text = "".join(stdout_chunks)
    if proc.returncode != 0:
        raise HarnessError(
            f"outpost-drive login failed (exit={proc.returncode}):\nstdout: {stdout_text}\nstderr: {stderr_lines}"
        )
    return json.loads(stdout_text)


# ---------------------------------------------------------------------------
# Full Live Daily-Driver Verification Suite
# ---------------------------------------------------------------------------


class DailyDriverVerifier:
    def __init__(
        self,
        signed_app_src: Path,
        outpost_bin: str,
        install_dir: Path,
        keep_domain: bool,
        allow_overwrite_existing: bool = False,
    ) -> None:
        self.signed_app_src = signed_app_src
        self.outpost_bin = outpost_bin
        self.install_dir = install_dir
        self.keep_domain = keep_domain
        self.allow_overwrite_existing = allow_overwrite_existing
        self.temp_root = Path(tempfile.mkdtemp(prefix="outpost-daily-driver."))
        self.installed_app = self.install_dir / "Outpost Drive.app"
        self.app_group_dir = Path.home() / "Library" / "Group Containers" / APP_GROUP_ID
        self.path_bin_dir = self.temp_root / "bin"
        self.path_bin_dir.mkdir(parents=True, exist_ok=True)
        self.cli_env = dict(os.environ)
        self.cli_env["PATH"] = f"{self.path_bin_dir}:{os.environ.get('PATH', '/usr/bin:/bin')}"

        self.backend: Optional[LiveOutpostBackend] = None
        self.app_proc: Optional[subprocess.Popen[Any]] = None
        self.status_watch: Optional[StatusWatchStream] = None
        self.mountpoint: Optional[Path] = None
        self.results: list[CheckResult] = []
        self._saved_clipboard: Optional[bytes] = None
        self._did_install = False

        # Save user's clipboard before running so we restore it cleanly on exit (#39).
        clip_probe = subprocess.run(["pbpaste"], capture_output=True)
        if clip_probe.returncode == 0:
            self._saved_clipboard = clip_probe.stdout

    def record(self, name: str, fn: Callable[[], str]) -> None:
        start = datetime.datetime.now(datetime.timezone.utc).timestamp()
        print(f"\n==> [{len(self.results) + 1}] {name}", flush=True)
        try:
            summary = fn()
            elapsed = datetime.datetime.now(datetime.timezone.utc).timestamp() - start
            self.results.append(CheckResult(name=name, passed=True, summary=summary, elapsed_sec=elapsed))
            print(f"  [PASS] ({elapsed:.2f}s) {summary}", flush=True)
        except Exception as exc:
            elapsed = datetime.datetime.now(datetime.timezone.utc).timestamp() - start
            self.results.append(CheckResult(name=name, passed=False, summary=str(exc), elapsed_sec=elapsed))
            print(f"  [FAIL] ({elapsed:.2f}s) {exc}", file=sys.stderr, flush=True)
            raise

    def launch_companion_app(self) -> None:
        kill_outpost_drive_app()
        app_bin = self.installed_app / "Contents" / "MacOS" / "Outpost Drive"
        self.app_proc = subprocess.Popen(
            [str(app_bin)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )

    def ensure_mounted_and_sse_connected(self, start_index: int = 0) -> dict[str, Any]:
        assert self.status_watch is not None
        frame = self.status_watch.wait_for(
            lambda f: bool(f.get("mounted")) and bool(f.get("sse_connected")) and bool(f.get("mountpoint")),
            start_index=start_index,
            timeout=25.0,
        )
        self.mountpoint = Path(frame["mountpoint"])
        return frame

    def run_all(self) -> None:
        self.record("Install signed Outpost Drive.app, LaunchServices, pluginkit & $PATH symlink", self._step_install_and_path)
        self.record("Start live outpost HTTPS server (ephemeral CA) & OAuth PKCE login + Finder mount + 3-process Keychain/AppGroup diagnostics", self._step_login_mount_and_diagnostics)
        self.record("Live SSE remote -> Finder sync, APFS dataless placeholder, CLI offline / free-up-space & cache status", self._step_sse_and_offline_cache)
        self.record("Simulated atomic replace & backup-by-rename (x.md -> x.md~) preserving item ID & active Share Link", self._step_editor_saves_and_share_survival)
        self.record("Finder Copy Share Link action evaluation & NSPasteboard handoff wake with menu-bar app OPEN and CLOSED", self._step_copy_share_link_open_and_closed)
        self.record("Offline unsyncedEdits eviction guard & offline edit -> reconnect replay", self._step_offline_eviction_guard_and_replay)
        self.record("Live conflict Finder badge (exact decoration ID via fileproviderctl) & CLI Keep Both resolution", self._step_conflict_badge_and_resolution)
        self.record("Share-Link Trash-impact hold (Keep file vs Move to Trash & revoke Share Links)", self._step_trash_impact_hold)
        self.record("Offline file create -> manual sign-out zero data loss via .preserveDirtyUserData", self._step_offline_create_and_preserve_signout)
        self.record("Online SSE + token-confirmed lock (conflicts survive) -> same-user unlock", self._step_online_lock_and_unlock)
        self.record("Online SSE + token-confirmed wipe with menu-bar app OPEN", self._step_online_wipe_app_open)
        self.record("Offline reconnect lock (conflicts survive -> same-user unlock) & offline lock-to-wipe upgrade", self._step_offline_lock_and_wipe)
        self.record("Closed-app .appex-only terminal wipe while menu-bar app is closed (full erasure verified)", self._step_closed_app_wipe)

    # ---- Step 1 ----
    def _step_install_and_path(self) -> str:
        # Safety guard (#3): never silently destroy a developer's real Outpost Drive install or App Group data!
        existing_paths = [p for p in (self.installed_app, self.app_group_dir) if p.exists()]
        if existing_paths and not self.allow_overwrite_existing:
            joined = ", ".join(str(p) for p in existing_paths)
            raise HarnessError(
                f"Refusing to overwrite existing Outpost Drive install/data ({joined}). "
                f"Sign out / back up first, or re-run with --allow-overwrite-existing."
            )
        kill_outpost_drive_app()
        self.install_dir.mkdir(parents=True, exist_ok=True)
        # Unregister the build-tree copy and any sibling unsigned DerivedData-ci copies so
        # LaunchServices routes `outpost-drive://` URLs exclusively to ~/Applications/Outpost Drive.app.
        subprocess.run([LSREGISTER, "-u", str(self.signed_app_src)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        build_root = self.signed_app_src.parents[4] if len(self.signed_app_src.parents) > 4 else None
        if build_root is not None and build_root.name == "build" and build_root.is_dir():
            for sibling_app in build_root.glob("DerivedData*/Build/Products/*/Outpost Drive.app"):
                subprocess.run([LSREGISTER, "-u", str(sibling_app)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if self.installed_app.exists():
            subprocess.run([LSREGISTER, "-u", str(self.installed_app)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            shutil.rmtree(self.installed_app)
        if self.app_group_dir.exists():
            shutil.rmtree(self.app_group_dir)
        subprocess.run(["ditto", str(self.signed_app_src), str(self.installed_app)], check=True)
        self._did_install = True
        subprocess.run(["codesign", "--verify", "--deep", "--strict", str(self.installed_app)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        subprocess.run([LSREGISTER, "-f", "-R", "-trusted", str(self.installed_app)], check=True)
        ext_bundle = self.installed_app / "Contents" / "PlugIns" / "OutpostDriveFileProvider.appex"
        subprocess.run(["pluginkit", "-a", str(ext_bundle)], check=True)
        subprocess.run(["pluginkit", "-e", "use", "-i", EXT_BUNDLE_ID], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        cli_symlink = self.path_bin_dir / "outpost-drive"
        cli_target = self.installed_app / "Contents" / "MacOS" / "outpost-drive"
        cli_symlink.symlink_to(cli_target)
        _, ver_out, _ = run_cli(["--version"], env=self.cli_env)
        if "outpost-drive" not in ver_out:
            raise HarnessError(f"Unexpected --version output: {ver_out!r}")
        return f"Installed {self.installed_app}; $PATH symlink -> {os.readlink(cli_symlink)}; {ver_out.strip()}"

    # ---- Step 2 ----
    def _step_login_mount_and_diagnostics(self) -> str:
        self.backend = LiveOutpostBackend(self.outpost_bin, self.temp_root)
        self.backend.setup_admin()

        # Ensure clean starting state (remove any stale domain/keychain before sign-in).
        run_cli(["logout", "--discard", "--json"], env=self.cli_env, check=False)

        login_json = cli_login_no_browser(self.backend, self.cli_env, device_name="MacBook-DailyDriver")
        family_id = login_json.get("family_id", "")
        if not family_id.startswith("oaf_"):
            raise HarnessError(f"Expected oaf_* family_id in login JSON: {login_json}")

        # Start status --watch BEFORE launching Outpost Drive.app so we capture the live mount + SSE connect!
        self.status_watch = StatusWatchStream(self.cli_env)
        self.launch_companion_app()
        frame = self.ensure_mounted_and_sse_connected()
        assert self.mountpoint is not None
        if not self.mountpoint.exists():
            raise HarnessError(f"Mountpoint does not exist on disk: {self.mountpoint}")

        # Run diagnostics via $PATH symlink proving 3-process App Group, Data Protection Keychain,
        # domain supportsSyncingTrash=false, and restricted .appex XPC!
        _, diag_out, _ = run_cli(["diagnostics", "--json"], env=self.cli_env)
        diag = json.loads(diag_out)
        if not diag.get("overall_ok"):
            raise HarnessError(f"outpost-drive diagnostics failed: {diag}")

        # Verify Signed-in devices attribution on live server.
        devices = self.backend.list_devices()
        matched = [d for d in devices if d.get("id") == family_id]
        if not matched or matched[0].get("kind") != "drive" or matched[0].get("platform") != "macos":
            raise HarnessError(f"Unexpected Signed-in devices attribution: {devices}")

        return (
            f"Mounted at {self.mountpoint} (sse_connected={frame['sse_connected']}); "
            f"diagnostics overall_ok=true; Signed-in device {family_id} kind=drive platform=macos"
        )

    # ---- Step 3 ----
    def _step_sse_and_offline_cache(self) -> str:
        assert self.backend is not None and self.mountpoint is not None
        # Upload two files remotely via web API.
        readme_bytes = b"Outpost Drive macOS daily-driver readme content.\n"
        large_bytes = bytes((i * 17) & 0xFF for i in range(65536))
        self.backend.upload_file("readme.txt", readme_bytes)
        self.backend.upload_file("large-sample.bin", large_bytes)

        # Wait for Finder domain to materialize directory entries via SSE + waitForStabilization.
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        readme_path = self.mountpoint / "readme.txt"
        large_path = self.mountpoint / "large-sample.bin"
        kqueue_wait_for_condition(
            self.mountpoint,
            lambda: True if (readme_path.exists() and large_path.exists()) else None,
            timeout=20.0,
        )

        # Verify both start dataless (online-only APFS placeholders).
        readme_dataless, readme_blocks = is_dataless(readme_path)
        large_dataless, large_blocks = is_dataless(large_path)
        if not readme_dataless or not large_dataless:
            raise HarnessError(
                f"Expected online-only dataless placeholders initially: readme=({readme_dataless},{readme_blocks}), large=({large_dataless},{large_blocks})"
            )

        # Mark readme.txt Available Offline via CLI, read large-sample.bin on demand (auto-cached).
        run_cli(["offline", "readme.txt", "--json"], env=self.cli_env, cwd=self.mountpoint)
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        read_large = large_path.read_bytes()
        if read_large != large_bytes:
            raise HarnessError("On-demand read of large-sample.bin returned mismatched bytes")
        if readme_path.read_bytes() != readme_bytes:
            raise HarnessError("Read of Available Offline readme.txt returned mismatched bytes")
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        _, cache_out, _ = run_cli(["cache", "status", "--json"], env=self.cli_env)
        cache_before = json.loads(cache_out)
        if cache_before["available_offline_mark_count"] < 1 or cache_before["materialized_bytes"] <= 0:
            raise HarnessError(f"Unexpected cache status before eviction: {cache_before}")

        # Global free-up-space evicts disposable large-sample.bin while keeping Available Offline readme.txt!
        _, free_global_out, _ = run_cli(["free-up-space", "--json"], env=self.cli_env)
        free_global = json.loads(free_global_out)
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        large_dataless_after, _ = is_dataless(large_path)
        readme_dataless_after, _ = is_dataless(readme_path)
        if not large_dataless_after:
            raise HarnessError(f"Expected large-sample.bin evicted to dataless after global free-up-space; resp={free_global}")
        if readme_dataless_after:
            raise HarnessError("Available Offline readme.txt must NOT be evicted by global free-up-space")

        # Per-path free-up-space unmarks & evicts readme.txt cleanly.
        _, free_path_out, _ = run_cli(["free-up-space", "readme.txt", "--json"], env=self.cli_env, cwd=self.mountpoint)
        free_path = json.loads(free_path_out)
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        readme_dataless_final, _ = is_dataless(readme_path)
        if not readme_dataless_final or free_path.get("unmarked_offline") != 1:
            raise HarnessError(f"Per-path free-up-space did not unmark/evict readme.txt: {free_path}")

        return (
            f"Dataless verified; materialized={cache_before['materialized_bytes']}B "
            f"(offline={cache_before['available_offline_bytes']}B, auto={cache_before['auto_cached_bytes']}B); "
            f"global evicted {len(free_global.get('evicted_item_ids', []))} item(s) keeping offline file; per-path evicted cleanly"
        )

    # ---- Step 4 ----
    def _step_editor_saves_and_share_survival(self) -> str:
        assert self.backend is not None and self.backend.sse is not None and self.mountpoint is not None
        note_path = self.mountpoint / "vault-note.md"
        ev_idx = self.backend.sse.event_count()
        note_path.write_text("# Vault Note v1\n", encoding="utf-8")
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        self.backend.sse.wait_for(lambda ev, d: ev == "item.changed", start_index=ev_idx, timeout=20.0)

        items = self.backend.list_items()
        note_item = next((i for i in items if i["name"] == "vault-note.md"), None)
        if not note_item:
            raise HarnessError(f"vault-note.md not found on server after create: {items}")
        orig_id = note_item["id"]

        # Create active Share Link on vault-note.md via CLI --copy and verify clipboard!
        _, share_out, _ = run_cli(
            ["share", "create", "vault-note.md", "--label", "Daily Driver Link", "--copy", "--json"],
            env=self.cli_env,
            cwd=self.mountpoint,
        )
        share_json = json.loads(share_out)
        share_id = share_json["share"]["id"]
        share_url = share_json["copyable_url"]
        clip = subprocess.run(["pbpaste"], capture_output=True, text=True, check=True).stdout.strip()
        if clip != share_url:
            raise HarnessError(f"Clipboard mismatch after share create --copy: got {clip!r}, expected {share_url!r}")

        # 4a. Atomic temp-write + rename (`os.replace`, matching Obsidian / VS Code saves).
        t_atomic_start = datetime.datetime.now(datetime.timezone.utc).timestamp()
        ev_idx = self.backend.sse.event_count()
        tmp_path = self.mountpoint / ".vault-note.md.tmp"
        tmp_path.write_text("# Vault Note v2 (atomic replace)\n", encoding="utf-8")
        os.replace(tmp_path, note_path)
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        self.backend.sse.wait_for(
            lambda ev, d: ev == "item.changed" and d.get("resource_id") == orig_id,
            start_index=ev_idx,
            timeout=20.0,
        )
        t_atomic = datetime.datetime.now(datetime.timezone.utc).timestamp() - t_atomic_start
        v2_bytes = self.backend.download_item(orig_id)
        if v2_bytes != b"# Vault Note v2 (atomic replace)\n":
            raise HarnessError(f"Atomic save content mismatch: {v2_bytes!r}")
        active_shares_v2 = self.backend.list_shares(item_id=orig_id)
        if not any(s["id"] == share_id and s["status"] == "active" for s in active_shares_v2):
            raise HarnessError(f"Share Link did not survive atomic save: {active_shares_v2}")

        # 4b. Backup-by-rename (`vault-note.md` -> `vault-note.md~`) + ignored lock file + write new `vault-note.md`
        #     (matching LibreOffice / Vim saves). Verify ignored files NEVER upload BEFORE removing them locally (#21)!
        t_backup_start = datetime.datetime.now(datetime.timezone.utc).timestamp()
        lock_file = self.mountpoint / ".~lock.vault-note.md#"
        lock_file.write_text("libreoffice-lock", encoding="utf-8")
        backup_path = self.mountpoint / "vault-note.md~"
        ev_idx = self.backend.sse.event_count()
        os.rename(note_path, backup_path)
        note_path.write_text("# Vault Note v3 (backup-by-rename)\n", encoding="utf-8")
        self.backend.sse.wait_for(
            lambda ev, d: ev == "item.changed",
            start_index=ev_idx,
            timeout=90.0,
        )
        t_backup_upload = datetime.datetime.now(datetime.timezone.utc).timestamp() - t_backup_start
        t_sync_start = datetime.datetime.now(datetime.timezone.utc).timestamp()
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        t_backup_stabilize = datetime.datetime.now(datetime.timezone.utc).timestamp() - t_sync_start

        # Check server BEFORE deleting local ignored lock & backup files (#21)!
        server_items_before_unlink = self.backend.list_items()
        server_names_before_unlink = {i["name"] for i in server_items_before_unlink}
        if ".~lock.vault-note.md#" in server_names_before_unlink or "vault-note.md~" in server_names_before_unlink:
            raise HarnessError(f"Ignored editor temp/backup files leaked to server: {server_names_before_unlink}")

        # Clean up local editor artifacts after asserting server never received them.
        for artifact in (lock_file, backup_path):
            try:
                artifact.unlink()
            except FileNotFoundError:
                pass
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        server_items_after = self.backend.list_items()
        note_after = next((i for i in server_items_after if i["name"] == "vault-note.md"), None)
        if not note_after:
            raise HarnessError("vault-note.md missing after backup-by-rename save")
        v3_bytes = self.backend.download_item(note_after["id"])
        if v3_bytes != b"# Vault Note v3 (backup-by-rename)\n":
            raise HarnessError(f"Backup-by-rename content mismatch: {v3_bytes!r}")

        id_preserved = note_after["id"] == orig_id
        shares_after_v3 = self.backend.list_shares(item_id=note_after["id"])
        share_survived_v3 = any(s["id"] == share_id and s["status"] == "active" for s in shares_after_v3)
        if not id_preserved or not share_survived_v3:
            raise HarnessError(
                f"Backup-by-rename broke stable item ID or Share Link! orig_id={orig_id} after_id={note_after['id']} shares={shares_after_v3}"
            )

        self._vault_note_id = orig_id
        self._vault_share_id = share_id
        self._vault_share_url = share_url
        return (
            f"Atomic replace ({t_atomic:.2f}s) & backup-by-rename (upload={t_backup_upload:.2f}s, "
            f"stabilize={t_backup_stabilize:.2f}s) both preserved item ID {orig_id} "
            f"& active Share Link {share_id}; ignored .~lock.*# & *~ stayed local (verified before unlink)"
        )

    # ---- Step 5 ----
    def _step_copy_share_link_open_and_closed(self) -> str:
        assert self.mountpoint is not None
        note_path = self.mountpoint / "vault-note.md"
        # Evaluate Finder actions & decorations via Apple's fileproviderctl!
        eval_proc = subprocess.run(
            ["fileproviderctl", "evaluate", str(note_path)],
            capture_output=True,
            text=True,
            check=True,
        )
        eval_out = eval_proc.stdout + "\n" + eval_proc.stderr
        if "Copy Share Link" not in eval_out and "copy-share-link" not in eval_out:
            raise HarnessError(f"fileproviderctl evaluate did not report Copy Share Link action:\n{eval_out}")

        # Test Copy Share Link handoff delivery to NSPasteboard via real URL scheme wake:
        # 5a. Menu-bar app OPEN
        handoffs_path = self.app_group_dir / "outpost-drive" / "share-link-handoffs.json"
        handoff_dir = handoffs_path.parent
        handoff_dir.mkdir(parents=True, exist_ok=True)

        def trigger_handoff_and_verify_clipboard(label: str, expected_url: str) -> None:
            subprocess.run(["pbcopy"], input="stale-clipboard", text=True, check=True)
            hid = f"dd-{uuid.uuid4().hex[:12]}"
            now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            exp_iso = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
            doc = {
                "schema_version": 1,
                "updated_at": now_iso,
                "records": [
                    {
                        "handoff_id": hid,
                        "item_id": self._vault_note_id,
                        "item_name": "vault-note.md",
                        "share_id": self._vault_share_id,
                        "share_url": expected_url,
                        "created_at": now_iso,
                        "expires_at": exp_iso,
                        "status": "pending",
                    }
                ],
            }
            tmp_h = handoffs_path.with_suffix(".tmp")
            tmp_h.write_text(json.dumps(doc), encoding="utf-8")
            os.replace(tmp_h, handoffs_path)

            wake_url = f"outpost-drive://copy-share-link?handoff_id={hid}"
            subprocess.run(["open", "-g", wake_url], check=True)

            def _is_delivered() -> Optional[bool]:
                if not handoffs_path.exists():
                    return None
                try:
                    cur = json.loads(handoffs_path.read_text(encoding="utf-8"))
                except Exception:
                    return None
                matching = [r for r in cur.get("records", []) if r.get("handoff_id") == hid]
                if matching:
                    if matching[0].get("status") == "delivered":
                        return True
                    return None
                # `DriveShareLinkService` calls `pruneExpiredAndDelivered()` immediately after
                # `markDelivered()`, removing delivered records from `share-link-handoffs.json`.
                # Once our pending record is pruned, confirm `NSPasteboard` holds `expected_url`.
                clip_now = subprocess.run(["pbpaste"], capture_output=True, text=True, check=False).stdout.strip()
                if clip_now == expected_url:
                    return True
                return None

            kqueue_wait_for_condition(handoff_dir, _is_delivered, timeout=15.0)
            clip = subprocess.run(["pbpaste"], capture_output=True, text=True, check=True).stdout.strip()
            if clip != expected_url:
                raise HarnessError(f"Copy Share Link ({label}) clipboard mismatch: got {clip!r}, expected {expected_url!r}")

        trigger_handoff_and_verify_clipboard("app-open", self._vault_share_url)

        # 5b. Menu-bar app CLOSED -> wake via URL scheme launches Outpost Drive.app & copies to NSPasteboard!
        kill_outpost_drive_app()
        pgrep_closed = subprocess.run(["pgrep", "-x", "Outpost Drive"], capture_output=True, text=True)
        if pgrep_closed.stdout.strip():
            raise HarnessError("Outpost Drive.app was still running before closed-app wake test")

        trigger_handoff_and_verify_clipboard("app-closed", self._vault_share_url)
        pgrep_reopened = subprocess.run(["pgrep", "-x", "Outpost Drive"], capture_output=True, text=True)
        if not pgrep_reopened.stdout.strip():
            raise HarnessError("Outpost Drive.app did not launch on closed-app Copy Share Link wake")

        return "fileproviderctl confirmed Copy Share Link action; NSPasteboard handoff succeeded with menu-bar app both OPEN and CLOSED"

    # ---- Step 6 ----
    def _step_offline_eviction_guard_and_replay(self) -> str:
        assert self.backend is not None and self.backend.sse is not None and self.mountpoint is not None
        # Ensure the extension XPC connection is settled after Step 5 relaunched Outpost Drive.app.
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        note_path = self.mountpoint / "vault-note.md"
        # Take proxy OFFLINE -> edit file locally.
        self.backend.proxy.set_online(False)
        offline_text = "# Vault Note v4 (edited offline)\n"
        note_path.write_text(offline_text, encoding="utf-8")

        # Attempt to evict while edit is unsynced -> MUST fail with blockedByGuard (exit 4 / unsyncedEdits)!
        rc, free_out, free_err = run_cli(
            ["free-up-space", "vault-note.md", "--json"],
            env=self.cli_env,
            cwd=self.mountpoint,
            check=False,
        )
        if rc != 4:
            raise HarnessError(
                f"Expected exit code 4 (blockedByGuard / unsyncedEdits) when evicting dirty offline file, got rc={rc}\nstdout={free_out}\nstderr={free_err}"
            )
        if note_path.read_text(encoding="utf-8") != offline_text:
            raise HarnessError("Dirty offline edit lost after rejected eviction!")

        # Reconnect proxy -> sync now -> observe live server SSE commit!
        ev_idx = self.backend.sse.event_count()
        self.backend.proxy.set_online(True)
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        self.backend.sse.wait_for(
            lambda ev, d: ev == "item.changed" and d.get("resource_id") == self._vault_note_id,
            start_index=ev_idx,
            timeout=25.0,
        )
        replayed = self.backend.download_item(self._vault_note_id)
        if replayed != offline_text.encode("utf-8"):
            raise HarnessError(f"Offline edit replay mismatch: {replayed!r}")
        return "unsyncedEdits guard blocked eviction (exit 4); reconnect replayed offline edit cleanly to live server"

    # ---- Step 7 ----
    def _step_conflict_badge_and_resolution(self) -> str:
        assert self.backend is not None and self.backend.sse is not None and self.mountpoint is not None
        # Use a neutral filename with zero "conflict" substring so the decoration ID assertion
        # cannot be satisfied by the filename itself (#1).
        created = self.backend.upload_file("quarterly-plan.md", b"base-v1\n")
        doc_id = created["id"]
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        doc_path = self.mountpoint / "quarterly-plan.md"
        kqueue_wait_for_condition(self.mountpoint, lambda: True if doc_path.exists() else None, timeout=20.0)
        _ = doc_path.read_bytes()
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        # Go OFFLINE -> edit locally AND modify remotely on backend -> reconnect!
        self.backend.proxy.set_online(False)
        doc_path.write_text("local-mac-divergent-edit\n", encoding="utf-8")
        self.backend.replace_file(doc_id, "quarterly-plan.md", b"remote-web-divergent-edit\n")

        self.backend.proxy.set_online(True)
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        conflicts_dir = self.app_group_dir / "outpost-files-provider-conflicts" / "conflicts"

        def _find_conflict() -> Optional[dict[str, Any]]:
            _, out, _ = run_cli(["conflicts", "list", "--json"], env=self.cli_env)
            data = json.loads(out)
            for c in data.get("conflicts", []):
                if c.get("item_id") == doc_id:
                    return c
            return None

        conflict = kqueue_wait_for_condition(conflicts_dir, _find_conflict, timeout=25.0)
        conflict_id = conflict["id"]

        # Verify EXACT Finder decoration identifier via fileproviderctl evaluate (#1)!
        expected_deco = f"{EXT_BUNDLE_ID}.conflict"
        eval_proc = subprocess.run(
            ["fileproviderctl", "evaluate", str(doc_path)],
            capture_output=True,
            text=True,
            check=True,
        )
        eval_text = eval_proc.stdout + "\n" + eval_proc.stderr
        if expected_deco not in eval_text:
            raise HarnessError(
                f"Expected exact conflict decoration identifier '{expected_deco}' in fileproviderctl evaluate:\n{eval_text}"
            )

        # Resolve via CLI `conflicts resolve <id> --keep-both --json`!
        _, res_out, _ = run_cli(
            ["conflicts", "resolve", conflict_id, "--keep-both", "--json"],
            env=self.cli_env,
        )
        res_json = json.loads(res_out)
        if res_json.get("resolved_count") != 1:
            raise HarnessError(f"Expected resolved_count=1: {res_json}")
        copy_name = res_json["resolved"][0]["conflict_copy_filename"]
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        # Verify server has both original remote bytes and conflict copy with local bytes!
        if self.backend.download_item(doc_id) != b"remote-web-divergent-edit\n":
            raise HarnessError("Original file did not retain server bytes after Keep Both")
        items = self.backend.list_items()
        copy_item = next((i for i in items if i["name"] == copy_name), None)
        if not copy_item or self.backend.download_item(copy_item["id"]) != b"local-mac-divergent-edit\n":
            raise HarnessError(f"Conflict copy {copy_name} missing or wrong bytes on server")

        return f"Conflict {conflict_id} on quarterly-plan.md surfaced exact decoration '{expected_deco}' and resolved via CLI --keep-both ({copy_name})"

    # ---- Step 8 ----
    def _step_trash_impact_hold(self) -> str:
        assert self.backend is not None and self.mountpoint is not None
        note_path = self.mountpoint / "vault-note.md"
        # POSIX unlink on file with active Share Link -> .appex rejects deletion & stages trash_impact_hold!
        note_path.unlink()
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        hold_dir = self.app_group_dir / "outpost-drive"

        def _find_hold(exclude_id: Optional[str] = None) -> Optional[dict[str, Any]]:
            _, out, _ = run_cli(["conflicts", "list", "--json"], env=self.cli_env)
            data = json.loads(out)
            for c in data.get("conflicts", []):
                if (
                    c.get("kind") == "trash_impact_hold"
                    and c.get("item_id") == self._vault_note_id
                    and c.get("id") != exclude_id
                ):
                    return c
            return None

        hold = kqueue_wait_for_condition(hold_dir, _find_hold, timeout=20.0)
        hold_id = hold["id"]

        # 8a. Resolve with --keep-file -> file & Share Link stay intact, hold cleared!
        run_cli(["conflicts", "resolve", hold_id, "--keep-file", "--json"], env=self.cli_env)
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        if self.backend.get_item(self._vault_note_id) is None:
            raise HarnessError("Item disappeared after Trash hold --keep-file")
        if any(t.get("original_path") == "vault-note.md" for t in self.backend.list_trash()):
            raise HarnessError("Item appeared in Trash after --keep-file")
        kqueue_wait_for_condition(self.mountpoint, lambda: True if note_path.exists() else None, timeout=20.0)

        # 8b. Delete again -> require a brand-new hold ID != hold_id (#22) -> resolve with --confirm-trash!
        note_path.unlink()
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        hold2 = kqueue_wait_for_condition(hold_dir, lambda: _find_hold(exclude_id=hold_id), timeout=20.0)
        run_cli(["conflicts", "resolve", hold2["id"], "--confirm-trash", "--json"], env=self.cli_env)
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        trash_items = self.backend.list_trash()
        if not any(t.get("original_path") == "vault-note.md" for t in trash_items):
            raise HarnessError(f"vault-note.md not found in Drive Trash after --confirm-trash: {trash_items}")
        active_shares = self.backend.list_shares(item_id=self._vault_note_id)
        if any(s["id"] == self._vault_share_id for s in active_shares):
            raise HarnessError(f"Share Link remained active after --confirm-trash: {active_shares}")

        return f"Trash-impact holds ({hold_id} -> {hold2['id']}) verified for both --keep-file and --confirm-trash (revoked Share Link & moved to Trash)"

    # ---- Step 9 ----
    def _step_offline_create_and_preserve_signout(self) -> str:
        assert self.backend is not None and self.status_watch is not None and self.mountpoint is not None
        # Take proxy OFFLINE -> create brand new unsent file in mounted Finder folder.
        self.backend.proxy.set_online(False)
        nonce = f"unsent-preserve-nonce-{uuid.uuid4().hex}"
        dirty_path = self.mountpoint / "unsent-flight-draft.txt"
        dirty_path.write_text(nonce, encoding="utf-8")

        # Interactive logout MUST exit 4 with a structured blocked-by-guard error (#23)!
        rc_block, block_out, block_err = run_cli(["logout", "--json"], env=self.cli_env, check=False)
        if rc_block != 4:
            raise HarnessError(
                f"Expected exit code 4 (blockedByGuard) on logout with unsent offline file, got {rc_block}; out={block_out}; err={block_err}"
            )
        try:
            err_code = json.loads(block_err).get("error", {}).get("code", "")
        except json.JSONDecodeError:
            err_code = ""
        if err_code != "unsaved_changes":
            raise HarnessError(f"Unexpected logout block error code: {err_code!r} (stderr={block_err!r})")

        # Export unsaved copies via `.preserveDirtyUserData`!
        export_dir = self.temp_root / "unsaved-export"
        _, exp_out, _ = run_cli(
            ["logout", "--export-unsaved", str(export_dir), "--json"],
            env=self.cli_env,
        )
        exp_json = json.loads(exp_out)
        exported_root = Path(exp_json.get("exported_backup_path") or str(export_dir))
        matches = list(exported_root.rglob("unsent-flight-draft.txt"))
        if not matches:
            raise HarnessError(f"unsent-flight-draft.txt not found under exported backup {exported_root}; json={exp_json}")
        if matches[0].read_text(encoding="utf-8") != nonce:
            raise HarnessError("Exported dirty file contents did not match original nonce!")

        # Bring proxy back ONLINE and sign back in cleanly, waiting on a NEW status frame (#2)!
        self.backend.proxy.set_online(True)
        idx_before_login = self.status_watch.frame_count()
        login_json = cli_login_no_browser(self.backend, self.cli_env, device_name="MacBook-DailyDriver-Rev")
        self._current_family_id = login_json["family_id"]
        self.launch_companion_app()
        self.ensure_mounted_and_sse_connected(start_index=idx_before_login)
        return f"Interactive logout blocked (exit 4, code={err_code}); --export-unsaved preserved unsent-flight-draft.txt byte-for-byte via .preserveDirtyUserData"

    def _seed_live_conflict(self, filename: str) -> dict[str, Any]:
        assert self.backend is not None and self.mountpoint is not None
        created = self.backend.upload_file(filename, b"rev-base\n")
        doc_id = created["id"]
        # Trigger root container enumeration on freshly registered domains before waiting on kqueue.
        try:
            _ = list(self.mountpoint.iterdir())
        except OSError:
            pass
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        doc_path = self.mountpoint / filename
        def _check_doc_exists() -> Optional[bool]:
            try:
                _ = list(self.mountpoint.iterdir())
            except OSError:
                pass
            return True if doc_path.exists() else None
        kqueue_wait_for_condition(self.mountpoint, _check_doc_exists, timeout=20.0)
        _ = doc_path.read_bytes()
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        self.backend.proxy.set_online(False)
        doc_path.write_text("local-before-rev\n", encoding="utf-8")
        self.backend.replace_file(doc_id, filename, b"server-before-rev\n")
        self.backend.proxy.set_online(True)
        run_cli(["sync", "now", "--json"], env=self.cli_env)

        conflicts_dir = self.app_group_dir / "outpost-files-provider-conflicts" / "conflicts"
        return kqueue_wait_for_condition(
            conflicts_dir,
            lambda: next(
                (c for c in json.loads(run_cli(["conflicts", "list", "--json"], env=self.cli_env)[1]).get("conflicts", []) if c.get("item_id") == doc_id),
                None,
            ),
            timeout=20.0,
        )

    # ---- Step 10 ----
    def _step_online_lock_and_unlock(self) -> str:
        assert self.backend is not None and self.status_watch is not None
        lock_conflict = self._seed_live_conflict("budget-lock-online.md")

        # Trigger bulk sign-out-others while SSE is live -> token confirms `lock`!
        idx = self.status_watch.frame_count()
        self.backend.sign_out_other_devices()
        locked_frame = self.status_watch.wait_for(
            lambda f: f.get("connection_state") == "locked",
            start_index=idx,
            timeout=25.0,
        )

        # Confirm conflict survived `lock`!
        _, after_lock_conflicts_out, _ = run_cli(["conflicts", "list", "--json"], env=self.cli_env)
        after_lock_conflicts = json.loads(after_lock_conflicts_out).get("conflicts", [])
        if not any(c["id"] == lock_conflict["id"] for c in after_lock_conflicts):
            raise HarnessError(f"Conflict did not survive online lock revocation! {after_lock_conflicts}")

        # Same-user re-sign-in unlocks cleanly, waiting on a NEW status frame (#2)!
        idx_unlock = self.status_watch.frame_count()
        login_json = cli_login_no_browser(self.backend, self.cli_env, device_name="MacBook-DailyDriver-Unlocked")
        self._current_family_id = login_json["family_id"]
        self.launch_companion_app()
        self.ensure_mounted_and_sse_connected(start_index=idx_unlock)

        run_cli(["conflicts", "resolve", lock_conflict["id"], "--keep-server", "--json"], env=self.cli_env)
        run_cli(["sync", "now", "--json"], env=self.cli_env)
        return f"Online SSE + token-confirmed lock transitioned to {locked_frame['connection_state']} preserving conflict {lock_conflict['id']}; same-user re-sign-in unlocked cleanly"

    def _assert_wiped_erasure(self, label: str) -> None:
        # 1. CLI status reports signed_out, unmounted, no account, 0 offline marks, 0 conflicts.
        _, st_out, _ = run_cli(["status", "--json"], env=self.cli_env)
        st = json.loads(st_out)
        if (
            st.get("connection_state") != "signed_out"
            or st.get("mounted")
            or st.get("account") is not None
            or st.get("available_offline_count", 0) != 0
            or st.get("conflicts_count", 0) != 0
        ):
            raise HarnessError(f"[{label}] Unexpected status after wipe: {st}")

        # 2. CLI `conflicts list` returns exit 5 (not_signed_in) proving Keychain credentials are gone.
        rc_c, _, err_c = run_cli(["conflicts", "list", "--json"], env=self.cli_env, check=False)
        if rc_c != 5:
            raise HarnessError(f"[{label}] Expected exit 5 (not_signed_in) from conflicts list after wipe, got rc={rc_c}, err={err_c}")

        # 3. Inspect App Group container directly on disk to confirm conflict envelopes, staged conflict
        #    files, and Available Offline marks were physically erased (#17).
        conflicts_root = self.app_group_dir / "outpost-files-provider-conflicts"
        if conflicts_root.exists():
            leftover_envelopes = list((conflicts_root / "conflicts").glob("*.json")) if (conflicts_root / "conflicts").exists() else []
            leftover_files = [p for p in (conflicts_root / "files").rglob("*") if p.is_file()] if (conflicts_root / "files").exists() else []
            if leftover_envelopes or leftover_files:
                raise HarnessError(
                    f"[{label}] Conflict files survived wipe on disk: envelopes={leftover_envelopes}, files={leftover_files}"
                )
        marks_file = self.app_group_dir / "outpost-drive" / "available-offline-marks.json"
        if marks_file.exists():
            marks_doc = json.loads(marks_file.read_text(encoding="utf-8"))
            if marks_doc.get("marks"):
                raise HarnessError(f"[{label}] Available Offline marks survived wipe on disk: {marks_doc}")

    # ---- Step 11 ----
    def _step_online_wipe_app_open(self) -> str:
        assert self.backend is not None and self.status_watch is not None
        wipe_conflict = self._seed_live_conflict("budget-wipe-online.md")
        idx = self.status_watch.frame_count()
        # Single-device revoke while Outpost Drive.app is OPEN and SSE-connected -> terminal wipe!
        self.backend.revoke_device(self._current_family_id)
        self.status_watch.wait_for(
            lambda f: f.get("connection_state") == "signed_out" and not f.get("mounted"),
            start_index=idx,
            timeout=25.0,
        )
        self._assert_wiped_erasure("online-wipe-app-open")

        # Re-sign in fresh for offline revocation tests (waiting on a NEW frame #2).
        idx_login = self.status_watch.frame_count()
        login_json = cli_login_no_browser(self.backend, self.cli_env, device_name="MacBook-DailyDriver-OfflineRev")
        self._current_family_id = login_json["family_id"]
        self.launch_companion_app()
        self.ensure_mounted_and_sse_connected(start_index=idx_login)
        return f"Online SSE wipe with menu-bar app OPEN erased conflict {wipe_conflict['id']}, credentials, marks, and domain"

    def _trigger_sync_and_wait_status(
        self,
        predicate: Callable[[dict[str, Any]], bool],
        start_index: int,
        timeout: float = 25.0,
        also_list_mountpoint: bool = False,
    ) -> dict[str, Any]:
        """Triggers `.appex` via `outpost-drive sync now --json` without blocking indefinitely
        if Apple's `waitForStabilization()` stalls after domain removal during lock/wipe."""
        assert self.status_watch is not None
        proc = subprocess.Popen(
            ["outpost-drive", "sync", "now", "--json"],
            env=self.cli_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            if also_list_mountpoint and self.mountpoint is not None:
                try:
                    _ = list(self.mountpoint.iterdir())
                except OSError:
                    pass
            return self.status_watch.wait_for(predicate, start_index=start_index, timeout=timeout)
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()

    # ---- Step 12 ----
    def _step_offline_lock_and_wipe(self) -> str:
        assert self.backend is not None and self.status_watch is not None
        # 12a. Offline LOCK -> reconnect -> conflict survives -> same-user unlock (#6)!
        off_lock_conflict = self._seed_live_conflict("budget-lock-offline.md")
        idx_off1 = self.status_watch.frame_count()
        self.backend.proxy.set_online(False)
        self.status_watch.wait_for(lambda f: not f.get("sse_connected"), start_index=idx_off1, timeout=15.0)
        self.backend.sign_out_other_devices()

        # Reconnect proxy -> app/extension hits 401 -> token refresh confirms `revocation_action=lock`!
        idx_lock = self.status_watch.frame_count()
        self.backend.proxy.set_online(True)
        self._trigger_sync_and_wait_status(
            lambda f: f.get("connection_state") == "locked",
            start_index=idx_lock,
            timeout=25.0,
        )
        _, lock_c_out, _ = run_cli(["conflicts", "list", "--json"], env=self.cli_env)
        if not any(c["id"] == off_lock_conflict["id"] for c in json.loads(lock_c_out).get("conflicts", [])):
            raise HarnessError(f"Conflict did not survive offline lock! {lock_c_out}")

        idx_unlock = self.status_watch.frame_count()
        login_json = cli_login_no_browser(self.backend, self.cli_env, device_name="MacBook-DailyDriver-OfflineWipe")
        self._current_family_id = login_json["family_id"]
        self.launch_companion_app()
        self.ensure_mounted_and_sse_connected(start_index=idx_unlock)

        # 12b. Offline LOCK upgraded to WIPE (`POST /api/v1/me/devices/{id}/wipe`) -> reconnect -> full erasure (#6)!
        idx_off2 = self.status_watch.frame_count()
        self.backend.proxy.set_online(False)
        self.status_watch.wait_for(lambda f: not f.get("sse_connected"), start_index=idx_off2, timeout=15.0)
        self.backend.sign_out_other_devices()
        self.backend.wipe_locked_device(self._current_family_id)

        idx_wipe = self.status_watch.frame_count()
        self.backend.proxy.set_online(True)
        self._trigger_sync_and_wait_status(
            lambda f: f.get("connection_state") == "signed_out" and not f.get("mounted"),
            start_index=idx_wipe,
            timeout=25.0,
        )
        self._assert_wiped_erasure("offline-lock-to-wipe")

        # Re-sign in for final Step 13 (closed-app .appex-only wipe).
        idx_final = self.status_watch.frame_count()
        login_final = cli_login_no_browser(self.backend, self.cli_env, device_name="MacBook-DailyDriver-ClosedWipe")
        self._current_family_id = login_final["family_id"]
        self.launch_companion_app()
        self.ensure_mounted_and_sse_connected(start_index=idx_final)
        return f"Offline lock preserved conflict {off_lock_conflict['id']} across reconnect+unlock; offline lock->wipe erased all conflicts & credentials on reconnect"

    # ---- Step 13 ----
    def _step_closed_app_wipe(self) -> str:
        assert self.backend is not None and self.status_watch is not None and self.mountpoint is not None
        # Seed a conflict & Available Offline mark before quitting Outpost Drive.app so we prove
        # `.appex`-only wipe erases durable state completely (#17)!
        closed_conflict = self._seed_live_conflict("budget-closed-wipe.md")
        run_cli(["offline", "readme.txt", "--json"], env=self.cli_env, cwd=self.mountpoint)

        # Quit Outpost Drive.app completely so ONLY OutpostDriveFileProvider.appex is alive!
        kill_outpost_drive_app()
        if subprocess.run(["pgrep", "-x", "Outpost Drive"], capture_output=True, text=True).stdout.strip():
            raise HarnessError("Outpost Drive.app did not quit before closed-app wipe test")

        # Single-device revoke on live server -> triggers terminal `wipe`!
        idx = self.status_watch.frame_count()
        self.backend.revoke_device(self._current_family_id)

        # Trigger `.appex` directly (without opening Outpost Drive.app!) via File Provider sync & directory access.
        wiped_frame = self._trigger_sync_and_wait_status(
            lambda f: f.get("connection_state") == "signed_out" and not f.get("mounted"),
            start_index=idx,
            timeout=25.0,
            also_list_mountpoint=True,
        )
        # Confirm Outpost Drive.app remained CLOSED throughout the `.appex`-only wipe!
        if subprocess.run(["pgrep", "-x", "Outpost Drive"], capture_output=True, text=True).stdout.strip():
            raise HarnessError("Outpost Drive.app unexpectedly launched during closed-app wipe")

        # Confirm full erasure: Keychain credentials cleared, on-disk conflict envelopes/files
        # and Available Offline marks erased (#17)!
        self._assert_wiped_erasure("closed-app-wipe")

        return (
            f"Closed-app .appex-only wipe succeeded while Outpost Drive.app stayed closed "
            f"(state={wiped_frame['connection_state']}, mounted={wiped_frame['mounted']}, "
            f"cleared conflict {closed_conflict['id']}, credentials, and offline marks)"
        )

    def cleanup(self) -> None:
        if self.status_watch is not None:
            self.status_watch.stop()
        # Always restore user's original clipboard contents (#39).
        if self._saved_clipboard is not None:
            subprocess.run(["pbcopy"], input=self._saved_clipboard, check=False)
        if self.keep_domain:
            print("\n==> --keep-domain set: leaving test server, signed Outpost Drive.app, and Finder mount running for interactive inspection.")
            if self.backend is not None:
                print(f"    Instance URL : {self.backend.proxy_url}")
                print(f"    CA Cert PEM  : {self.backend.ca_pem}")
                print(f"    CLI Symlink  : {self.path_bin_dir / 'outpost-drive'}")
                print(f"    Mountpoint   : {self.mountpoint}")
            return

        print("\n==> Cleaning up test domain, Keychain credentials, signed test app, App Group, and live server...")
        if self._did_install:
            kill_outpost_drive_app()
            try:
                run_cli(["logout", "--discard", "--json"], env=self.cli_env, check=False)
            except Exception:
                pass
        if self.backend is not None:
            self.backend.stop()
        if self._did_install:
            if self.installed_app.exists():
                subprocess.run([LSREGISTER, "-u", str(self.installed_app)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                shutil.rmtree(self.installed_app, ignore_errors=True)
            if self.app_group_dir.exists():
                shutil.rmtree(self.app_group_dir, ignore_errors=True)
        shutil.rmtree(self.temp_root, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Outpost Drive macOS signed daily-driver verifier")
    parser.add_argument("--signed-app", required=True, help="Path to built signed Outpost Drive.app")
    parser.add_argument("--outpost-bin", required=True, help="Path to compiled outpost Go binary")
    parser.add_argument("--install-dir", default=str(Path.home() / "Applications"), help="Install destination")
    parser.add_argument("--keep-domain", action="store_true", help="Keep server & domain mounted until Ctrl+C for manual Finder/UI checks")
    parser.add_argument("--allow-overwrite-existing", action="store_true", help="Allow overwriting an existing Outpost Drive.app or App Group container")
    parser.add_argument("--report-json", default="", help="Optional path to write structured JSON results")
    args = parser.parse_args()

    verifier = DailyDriverVerifier(
        signed_app_src=Path(args.signed_app),
        outpost_bin=args.outpost_bin,
        install_dir=Path(args.install_dir),
        keep_domain=args.keep_domain,
        allow_overwrite_existing=args.allow_overwrite_existing,
    )
    exit_code = 0
    try:
        verifier.run_all()
        if args.keep_domain:
            # Re-sign in and mount cleanly for human interactive Finder & Menu-Bar UI Light/Dark inspection!
            assert verifier.backend is not None and verifier.status_watch is not None
            idx_keep = verifier.status_watch.frame_count()
            cli_login_no_browser(verifier.backend, verifier.cli_env, device_name="MacBook-Interactive-QA")
            verifier.launch_companion_app()
            verifier.ensure_mounted_and_sse_connected(start_index=idx_keep)
            print("\nInteractive session ready:")
            print(f"  Instance URL : {verifier.backend.proxy_url}")
            print(f"  CA Cert PEM  : {verifier.backend.ca_pem}")
            print(f"  CLI Symlink  : {verifier.path_bin_dir / 'outpost-drive'}")
            print(f"  Mountpoint   : {verifier.mountpoint}")
            print("Press Ctrl+C when finished to stop the server and clean up all test state.")
            try:
                signal.pause()
            except KeyboardInterrupt:
                print("\nCtrl+C received — running full cleanup...")
            # Always clean up on exit from interactive wait (#18).
            verifier.keep_domain = False
    except KeyboardInterrupt:
        verifier.keep_domain = False
    except Exception as exc:
        print(f"\nDAILY-DRIVER HARNESS FAILED: {exc}", file=sys.stderr)
        verifier.keep_domain = False
        exit_code = 1
    finally:
        if args.report_json:
            report = {
                "timestamp_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "macos_version": subprocess.check_output(["sw_vers", "-productVersion"], text=True).strip(),
                "macos_build": subprocess.check_output(["sw_vers", "-buildVersion"], text=True).strip(),
                "passed": sum(1 for r in verifier.results if r.passed),
                "failed": sum(1 for r in verifier.results if not r.passed),
                "checks": [
                    {"name": r.name, "passed": r.passed, "summary": r.summary, "elapsed_sec": round(r.elapsed_sec, 2)}
                    for r in verifier.results
                ],
            }
            Path(args.report_json).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        verifier.cleanup()

    passed = sum(1 for r in verifier.results if r.passed)
    failed = sum(1 for r in verifier.results if not r.passed)
    print(f"\n================================================================")
    print(f"Daily-Driver Summary: {passed} passed, {failed} failed")
    print(f"================================================================")
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
