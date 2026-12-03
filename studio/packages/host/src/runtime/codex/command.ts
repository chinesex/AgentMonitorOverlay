import { execFileSync, execSync, type ExecSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isExecutableFile, posixCliCandidates } from "@amo-studio/locate";

// Which Codex binary the Host runs. On this machine a bare `codex` resolves differently per caller: Node's spawn
// (no shell) finds the Codex desktop app's bundled codex.exe (0.144.x), while terminals run the npm package (0.161.x).
// The app-server must match the CLI the user attaches with `codex --remote`, so prefer the npm package explicitly.

export interface CodexCommand {
  command: string;
  /** Leading args before the Codex subcommand (e.g. the codex.js path when running through node). */
  prefixArgs: string[];
  /** Extra env needed to run the command (e.g. ELECTRON_RUN_AS_NODE when the host runs inside Electron). */
  env: Record<string, string>;
  /** Where the command came from, for logs and the settings UI. */
  source: "env" | "npm-global" | "path";
}

export function nodeRunner(scriptPath: string, source: CodexCommand["source"]): CodexCommand {
  // Inside Electron, process.execPath is electron.exe; ELECTRON_RUN_AS_NODE turns it into plain Node.
  const env: Record<string, string> = process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
  return { command: process.execPath, prefixArgs: [scriptPath], env, source };
}

function npmGlobalRoot(env: NodeJS.ProcessEnv): string | null {
  try {
    // Fixed command string; npm is a .cmd shim on Windows, so it has to go through the shell.
    const opts: ExecSyncOptionsWithStringEncoding = { env, encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
    return process.platform === "win32" ? execSync("npm root -g", opts).trim() : execFileSync("npm", ["root", "-g"], opts).trim();
  } catch {
    return null;
  }
}

/** The npm package's native binary, as bin/codex.js locates it. */
const TARGET: Record<string, string> = {
  "win32-x64": "x86_64-pc-windows-msvc", "win32-arm64": "aarch64-pc-windows-msvc",
  "darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl",
};

/**
 * Runs the native codex.exe directly instead of through bin/codex.js: the script spawns the binary without hiding
 * its window, so from the windowless Host every app-server start flashed a console window. The env matches what the
 * script sets.
 */
export function npmNativeCommand(root: string, key = `${process.platform}-${process.arch}`): CodexCommand | null {
  const triple = TARGET[key];
  if (!triple) return null;
  const windows = key.startsWith("win32-");
  const pkg = `codex-${key}`;
  const codexRoot = join(root, "@openai", "codex");
  for (const base of [join(root, "@openai", pkg), join(codexRoot, "node_modules", "@openai", pkg)]) {
    const exe = join(base, "vendor", triple, "bin", windows ? "codex.exe" : "codex");
    if (windows || process.platform === "win32" ? existsSync(exe) : isExecutableFile(exe)) {
      return { command: exe, prefixArgs: [], env: { CODEX_MANAGED_PACKAGE_ROOT: existsSync(codexRoot) ? realpathSync(codexRoot) : codexRoot, CODEX_MANAGED_BY_NPM: "1" }, source: "npm-global" };
    }
  }
  return null;
}

let cached: CodexCommand | undefined;

/**
 * Resolution order: AMO_STUDIO_CODEX (a codex.js or an executable), the global npm package @openai/codex,
 * then `codex` on PATH.
 */
export function resolveCodexCommand(env: NodeJS.ProcessEnv = process.env): CodexCommand {
  const explicit = env.AMO_STUDIO_CODEX;
  if (explicit) return explicit.endsWith(".js") ? nodeRunner(explicit, "env") : { command: explicit, prefixArgs: [], env: {}, source: "env" };
  if (process.platform !== "win32") {
    const exe = posixCliCandidates("codex", env)[0];
    if (exe) return { command: exe, prefixArgs: [], env: {}, source: "path" };
  }
  if (env === process.env && cached) return cached;
  const root = npmGlobalRoot(env);
  const script = root ? join(root, "@openai", "codex", "bin", "codex.js") : null;
  const native = root && script && existsSync(script) ? npmNativeCommand(root) : null;
  const resolved = native ?? (script && existsSync(script) ? nodeRunner(script, "npm-global") : { command: "codex", prefixArgs: [], env: {}, source: "path" });
  if (env === process.env && resolved.source !== "path") cached = resolved;
  return resolved;
}

export function codexVersion(cmd: CodexCommand = resolveCodexCommand()): string {
  return execFileSync(cmd.command, [...cmd.prefixArgs, "--version"], { encoding: "utf8", env: { ...process.env, ...cmd.env }, windowsHide: true }).trim();
}
