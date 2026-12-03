// Package a built XPlatform checkout with an extracted, official Electron runtime for one GitHub release target.
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { TOOLS, studio, toolVersion } from "./amo-tools.mjs";
import { assembleApplication, assertPackageImports, editWindowsResources, electronVersion, trimChromiumLocales } from "./package-portable.mjs";

const USAGE = "node scripts/package-github-release.mjs <outDir> --platform win32|darwin|linux --arch x64|arm64 --runtime <extracted Electron root>";
const PLATFORM_NAMES = { win32: "windows", darwin: "macos", linux: "linux" };
const APP = TOOLS.studio.name;
const MAC_BUNDLE_ID = "io.github.chinesex.xplatform";

function checkRuntime(root, platform, arch, version) {
  const actual = readFileSync(join(root, "version"), "utf8").trim();
  if (actual !== version) throw new Error(`Expected Electron ${version}. The extracted runtime is ${actual}.`);
  const path = join(root, platform === "win32" ? "electron.exe" : platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : "electron");
  const fd = openSync(path, "r");
  let machine;
  try {
    const header = Buffer.alloc(64);
    if (readSync(fd, header, 0, header.length, 0) === header.length) {
      if (platform === "win32" && header.toString("ascii", 0, 2) === "MZ") {
        const pe = Buffer.alloc(6);
        if (readSync(fd, pe, 0, pe.length, header.readUInt32LE(60)) === pe.length && pe.readUInt32LE() === 0x4550) machine = pe.readUInt16LE(4);
      } else if (platform === "linux" && header.readUInt32BE() === 0x7f454c46 && header[4] === 2 && header[5] === 1) {
        machine = header.readUInt16LE(18);
      } else if (platform === "darwin" && header.readUInt32LE() === 0xfeedfacf) {
        machine = header.readUInt32LE(4);
      }
    }
  } finally {
    closeSync(fd);
  }
  const expected = { win32: { x64: 0x8664, arm64: 0xaa64 }, linux: { x64: 0x3e, arm64: 0xb7 }, darwin: { x64: 0x01000007, arm64: 0x0100000c } };
  if (machine !== expected[platform][arch]) throw new Error(`The Electron binary at ${path} does not match ${platform}/${arch}.`);
}

function macIcon(resources) {
  const images = [["icp4", "icon-16.png"], ["icp5", "icon-32.png"], ["ic08", "icon.png"]];
  const chunks = images.flatMap(([type, name]) => {
    const png = readFileSync(join(studio, "packages", "app", "assets", name));
    const header = Buffer.alloc(8);
    header.write(type);
    header.writeUInt32BE(header.length + png.length, 4);
    return [header, png];
  });
  const header = Buffer.alloc(8);
  header.write("icns");
  header.writeUInt32BE(header.length + chunks.reduce((total, chunk) => total + chunk.length, 0), 4);
  writeFileSync(join(resources, "xplatform.icns"), Buffer.concat([header, ...chunks]));
}

function configureMacBundle(bundle, version) {
  const contents = join(bundle, "Contents");
  const path = join(contents, "Info.plist");
  let plist = readFileSync(path, "utf8");
  // Leave Electron's executable and helper names in place. The app launcher enables Electron's packaged mode.
  for (const [key, value] of Object.entries({ CFBundleDisplayName: APP, CFBundleIconFile: "xplatform.icns", CFBundleIdentifier: MAC_BUNDLE_ID, CFBundleShortVersionString: version, CFBundleVersion: version })) {
    const entry = new RegExp(`(<key>${key}</key>\\s*<string>)[^<]*(</string>)`);
    if (!entry.test(plist)) throw new Error(`Electron's Info.plist is missing ${key}.`);
    plist = plist.replace(entry, (_match, before, after) => `${before}${value}${after}`);
  }
  // The shipped integrity record is for the sample app we removed. Keep the rest of Electron's plist intact.
  plist = plist.replace(/\s*<key>ElectronAsarIntegrity<\/key>\s*<dict>\s*<key>Resources\/default_app\.asar<\/key>\s*<dict>[\s\S]*?<\/dict>\s*<\/dict>/, "");
  writeFileSync(path, plist);
  macIcon(join(contents, "Resources"));
}

function signMacBundle(bundle, arch) {
  // The official Intel archive has unsigned nested code. Keep the Apple Silicon payload intact where possible.
  const signNested = arch === "x64";
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/codesign", ["--force", ...(signNested ? ["--deep"] : []), "--sign", "-", "--preserve-metadata=entitlements", bundle], { stdio: "inherit" });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", bundle], { stdio: "inherit" });
  } else if (process.env.XPLATFORM_RCODESIGN) {
    // The Electron framework and its helpers already carry their original signatures.
    const signer = process.env.XPLATFORM_RCODESIGN;
    execFileSync(signer, ["sign", ...(signNested ? [] : ["--shallow"]), bundle], { stdio: "inherit" });
    // rcodesign's verify expects a CMS value, which is empty for an ad-hoc signature.
    const signature = execFileSync(signer, ["print-signature-info", join(bundle, "Contents", "MacOS", "Electron")], { encoding: "utf8" });
    if (!/CodeSignatureFlags\([^)]*\bADHOC\b/.test(signature) || !existsSync(join(bundle, "Contents", "_CodeSignature", "CodeResources"))) {
      throw new Error("rcodesign did not create an ad-hoc bundle signature.");
    }
  } else {
    throw new Error("macOS packaging needs native codesign or XPLATFORM_RCODESIGN pointing to an rcodesign executable.");
  }
}

