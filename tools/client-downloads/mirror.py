"""On-demand mirror of the public Polaris 2.0 Apple workflow artifacts."""
import fcntl
import hashlib
import http.client
import json
import os
import re
import shutil
import tempfile
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

REPO = "wy1009/polaris-local-first"
API = f"https://api.github.com/repos/{REPO}/actions"
PACKAGES = {
    "Polaris-Mac-Apple-Silicon": {"Polaris-Mac-arm64.zip": "Polaris-Mac-arm64.zip"},
    "Polaris-Mac-Intel": {"Polaris-Mac.zip": "Polaris-Mac-Intel.zip"},
    "Polaris-iOS": {"Polaris-unsigned.ipa": "Polaris-unsigned.ipa", "Polaris-Simulator.zip": "Polaris-Simulator.zip"},
}
FILES = tuple(name for members in PACKAGES.values() for name in members.values())
DEFAULT_FILES = ("Polaris-Mac-Intel.zip", "Polaris-unsigned.ipa")
RELEASE = re.compile(r"[0-9]+-[0-9a-f]{12}(?:-[0-9a-f]{16})?")
LIMIT = 450_000_000


class MirrorError(Exception):
    """A diagnostic suitable for the download page."""


class SelectionChanged(Exception):
    """Another client saved a different platform selection."""


class SyncInProgress(Exception):
    """Another process owns the publisher lock."""


def selected_files(values):
    if (not isinstance(values, list) or not values or len(values) > len(FILES)
            or any(value not in FILES for value in values) or len(set(values)) != len(values)):
        raise ValueError("请选择至少一个有效平台。")
    return tuple(name for name in FILES if name in values)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(url, accept):
    return build_opener(NoRedirect()).open(Request(url, headers={
        "User-Agent": "Polaris-client-downloads", "Accept": accept,
    }), timeout=45)


def metadata(url):
    with request(url, "application/vnd.github+json") as response:
        return json.load(response)


def latest_build(selected):
    runs = metadata(f"{API}/workflows/server-clients.yml/runs?branch=2.0&status=success&per_page=1")["workflow_runs"]
    if not runs:
        raise MirrorError("还没有可用的成功构建。")
    run = runs[0]
    sha = run["head_sha"]
    if (run["head_branch"] != "2.0" or run["conclusion"] != "success"
            or run["head_repository"]["full_name"] != REPO
            or run["path"] != ".github/workflows/server-clients.yml"
            or not re.fullmatch("[0-9a-f]{40}", sha)):
        raise MirrorError("GitHub 返回的构建信息与发布分支不匹配。")
    run_id = int(run["id"])
    rows = metadata(f"{API}/runs/{run_id}/artifacts?per_page=100")["artifacts"]
    all_packages = {}
    packages = {}
    for name, members in PACKAGES.items():
        required = any(f in selected for f in members.values())
        matches = [x for x in rows if x["name"] == name and not x["expired"]]
        if len(matches) != 1:
            if required:
                raise MirrorError(f"构建产物缺失、重复或已过期：{name}。")
            continue
        row = matches[0]
        digest = row.get("digest") or ""
        size = row["size_in_bytes"]
        if not re.fullmatch("sha256:[0-9a-f]{64}", digest) or not isinstance(size, int) or not 0 < size < LIMIT:
            if required:
                raise MirrorError(f"GitHub 缺少有效的文件校验信息：{name}。")
            continue
        info = {"id": int(row["id"]), "size": size, "sha256": digest[7:]}
        all_packages[name] = info
        if required:
            packages[name] = info

    def release_key(identity):
        digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()[:16]
        return f"{run_id}-{sha[:12]}-{digest}"

    # Older four-file releases identify all three verified artifacts in their directory name.
    full_release = release_key(all_packages) if len(all_packages) == len(PACKAGES) else None
    release = full_release if selected == FILES else release_key({"packages": packages, "files": selected})
    return {"run": run_id, "sha": sha, "built": run["updated_at"], "packages": packages,
            "release": release, "full_release": full_release}


