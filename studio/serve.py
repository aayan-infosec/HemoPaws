#!/usr/bin/env python3
"""Serve HemoPaws Studio, the bundled Bleed editor, on loopback only.

Usage:
    python3 studio/serve.py --open photo
    python3 studio/serve.py --open shaders
    python3 studio/serve.py --open sample
    python3 studio/serve.py --open blank
    python3 studio/serve.py --no-open --port 8766

The server binds 127.0.0.1 only, serves static files from studio/bleed, and
adds /healthz so a second launch can reuse an existing instance.
"""

from __future__ import annotations

import argparse
import http.server
import json
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
DIST = HERE / "bleed"
DEFAULT_PORT = 8766
PORT_TRIES = 20

try:
    SAMPLE_SNAP = (HERE / "samples" / "moonlit-shaders.snap").read_text().strip()
except OSError:
    SAMPLE_SNAP = ""

ROUTES = {
    "photo": "/app?sample=photo&mode=photo",
    "shaders": "/app?sample=showcase:2&mode=design",
    "blank": "/app?sample=empty&mode=design",
    "sample": ("/app#" + SAMPLE_SNAP) if SAMPLE_SNAP else "/app?sample=showcase:2&mode=design",
}


class StudioHandler(http.server.SimpleHTTPRequestHandler):
    """Static handler with /app, /healthz, and no directory listings."""

    server_version = "HemoPawsStudio/1.0"
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".webmanifest": "application/manifest+json",
        ".webp": "image/webp",
        ".svg": "image/svg+xml",
        ".bin": "application/octet-stream",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIST), **kwargs)

    def log_message(self, fmt, *args):
        return

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def _rewrite_app(self):
        parts = urlsplit(self.path)
        if parts.path in ("/app", "/app/"):
            self.path = "/app.html" + (("?" + parts.query) if parts.query else "")

    def _health(self, send_body):
        body = json.dumps({"ok": True, "app": "hemopaws-studio"}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if send_body:
            self.wfile.write(body)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/healthz":
            self._health(True)
            return
        if path == "/":
            self.send_response(302)
            self.send_header("Location", "/app")
            self.end_headers()
            return
        self._rewrite_app()
        super().do_GET()

    def do_HEAD(self):
        if urlsplit(self.path).path == "/healthz":
            self._health(False)
            return
        self._rewrite_app()
        super().do_HEAD()

    def list_directory(self, path):
        self.send_error(403, "Directory listing is disabled")
        return None


class StudioServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def healthy(port: int) -> bool:
    try:
        with urllib.request.urlopen(
            f"http://127.0.0.1:{port}/healthz", timeout=0.6
        ) as response:
            data = json.loads(response.read().decode("utf-8"))
            return data.get("app") == "hemopaws-studio"
    except (OSError, ValueError, urllib.error.URLError):
        return False


def bind_server(start_port: int) -> tuple[StudioServer, int, bool]:
    for port in range(start_port, start_port + PORT_TRIES):
        if healthy(port):
            return None, port, True
        try:
            server = StudioServer(("127.0.0.1", port), StudioHandler)
            return server, port, False
        except OSError:
            continue
    raise OSError(
        f"could not bind a local port in {start_port}..{start_port + PORT_TRIES - 1}"
    )


def open_browser(url: str, delay: float = 0.2) -> None:
    def _open():
        time.sleep(delay)
        try:
            opened = webbrowser.open(url, new=2)
        except Exception:
            opened = False
        if not opened:
            print(f"Open {url} in your browser.", flush=True)

    threading.Thread(target=_open, daemon=True).start()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="HemoPaws Studio local server")
    parser.add_argument(
        "--open",
        dest="view",
        choices=sorted(ROUTES),
        default="blank",
        help="workspace to open: photo, shaders, sample, or blank",
    )
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="first port to try")
    parser.add_argument(
        "--no-open", action="store_true", help="start the server without opening a browser"
    )
    args = parser.parse_args(argv)

    index = DIST / "app.html"
    wasm = DIST / "editor.wasm"
    if not index.is_file() or not wasm.is_file() or wasm.stat().st_size < 1_000_000:
        print(
            "HemoPaws Studio is missing its bundled Bleed editor files. "
            "Expected studio/bleed/app.html and studio/bleed/editor.wasm.",
            file=sys.stderr,
        )
        return 2

    try:
        server, port, reused = bind_server(args.port)
    except OSError as exc:
        print(f"HemoPaws Studio could not start: {exc}", file=sys.stderr)
        return 1

    url = f"http://127.0.0.1:{port}{ROUTES[args.view]}"
    print(
        f"HemoPaws Studio {'already running' if reused else 'running'} at "
        f"http://127.0.0.1:{port}/ ({args.view})",
        flush=True,
    )
    if not args.no_open:
        open_browser(url)
    if reused:
        return 0

    try:
        server.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