const LINUX_LAUNCHER = `#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
sandbox="$here/chrome-sandbox"
if [ -u "$sandbox" ] && [ "$(stat -c %u "$sandbox")" = 0 ]; then
  exec "$here/XPlatform" "$@"
fi
# Keep Chromium's user-namespace and seccomp sandbox when the setuid helper is not installed.
exec "$here/XPlatform" --disable-setuid-sandbox "$@"
`;

function writeInstructions(target, platform, version) {
  const launch = {
    win32: "解压整个文件夹后双击 XPlatform.exe。首次打开可选择数据目录。",
    darwin: "将 XPlatform.app 移到应用程序文件夹再打开。数据默认保存在当前用户的 Library/Application Support 下。此包使用临时签名，未经过 Apple 公证。",
    linux: "解压整个文件夹，在终端运行 ./launch-xplatform。Linux 需要允许 Chromium 使用用户命名空间，或安装由 root 所有、权限 4755 的 Chromium sandbox helper。",
  }[platform];
  writeFileSync(join(target, "使用说明.txt"), [`${APP} ${version}`, "", launch, "", "Codex 和 Claude Code 由用户安装。在设置中配置所用的模型渠道。", ""].join(platform === "win32" ? "\r\n" : "\n"));
}

function createArchive(archive, stage, platform) {
  if (platform === "linux") {
    execFileSync("tar", ["-czf", archive, "-C", stage, APP], { stdio: "inherit" });
  } else if (process.platform === "darwin") {
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", join(stage, APP), archive], { stdio: "inherit" });
  } else if (process.platform === "win32") {
    // ZIP entry names use forward slashes even when PowerShell runs on Windows.
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const createZip = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      "$root = $env:XPLATFORM_ZIP_SOURCE",
      "$zip = [System.IO.Compression.ZipFile]::Open($env:XPLATFORM_ZIP_TARGET, 'Create')",
      "try { Get-ChildItem -LiteralPath $root -Recurse -File -Force | ForEach-Object {",
      "  $name = $_.FullName.Substring($root.Length + 1).Replace([IO.Path]::DirectorySeparatorChar, [char]'/')",
      `  [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, '${APP}/' + $name, 'Optimal')`,
      "} } finally { $zip.Dispose() }",
    ].join("\n");
    execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", createZip], {
      stdio: "inherit",
      env: { ...process.env, XPLATFORM_ZIP_SOURCE: join(stage, APP), XPLATFORM_ZIP_TARGET: archive },
    });
  } else {
    execFileSync("zip", ["-q", "-r", "-y", archive, APP], { cwd: stage, stdio: "inherit" });
  }
}

function packageRelease(outDir, runtimeRoot, platform, arch) {
  const runtime = electronVersion();
  const version = toolVersion("studio");
  checkRuntime(runtimeRoot, platform, arch, runtime);
  const file = `${APP}-${version}-${PLATFORM_NAMES[platform]}-${arch}.${platform === "linux" ? "tar.gz" : "zip"}`;
  mkdirSync(outDir, { recursive: true });
  const stage = mkdtempSync(join(outDir, ".xplatform-release-"));
  try {
    const target = join(stage, APP);
    const mac = platform === "darwin";
    const bundle = join(target, `${APP}.app`);
    cpSync(runtimeRoot, target, { recursive: true, verbatimSymlinks: true });
    if (mac) renameSync(join(target, "Electron.app"), bundle);
    else renameSync(join(target, platform === "win32" ? "electron.exe" : "electron"), join(target, platform === "win32" ? `${APP}.exe` : APP));
    const resources = mac ? join(bundle, "Contents", "Resources") : join(target, "resources");
    rmSync(join(resources, "default_app.asar"), { force: true });
    assembleApplication("studio", join(resources, "app"), { mode: "github", runtime, forcePackaged: mac });

    if (mac) {
      // The shared dependency checker uses normalized lowercase paths in its allowlist.
      const check = join(stage, "check");
      mkdirSync(check);
      symlinkSync(resources, join(check, "resources"), "junction");
      assertPackageImports(check, APP);
      configureMacBundle(bundle, version);
      signMacBundle(bundle, arch);
    } else {
      assertPackageImports(target, APP);
      const locales = join(target, "locales");
      if (existsSync(locales)) trimChromiumLocales(locales);
      if (platform === "linux") {
        // The runtime's executable bits survive extraction, copying, and tar. Ensure the entrypoints stay executable.
        chmodSync(join(target, APP), 0o755);
        chmodSync(join(target, "chrome_crashpad_handler"), 0o755);
        const launcher = join(target, "launch-xplatform");
        writeFileSync(launcher, LINUX_LAUNCHER);
        chmodSync(launcher, 0o755);
      } else if (process.platform === "win32" && process.arch === "x64" && arch === "x64") {
        editWindowsResources("studio", target);
      }
    }
    writeInstructions(target, platform, version);
    const temporary = join(stage, file);
    createArchive(temporary, stage, platform);
    const archive = join(outDir, file);
    renameSync(temporary, archive);
    console.log(JSON.stringify({ archive, version, runtime, platform, arch, bytes: statSync(archive).size }));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { platform: { type: "string" }, arch: { type: "string" }, runtime: { type: "string" }, help: { type: "boolean" } } });
if (values.help) console.log(USAGE);
else {
  const [outDir] = positionals;
  const { platform, arch, runtime } = values;
  if (positionals.length !== 1 || !Object.hasOwn(PLATFORM_NAMES, platform) || !["x64", "arm64"].includes(arch) || !runtime) throw new Error(USAGE);
  if (process.platform === "win32" && platform !== "win32") throw new Error("Use macOS or Linux to package Unix file modes and symlinks.");
  packageRelease(resolve(outDir), resolve(runtime), platform, arch);
}