def signed_url(artifact_id):
    # Only the public artifact ID goes to nightly.link. The release digest and size
    # come independently from GitHub; all package bytes come from GitHub's storage.
    url = f"https://nightly.link/{REPO}/actions/artifacts/{artifact_id}.zip"
    try:
        with request(url, "*/*"):
            pass
    except HTTPError as exc:
        with closing(exc):
            location = exc.headers.get("Location", "")
            if exc.code not in (301, 302, 303, 307, 308):
                raise MirrorError(f"下载链接暂不可用（HTTP {exc.code}）。") from None
        parsed = urlsplit(location)
        if (parsed.scheme == "https" and not parsed.username and not parsed.password and
                parsed.port in (None, 443) and (parsed.hostname or "").endswith(
                    (".blob.core.windows.net", ".actions.githubusercontent.com"))):
            return location
    raise MirrorError("未取得 GitHub 存储的下载地址。")


def fetch_package(name, info, work, progress, selected):
    archive = work / (name + ".tmp")
    for attempt in range(3):
        count = 0
        progress(name, 0)
        digest = hashlib.sha256()
        try:
            with request(signed_url(info["id"]), "application/octet-stream") as response, archive.open("wb") as out:
                while True:
                    chunk = response.read(256 * 1024)
                    if not chunk:
                        break
                    count += len(chunk)
                    if count > info["size"]:
                        raise MirrorError(f"下载大小超出 GitHub 记录：{name}。")
                    digest.update(chunk)
                    out.write(chunk)
                    progress(name, count)
            if count != info["size"] or digest.hexdigest() != info["sha256"]:
                raise MirrorError(f"下载校验未通过：{name}。")
            break
        except (OSError, EOFError, http.client.HTTPException, MirrorError) as exc:
            if attempt == 2:
                if isinstance(exc, MirrorError):
                    raise
                raise MirrorError(f"下载 {name} 失败，请稍后重试。") from None
            time.sleep(1 + attempt)
    with zipfile.ZipFile(archive) as bundle:
        for entry, output in PACKAGES[name].items():
            if output not in selected:
                continue
            records = [r for r in bundle.infolist() if r.filename == entry]
            if len(records) != 1 or not 0 < records[0].file_size < LIMIT:
                raise MirrorError(f"压缩包缺少有效的 {entry}。")
            target = work / output
            with bundle.open(records[0]) as src, target.open("xb") as dest:
                shutil.copyfileobj(src, dest, 512 * 1024)
    archive.unlink()


