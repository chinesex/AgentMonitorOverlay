import importlib.util
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

spec = importlib.util.spec_from_file_location("ui_updates", Path(__file__).with_name("xplatform-ui-updates.py"))
updates = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updates)

VERSION = "1.2.1"
REVISION = "a" * 40


class UpdateArchiveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.dist = self.root / "dist"
        self.dist.mkdir()
        (self.dist / "index.html").write_text("<html>测试</html>")
        (self.dist / "assets").mkdir()
        (self.dist / "assets" / "app@1+.js").write_text("console.log('XPlatform');")

    def test_verified_export_and_monotonic_sequence(self):
        artifact = self.root / "artifact"
        updates.pack(self.dist, artifact, VERSION, REVISION, 42)
        name = updates.verify_artifact(artifact, VERSION, REVISION, 42)
        self.assertEqual(name, updates.renderer_name(updates.digest(artifact / name)))
        updates.check_previous(artifact / "manifest.json", VERSION, 43)
        with self.assertRaisesRegex(ValueError, "equal or newer"):
            updates.check_previous(artifact / "manifest.json", VERSION, 42)
        with self.assertRaisesRegex(ValueError, "workflow run"):
            updates.verify_artifact(artifact, VERSION, "b" * 40, 42)
        (artifact / name).write_bytes(b"wrong")
        with self.assertRaisesRegex(ValueError, "does not match"):
            updates.verify_artifact(artifact, VERSION, REVISION, 42)

    def test_forbids_unsafe_renderer_paths_and_source_maps(self):
        for name in (
            "../bad", "assets/CON.txt", "assets/Z/a", "assets/z/b", "assets/app.js.map",
            "assets/a/" + "a" * 129, "/" + "foo", "assets/" + "a/" * 12 + "extra",
        ):
            paths = ["index.html", "assets/main.js", name]
            if name == "assets/Z/a":
                paths.append("assets/z/b")
            elif name == "assets/z/b":
                paths.append("assets/Z/a")
            with self.subTest(name=name), self.assertRaises(ValueError):
                updates.assert_safe_names(paths)

    def test_checks_index_assets_and_compression_budget(self):
        (self.dist / "index.html").write_bytes(os.urandom(updates.MAX_INDEX + 1))
        with self.assertRaisesRegex(ValueError, "index.html size"):
            updates.pack(self.dist, self.root / "bad-index", VERSION, REVISION, 3)
        (self.dist / "index.html").write_bytes(b"<")
        (self.dist / "assets" / "app@1+.js").write_bytes(b"x" * (1024 * 1024))
        with self.assertRaisesRegex(ValueError, "compression ratio"):
            updates.pack(self.dist, self.root / "bad-ratio", VERSION, REVISION, 3)
        for file in (self.dist / "assets").iterdir():
            file.unlink()
        with self.assertRaisesRegex(ValueError, "assets directory"):
            updates.pack(self.dist, self.root / "no-assets", VERSION, REVISION, 3)

    def test_rejects_a_symlink_in_zip_and_source_tree(self):
        archive = self.root / "link.zip"
        with ZipFile(archive, "w", compression=ZIP_DEFLATED) as bundle:
            bundle.writestr("index.html", "<html></html>")
            link = ZipInfo("assets/app.js")
            link.create_system = 3
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            bundle.writestr(link, "../outside")
        with self.assertRaisesRegex(ValueError, "Unsupported ZIP entry"):
            updates.verify_archive(archive)
        (self.dist / "assets" / "link").symlink_to(archive)
        with self.assertRaisesRegex(ValueError, "Non-file renderer entry"):
            updates.renderer_files(self.dist)


class SourceCompatibilityTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        previous_cwd = Path.cwd()
        os.chdir(self.root)
        self.addCleanup(os.chdir, previous_cwd)
        self.git("init", "--quiet")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.write(updates.LOADER)
        self.write(updates.PUBLISHER)
        self.write("apps/web/index.html")
        self.commit()
        self.git("tag", f"v{VERSION}")

    def git(self, *args):
        return subprocess.check_output(["git", *args], text=True).strip()

    def write(self, name, content="fixture"):
        file = self.root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)

    def commit(self):
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "fixture")
        return self.git("rev-parse", "HEAD")

    def test_tagged_renderer_and_docs_are_compatible(self):
        self.write("apps/web/index.html", "new renderer")
        self.write("docs/operations/ui.md")
        updates.verify_release(VERSION, self.commit())

    def test_rejects_dependency_or_native_changes(self):
        for path in (
            "apps/web/package.json", "apps/web/deps/runtime.tgz", "apps/desktop/src/main.ts",
            "apps/server/src/boot.ts", "packages/contracts/src/index.ts",
        ):
            with self.subTest(path=path):
                self.git("reset", "--hard", f"v{VERSION}")
                self.write(path)
                with self.assertRaisesRegex(ValueError, "Native installation required"):
                    updates.verify_release(VERSION, self.commit())

    def test_requires_exact_installed_tag_with_loader(self):
        (self.root / updates.LOADER).unlink()
        revision = self.commit()
        self.git("tag", "v1.2.0")
        with self.assertRaises(subprocess.CalledProcessError):
            updates.verify_release("1.2.0", revision)
        with self.assertRaisesRegex(ValueError, "exact stable"):
            updates.verify_release("v1.2.1", revision)


if __name__ == "__main__":
    unittest.main()
