import json
import os
import socket
import socketserver
from http.server import BaseHTTPRequestHandler
from pathlib import Path

from mirror import Mirror, SelectionChanged, selected_files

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
        if self.path == "/status":
            self.json_response(200, mirror.status())
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path not in ("/selection", "/sync"):
            self.send_error(404)
            return
        if self.headers.get("Origin") != ORIGIN or self.headers.get("X-Polaris-Sync") != "1":
            self.send_error(403)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > 2048 or self.headers.get("Transfer-Encoding"):
                self.send_error(413)
                return
            body = json.loads(self.rfile.read(length)) if length else {}
            if not isinstance(body, dict):
                raise ValueError()
            if self.path == "/selection":
                mirror.configure(selected_files(body.get("selected")), selected_files(body.get("expected")))
                self.json_response(200, mirror.status())
            else:
                expected = selected_files(body["expected"]) if "expected" in body else None
                mirror.start(expected)
                self.json_response(202, mirror.status())
        except ValueError:
            self.json_response(400, {"message": "请选择至少一个有效平台。"})
        except SelectionChanged:
            self.json_response(409, {"message": "其他设备已更新同步平台，请核对后重试。"})
        except OSError:
            self.json_response(503, {"message": "无法读写下载配置，请稍后重试。"})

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
