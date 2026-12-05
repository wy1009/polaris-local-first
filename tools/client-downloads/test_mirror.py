import fcntl
import hashlib
import io
import json
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import mirror


class Publication(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "versions").mkdir()
        self.worker = mirror.Mirror(self.root)
        self.old = self.root / "versions" / ("1-" + "a"*12)
        self.old.mkdir()
        for f in mirror.FILES:
            (self.old / f).write_bytes(b"old release")
        (self.old / "revision.txt").write_text("a"*40)
        self.worker.latest.symlink_to(self.old)
        self.zips = {}
        packages = {}
        for i,(name, members) in enumerate(mirror.PACKAGES.items(),1):
            out=io.BytesIO()
            with zipfile.ZipFile(out,"w") as z:
                for src in members:
                    z.writestr(src,b"new "+src.encode())
            data=out.getvalue()
            self.zips[str(i)]=data
            packages[name]={"id":i,"size":len(data),"sha256":hashlib.sha256(data).hexdigest()}
        self.artifacts = [{"name": name, "id": info["id"], "size_in_bytes": info["size"],
                           "digest": "sha256:" + info["sha256"], "expired": False}
                          for name, info in packages.items()]
        self.fetched = []

    def sync(self, selected=mirror.FILES):
        before = self.worker.latest.resolve()
        run = {"id": 2, "head_sha": "b"*40, "updated_at": "2026-12-05T10:00:00Z",
               "head_branch": "2.0", "conclusion": "success", "head_repository": {"full_name": mirror.REPO},
               "path": ".github/workflows/server-clients.yml"}

        def open_fixture(url, _):
            self.assertEqual(self.worker.latest.resolve(), before)
            self.fetched.append(url)
            return io.BytesIO(self.zips[url])

        with patch.object(mirror, 'metadata', side_effect=[{"workflow_runs": [run]}, {"artifacts": self.artifacts}]), \
             patch.object(mirror, 'signed_url', side_effect=str), \
             patch.object(mirror, 'request', side_effect=open_fixture), patch.object(mirror.time, 'sleep'):
            return self.worker.synchronize(selected)

    def test_switches_once_and_removes_only_managed_versions(self):
        unrelated=self.worker.versions/"unrelated"
        unrelated.mkdir()
        self.assertEqual(self.sync(),"已更新到最新版本。")
        self.assertEqual(self.worker.current()["run"],2)
        self.assertFalse(self.old.exists())
        self.assertTrue(unrelated.is_dir())
        for name in mirror.FILES:
            self.assertTrue((self.worker.latest/name).read_bytes().startswith(b"new "))
        self.assertEqual(self.sync(),"当前已是最新版本。")

    def test_bad_digest_keeps_all_four_old_files_and_cleans_staging(self):
        self.artifacts[2]["digest"] = "sha256:" + "0"*64
        with self.assertRaises(mirror.MirrorError):
            self.sync()
        self.assertEqual(self.worker.current()["run"],1)
        self.assertEqual(list(self.worker.versions.iterdir()),[self.old])
        for f in mirror.FILES:
            self.assertEqual((self.worker.latest/f).read_bytes(),b"old release")


    def test_default_selection_only_fetches_intel_and_ios(self):
        self.artifacts[0]["expired"] = True
        self.assertEqual(self.worker.selected, mirror.DEFAULT_FILES)
        self.sync(self.worker.selected)
        self.assertCountEqual(self.fetched, ["2", "3"])
        self.assertEqual(set(self.worker.current()["files"]), set(mirror.DEFAULT_FILES))
        self.assertFalse((self.worker.latest / "Polaris-Simulator.zip").exists())

    def test_page_follows_an_external_publisher_until_its_release_is_available(self):
        staging = self.worker.versions / ".download-test"
        staging.mkdir()
        archive = staging / "Polaris-Mac-Intel.tmp"
        with (self.root / "mirror.lock").open("a") as writer:
            fcntl.flock(writer, fcntl.LOCK_EX)
            with patch.object(mirror.threading, "Thread") as thread:
                self.worker.start()
                thread.assert_not_called()
            self.worker._run(mirror.DEFAULT_FILES)  # Another writer won after start checked.
            for size in (400_000, 800_000):
                archive.write_bytes(b"x" * size)
                state = self.worker.status()
                self.assertTrue(state["busy"])
                self.assertEqual(state["phase"], "external")
                self.assertIn(f"{size / 1_000_000:.1f} MB", state["message"])
                self.assertEqual(state["current"]["run"], 1)
            archive.unlink()
            self.assertTrue(self.worker.status()["busy"])
            published = self.worker.versions / ("2-" + "b"*12)
            shutil.copytree(self.old, published)
            (published / "revision.txt").write_text("b"*40)
            replacement = self.root / "next"
            replacement.symlink_to(published)
            replacement.replace(self.worker.latest)
        final = self.worker.status()
        self.assertFalse(final["busy"])
        self.assertEqual(final["phase"], "idle")
        self.assertEqual(final["current"]["run"], 2)

    def test_external_writer_exits_without_publishing(self):
        with (self.root / "mirror.lock").open("a") as writer:
            fcntl.flock(writer, fcntl.LOCK_EX)
            self.assertTrue(self.worker.status()["busy"])
        self.assertFalse(self.worker.status()["busy"])
        self.assertEqual(self.worker.status()["current"]["run"], 1)
        self.assertEqual(self.sync(mirror.DEFAULT_FILES), "已更新到最新版本。")
        self.assertFalse((self.worker.latest / "Polaris-Mac-arm64.zip").exists())

    def test_changing_selection_on_same_build_reuses_verified_packages(self):
        self.sync()
        manifest_path = self.worker.latest / "build.json"
        manifest = json.loads(manifest_path.read_text())
        # Four-file releases published before configurable platforms omit these fields.
        del manifest["sources"], manifest["selected"]
        manifest_path.write_text(json.dumps(manifest))
        self.fetched.clear()
        self.sync(mirror.DEFAULT_FILES)
        self.assertFalse(self.fetched)
        self.assertCountEqual(self.worker.current()["files"], mirror.DEFAULT_FILES)
        self.sync(mirror.FILES)
        self.assertCountEqual(self.fetched, ["1", "3"])
        self.assertCountEqual(self.worker.current()["files"], mirror.FILES)
        self.assertEqual(len(list(self.worker.versions.iterdir())), 1)

    def test_selection_persists_and_cannot_overwrite_a_newer_choice(self):
        wanted = mirror.selected_files(["Polaris-unsigned.ipa"])
        self.worker.configure(wanted, mirror.DEFAULT_FILES)
        self.assertEqual(mirror.Mirror(self.root).selected, wanted)
        with self.assertRaises(mirror.SelectionChanged):
            self.worker.configure(mirror.FILES, mirror.DEFAULT_FILES)
        with self.assertRaises(mirror.SelectionChanged):
            self.worker.start(mirror.DEFAULT_FILES)
        self.assertFalse(self.worker.busy)
        self.assertEqual(self.worker.current()["run"], 1)
        for junk in ([], ["../test"], [None], [["test"]], ["Polaris-Mac-Intel.zip"] * 2):
            with self.assertRaises(ValueError):
                mirror.selected_files(junk)

    def test_running_job_keeps_its_original_selection(self):
        from threading import Event
        started, release = Event(), Event()
        requested = []
        def synchronize(selected):
            requested.append(selected)
            started.set()
            release.wait(3)
            return "完成"
        with patch.object(self.worker, 'synchronize', side_effect=synchronize):
            self.worker.start()
            self.assertTrue(started.wait(3))
            self.worker.configure(mirror.FILES, mirror.DEFAULT_FILES)
            self.worker.start()
            self.assertEqual(requested, [mirror.DEFAULT_FILES])
            release.set()