class Mirror:
    def __init__(self, root):
        self.root = Path(root)
        self.versions = self.root / "versions"
        self.latest = self.root / "latest"
        self.lock = threading.Lock()
        self.busy = False
        self.state = {"phase": "idle", "message": ""}
        self.progress = {}
        self.settings_file = self.root / "selection.json"
        try:
            self.selected = selected_files(json.loads(self.settings_file.read_text()))
        except FileNotFoundError:
            self.selected = DEFAULT_FILES

    def configure(self, selected, expected):
        with self.lock:
            if self.selected != expected:
                raise SelectionChanged()
            with tempfile.NamedTemporaryFile(dir=self.root, delete=False, mode="w") as tmp:
                try:
                    json.dump(selected, tmp)
                    tmp.flush()
                    os.fsync(tmp.fileno())
                    os.replace(tmp.name, self.settings_file)
                finally:
                    Path(tmp.name).unlink(missing_ok=True)
            self.selected = selected

    def current(self):
        # Use one generation for the entire response, including during a switch.
        for _ in range(2):
            try:
                directory = self.latest.resolve(strict=True)
                if directory.parent != self.versions or not RELEASE.fullmatch(directory.name):
                    raise MirrorError("当前下载目录无效。")
                manifest = directory / "build.json"
                details = json.loads(manifest.read_text()) if manifest.is_file() else {
                    "run": int(directory.name.split("-")[0]),
                    "sha": (directory / "revision.txt").read_text().strip(), "built": None}
                published = selected_files(details["selected"]) if "selected" in details else FILES
                sizes = {f: (directory / f).stat().st_size for f in published}
                return {**details, "files": sizes, "release": directory.name}
            except FileNotFoundError:
                continue
        return None

    def _other_writer(self):
        try:
            with (self.root / "mirror.lock").open("rb") as lock:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        except FileNotFoundError:
            pass
        return False

    def status(self):
        with self.lock:
            external = not self.busy and self._other_writer()
            current = self.current()
            if external:
                self.state = {"phase": "external", "message": "后台正在同步安装包，完成后会自动刷新。"}
                parts = []
                for archive in self.versions.glob(".download-*/*.tmp"):
                    if archive.stem not in PACKAGES:
                        continue
                    try:
                        parts.append(f"{archive.stem} 已接收 {archive.stat().st_size / 1_000_000:.1f} MB")
                    except FileNotFoundError:
                        continue  # The writer can finish an archive while the page is polling.
                return {**self.state, "message": " · ".join(parts) or self.state["message"],
                        "busy": True, "selected": self.selected, "current": current}
            if self.state["phase"] == "external":
                self.state = {"phase": "idle", "message": ""}
            return {**self.state, "busy": self.busy, "downloaded": sum(self.progress.values()),
                    "selected": self.selected, "current": current}

    def start(self, expected=None):
        with self.lock:
            selected = self.selected
            if expected is not None and expected != selected:
                raise SelectionChanged()
            if self.busy or self._other_writer():
                return
            self.busy = True
            self.state = {"phase": "checking", "message": "正在检查 2.0 的最新成功构建…"}
            self.progress = {}
        threading.Thread(target=self._run, args=(selected,), daemon=True).start()

    def _set(self, phase, message, **extra):
        with self.lock:
            self.state = {"phase": phase, "message": message, **extra}

    def _progress(self, name, count):
        with self.lock:
            self.progress[name] = count

    def _cleanup(self, keep):
        for path in self.versions.iterdir():
            if path.name == keep or path.is_symlink() or not path.is_dir():
                continue
            if RELEASE.fullmatch(path.name) or re.fullmatch(r"\.download-[a-zA-Z0-9_-]+", path.name):
                shutil.rmtree(path)

    def synchronize(self, selected):
        # Also protects the current generation while recovering from interrupted jobs.
        with (self.root / "mirror.lock").open("a") as lock:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if self._other_writer():
                        raise SyncInProgress() from None
                    time.sleep(0.01)  # A simultaneous status read briefly held a shared lock.
            before = self.current()
            if before:
                self._cleanup(before["release"])
            build = latest_build(selected)
            if before and before["release"] == build["release"]:
                return "当前已是最新版本。"
            if before and before["run"] > build["run"]:
                raise MirrorError("GitHub 返回了较早的构建，已保留当前版本。")
            work = Path(tempfile.mkdtemp(prefix=".download-", dir=self.versions))
            try:
                packages = build["packages"]
                sources = {}
                pending = {}
                for name, info in packages.items():
                    outputs = [f for f in PACKAGES[name].values() if f in selected]
                    for f in outputs:
                        sources[f] = info["sha256"]
                    if before and (before["release"] == build["full_release"] or all(
                        before.get("sources", {}).get(f) == info["sha256"] for f in outputs
                    )):
                        for f in outputs:
                            os.link(self.latest / f, work / f)
                    else:
                        pending[name] = info
                if pending:
                    total = sum(p["size"] for p in pending.values())
                    self._set("downloading", "正在下载并校验安装包…", total=total)
                    with ThreadPoolExecutor(max_workers=len(pending)) as pool:
                        jobs = [pool.submit(fetch_package, k, v, work, self._progress, selected)
                                for k, v in pending.items()]
                        for job in jobs:
                            job.result()
                manifest = {k: build[k] for k in ("run", "sha", "built")}
                manifest.update(selected=selected, sources=sources)
                (work / "build.json").write_text(json.dumps(manifest))
                (work / "revision.txt").write_text(build["sha"] + "\n")
                for name in selected:
                    (work / name).chmod(0o640)
                work.chmod(0o2750)
                destination = self.versions / build["release"]
                if destination.exists() and not before:
                    shutil.rmtree(destination)
                work.rename(destination)
                next_link = self.root / ".next-download"
                next_link.unlink(missing_ok=True)
                next_link.symlink_to(Path("versions") / destination.name)
                os.replace(next_link, self.latest)
                self._cleanup(destination.name)
                return "已更新到最新版本。"
            finally:
                if work.exists():
                    shutil.rmtree(work)

    def _run(self, selected):
        try:
            message = self.synchronize(selected)
            self._set("ready", message)
        except SyncInProgress:
            self._set("external", "后台正在同步安装包，完成后会自动刷新。")
        except MirrorError as exc:
            self._set("error", str(exc))
        except HTTPError as exc:
            self._set("error", f"GitHub 查询失败（HTTP {exc.code}），请稍后再试。")
        except Exception as exc:
            print("Download sync error:", type(exc).__name__, flush=True)
            self._set("error", "同步未完成，请稍后重试。")
        finally:
            with self.lock:
                self.busy = False
