#!/usr/bin/env python3
"""Build and validate an XPlatform renderer update without external dependencies."""

import argparse
import hashlib
import json
import os
import re
import stat
import struct
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile

MAX_ARCHIVE = 90 * 1024**2
MAX_EXPANDED = 240 * 1024**2
MAX_FILE = 40 * 1024**2
MAX_INDEX = 256 * 1024
MAX_RATIO = 200
MAX_ENTRIES = 2048
MAX_SAFE_INTEGER = 2**53 - 1
VERSION = re.compile(r"(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}")
REVISION = re.compile(r"[a-f0-9]{40}")
CHECKSUM = re.compile(r"[a-f0-9]{64}")
DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z")
SEGMENT = re.compile(r"[A-Za-z0-9_@+().-]{1,128}")
DEVICE = re.compile(r"CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]", re.IGNORECASE)
LOADER = "apps/desktop/src/updates/DesktopUiUpdates.ts"
PUBLISHER = "scripts/xplatform-ui-updates.py"
PUBLISHING_FILES = {
    ".github/workflows/xplatform-release.yml",
    ".github/workflows/xplatform-ui-updates.yml",
    PUBLISHER,
    "scripts/xplatform-ui-updates.test.py",
}
DEPENDENCY_FILES = {
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml",
    "pnpm-workspace.yaml", "yarn.lock", "bun.lock", "bun.lockb", ".npmrc", ".pnpmfile.cjs",
}
MANIFEST_KEYS = {"runtimeVersion", "revision", "sequence", "publishedAt", "sha256", "bytes"}


def need(condition, message):
    if not condition:
        raise ValueError(message)


def git(*args):
    return subprocess.check_output(["git", *args])


def verify_release(runtime_version, revision):
    need(VERSION.fullmatch(runtime_version), "Expected an exact stable runtime version such as 1.2.1.")
    need(REVISION.fullmatch(revision), "Expected a full source commit SHA.")
    base = f"refs/tags/v{runtime_version}"
    git("cat-file", "-e", f"{base}:{LOADER}")
    git("cat-file", "-e", f"{base}:{PUBLISHER}")
    git("merge-base", "--is-ancestor", base, revision)
    fields = iter(git("diff", "--raw", "--no-renames", "-z", base, revision, "--").split(b"\0"))
    for header in fields:
        if not header:
            break
        path = os.fsdecode(next(fields))
        before, after, *_ = header.split()
        need(before[1:] in {b"000000", b"100644", b"100755"} and
             after in {b"000000", b"100644", b"100755"}, f"Unsupported Git entry type: {path}")
        allowed_web = (
            path.startswith("apps/web/")
            and not path.startswith("apps/web/deps/")
            and Path(path).name not in DEPENDENCY_FILES
        )
        need(allowed_web or path.startswith("docs/") or path == "README.md" or path in PUBLISHING_FILES,
             f"Native installation required for change: {path}")


def assert_safe_names(names):
    known = {}
    files = set(names)
    need(len(files) == len(names), "Duplicate archive path.")
    for name in names:
        parts = name.split("/")
        need(not name.lower().endswith(".map"), f"Renderer source map: {name}")
        need(len(name) <= 240 and len(parts) <= 12 and all(
            SEGMENT.fullmatch(part) and part not in {".", ".."}
            and not part.endswith(".") and not DEVICE.fullmatch(part.split(".")[0])
            for part in parts
        ), f"Nonportable archive path: {name!r}")
        for count in range(1, len(parts) + 1):
            prefix = "/".join(parts[:count])
            previous = known.setdefault(prefix.lower(), prefix)
            need(previous == prefix, f"Case-insensitive path collision: {prefix}")
            need(count == len(parts) or prefix not in files, f"File used as a directory: {prefix}")
    need("index.html" in files and any(name.startswith("assets/") for name in files),
         "The renderer archive must contain a root index.html and an assets directory.")


def renderer_files(root):
    need(root.is_dir() and not root.is_symlink(), "The renderer build directory is missing or a link.")
    files = []
    expanded = 0
    for folder, directories, names in os.walk(root):
        for name in directories:
            need(not (Path(folder) / name).is_symlink(), f"Linked renderer directory: {name}")
        for name in names:
            path = Path(folder) / name
            info = path.stat(follow_symlinks=False)
            need(stat.S_ISREG(info.st_mode), f"Non-file renderer entry: {path}")
            need(info.st_size <= MAX_FILE, f"Renderer file exceeds 40 MiB: {path}")
            expanded += info.st_size
            need(expanded <= MAX_EXPANDED, "Expanded renderer exceeds 240 MiB.")
            files.append((path.relative_to(root).as_posix(), path))
            need(len(files) <= MAX_ENTRIES, "Renderer archive exceeds 2048 entries.")
    assert_safe_names([name for name, _ in files])
    return sorted(files)


def unique_json_keys(pairs):
    result = {}
    for key, value in pairs:
        need(key not in result, f"Duplicate manifest key: {key}")
        result[key] = value
    return result


def regular_size(path, limit):
    info = path.stat(follow_symlinks=False)
    need(stat.S_ISREG(info.st_mode) and info.st_size > 0, f"Expected a nonempty regular file: {path}")
    need(info.st_size <= limit, f"{path.name} is {info.st_size} bytes and exceeds the {limit}-byte limit.")
    return info.st_size


