import json
import os
import socket
import socketserver
from http.server import BaseHTTPRequestHandler
from pathlib import Path

from mirror import Mirror

HERE = Path(__file__).resolve().parent
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/polaris-client-builds"))
mirror = Mirror(STATE)
ORIGIN = os.environ["POLARIS_DOWNLOAD_ORIGIN"].rstrip("/")


class Page(BaseHTTPRequestHandler):
    def send(self, status, data, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(data)

    def json_response(self, status, data):
        self.send(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_GET(self):
        if self.path == "/":
            self.send(200, (HERE / "index.html").read_bytes(), "text/html; charset=utf-8")
        elif self.path == "/app.js":
            self.send(200, (HERE / "app.js").read_bytes(), "text/javascript; charset=utf-8")
        elif self.path == "/status":
            self.json_response(200, mirror.status())
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path != "/sync":
            self.send_error(404)
        elif self.headers.get("Origin") != ORIGIN or self.headers.get("X-Polaris-Sync") != "1":
            self.send_error(403)
        else:
            mirror.start()
            self.json_response(202, mirror.status())

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


if __name__ == "__main__":
    # Socket ownership limits access to the authenticating reverse proxy.
    if os.environ.get("LISTEN_PID") != str(os.getpid()) or os.environ.get("LISTEN_FDS") != "1":
        raise SystemExit("Start with the client-downloads systemd socket.")
    with Server("", Page, bind_and_activate=False) as server:
        server.socket.close()
        server.socket = socket.socket(fileno=3)
        server.serve_forever()
