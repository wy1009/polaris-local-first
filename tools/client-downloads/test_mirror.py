import hashlib
import io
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
        self.build={"run":2,"sha":"b"*40,"built":"2026-12-05T10:00:00Z",
                    "release":"2-"+"b"*12+"-"+"c"*16,"packages":packages}

    def sync(self):
        def open_fixture(url, _):
            self.assertEqual(self.worker.latest.resolve(), self.old)
            return io.BytesIO(self.zips[url])
        with patch.object(mirror,'latest_build',return_value=self.build), patch.object(mirror,'signed_url',side_effect=str), patch.object(mirror,'request',side_effect=open_fixture), patch.object(mirror.time,'sleep'):
            return self.worker.synchronize()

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
        self.build["packages"]["Polaris-iOS"]["sha256"]="0"*64
        with self.assertRaises(mirror.MirrorError):
            self.sync()
        self.assertEqual(self.worker.current()["run"],1)
        self.assertEqual(list(self.worker.versions.iterdir()),[self.old])
        for f in mirror.FILES:
            self.assertEqual((self.worker.latest/f).read_bytes(),b"old release")