def read_manifest(path):
    regular_size(path, 4096)
    manifest = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_json_keys)
    need(type(manifest) is dict and manifest.keys() == MANIFEST_KEYS, "Invalid update manifest fields.")
    for field, pattern in (("runtimeVersion", VERSION), ("revision", REVISION), ("sha256", CHECKSUM),
                           ("publishedAt", DATE)):
        need(type(manifest[field]) is str and pattern.fullmatch(manifest[field]),
             f"Invalid update manifest {field}.")
    datetime.fromisoformat(manifest["publishedAt"])
    need(type(manifest["sequence"]) is int and 0 < manifest["sequence"] <= MAX_SAFE_INTEGER,
         "Invalid update manifest sequence.")
    need(type(manifest["bytes"]) is int and 0 < manifest["bytes"] <= MAX_ARCHIVE,
         "Invalid update manifest byte count.")
    return manifest


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_archive(path):
    size = regular_size(path, MAX_ARCHIVE)
    need(size >= 22, "Renderer archive is truncated.")
    with path.open("rb") as stream:
        stream.seek(-22, os.SEEK_END)
        signature, disk, central_disk, disk_entries, count, length, offset, comment = struct.unpack(
            "<4s4H2IH", stream.read(22),
        )
        need(signature == b"PK\x05\x06" and disk == central_disk == comment == 0
             and disk_entries == count and 0 < count <= MAX_ENTRIES
             and offset + length == size - 22,
             "Expected a single-disk ZIP without ZIP64 or an archive comment.")
    with ZipFile(path) as archive:
        entries = archive.infolist()
        need(len(entries) == count, "Unexpected renderer archive entry count.")
        assert_safe_names([entry.orig_filename for entry in entries])
        expanded = 0
        for entry in entries:
            unix_mode = entry.external_attr >> 16
            need(not entry.is_dir() and not entry.external_attr & 0x18
                 and stat.S_IFMT(unix_mode) in {0, stat.S_IFREG}
                 and not entry.flag_bits & 1 and entry.extract_version <= 20 and entry.volume == 0
                 and entry.compress_type in {ZIP_STORED, ZIP_DEFLATED},
                 f"Unsupported ZIP entry: {entry.filename}")
            need(0 <= entry.file_size <= MAX_FILE, f"Renderer file exceeds 40 MiB: {entry.filename}")
            expanded += entry.file_size
            need(expanded <= MAX_EXPANDED, "Expanded renderer exceeds 240 MiB.")
            need(expanded <= size * MAX_RATIO, "Renderer archive exceeds the compression ratio limit.")
        need(0 < archive.getinfo("index.html").file_size <= MAX_INDEX, "Invalid renderer index.html size.")
        need(archive.testzip() is None, "Renderer archive failed its CRC check.")


def renderer_name(sha256):
    return f"renderer-{sha256}.zip"


def pack(root, output, runtime_version, revision, sequence):
    files = renderer_files(root)
    output.mkdir()
    with tempfile.TemporaryDirectory(dir=output) as pending:
        archive = Path(pending) / "renderer.zip"
        with ZipFile(archive, "w", compression=ZIP_DEFLATED, compresslevel=9, allowZip64=False) as zip_file:
            for name, file in files:
                zip_file.write(file, arcname=name)
        verify_archive(archive)
        checksum = digest(archive)
        manifest = {
            "runtimeVersion": runtime_version,
            "revision": revision,
            "sequence": sequence,
            "publishedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "sha256": checksum,
            "bytes": archive.stat().st_size,
        }
        manifest_path = Path(pending) / "manifest.json"
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        read_manifest(manifest_path)
        archive.rename(output / renderer_name(checksum))
        manifest_path.rename(output / "manifest.json")


def verify_artifact(artifact, runtime_version, revision, sequence):
    manifest = read_manifest(artifact / "manifest.json")
    need((manifest["runtimeVersion"], manifest["revision"], manifest["sequence"]) ==
         (runtime_version, revision, sequence), "Update artifact does not match this workflow run.")
    archive = renderer_name(manifest["sha256"])
    need({entry.name for entry in artifact.iterdir()} == {"manifest.json", archive},
         "Update artifact must contain exactly the manifest and renderer ZIP.")
    path = artifact / archive
    need(regular_size(path, MAX_ARCHIVE) == manifest["bytes"] and digest(path) == manifest["sha256"],
         "Renderer archive does not match the manifest.")
    verify_archive(path)
    return archive


def check_previous(path, version, sequence):
    previous = read_manifest(path)
    need(previous["runtimeVersion"] == version, "Existing feed is for a different runtime.")
    need(previous["sequence"] < sequence, "Existing feed sequence is already equal or newer.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("validate-source", "pack", "verify", "check-previous"):
        command = commands.add_parser(name)
        command.add_argument("runtime_version")
        if name != "check-previous":
            command.add_argument("revision")
        if name != "validate-source":
            command.add_argument("sequence", type=int)
        if name == "pack":
            command.add_argument("root", type=Path)
            command.add_argument("output", type=Path)
        if name in {"verify", "check-previous"}:
            command.add_argument("path", type=Path)
    options = parser.parse_args()
    try:
        if options.command == "validate-source":
            verify_release(options.runtime_version, options.revision)
        elif options.command == "pack":
            pack(options.root, options.output, options.runtime_version, options.revision, options.sequence)
        elif options.command == "verify":
            print(verify_artifact(options.path, options.runtime_version, options.revision, options.sequence))
        else:
            check_previous(options.path, options.runtime_version, options.sequence)
    except (BadZipFile, OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"XPlatform UI update: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
