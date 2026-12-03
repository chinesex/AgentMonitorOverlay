import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron } from "@playwright/test";
import { toolVersion } from "./amo-tools.mjs";

const [directory, expectedArch = process.arch] = process.argv.slice(2);
if (!directory) throw new Error("用法：node scripts/smoke-github-release.mjs <解压后的 XPlatform 目录> [x64|arm64]");
const root = resolve(directory);
const platform = process.platform;
const exe = platform === "win32" ? join(root, "XPlatform.exe")
  : platform === "darwin" ? join(root, "XPlatform.app", "Contents", "MacOS", "Electron")
  : join(root, "XPlatform");
const data = await mkdtemp(join(tmpdir(), "xplatform-release-smoke-"));
let app;
try {
  app = await _electron.launch({
    executablePath: exe,
    args: platform === "linux" ? ["--ozone-platform=headless"] : [],
    env: {
      ...process.env,
      AMO_STUDIO_TEST: "1",
      AMO_STUDIO_DATA_DIR: join(data, "studio"),
      AMO_STUDIO_PORT: "0",
      AMO_STUDIO_HOME: join(data, "studio-home"),
      AMO_NOTES_HOME: join(data, "notes"),
      AMO_HOME: join(data, "amo"),
      AMO_LOCAL_HOME: join(data, "amo-local"),
      AMO_STUDIO_TRACE_RESIZE: "0",
    },
    timeout: 60_000,
  });
  const page = await app.firstWindow({ timeout: 60_000 });
  await page.getByText("XPlatform", { exact: true }).first().waitFor({ timeout: 60_000 });
  const identity = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, version: app.getVersion(), arch: process.arch, platform: process.platform }));
  assert.deepEqual(identity, { packaged: true, version: toolVersion("studio"), arch: expectedArch, platform });
  const link = await page.evaluate(() => window.amo.host());
  const health = await fetch(`${link.url}/api/health`, { signal: AbortSignal.timeout(5000) }).then((response) => response.json());
  assert.equal(health.ok, true);
  assert.equal(health.version, identity.version);
  console.log(`XPlatform ${identity.version}: ${platform}-${expectedArch} desktop and Host started successfully`);
} finally {
  try { await app?.close(); }
  finally { await rm(data, { recursive: true, force: true, maxRetries: 6 }); }
}
