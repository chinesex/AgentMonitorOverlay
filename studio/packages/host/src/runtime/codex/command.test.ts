import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { npmNativeCommand, resolveCodexCommand } from "./command.js";

let root: string | undefined;
afterEach(() => {
  if (root) removeTempDir(root);
  root = undefined;
});

function fakeInstall(nested: boolean): string {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-codex-"));
  mkdirSync(join(root, "@openai", "codex", "bin"), { recursive: true });
  writeFileSync(join(root, "@openai", "codex", "bin", "codex.js"), "");
  const pkg = nested ? join(root, "@openai", "codex", "node_modules", "@openai", "codex-win32-x64") : join(root, "@openai", "codex-win32-x64");
  const bin = join(pkg, "vendor", "x86_64-pc-windows-msvc", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex.exe"), "");
  return join(bin, "codex.exe");
}

describe("npmNativeCommand", () => {
  it("runs the platform binary of the npm package directly, with the env its launcher script sets", () => {
    const exe = fakeInstall(false);
    const cmd = npmNativeCommand(root!, "win32-x64")!;
    expect(cmd).toMatchObject({ command: exe, prefixArgs: [], source: "npm-global" });
    expect(cmd.env.CODEX_MANAGED_BY_NPM).toBe("1");
    expect(cmd.env.CODEX_MANAGED_PACKAGE_ROOT).toMatch(/codex$/);
  });

  it("finds a binary nested under the package, and gives up on unsupported architectures", () => {
    const exe = fakeInstall(true);
    expect(npmNativeCommand(root!, "win32-x64")?.command).toBe(exe);
    expect(npmNativeCommand(root!, "linux-riscv64")).toBeNull();
  });

  it.each([["linux-x64", "x86_64-unknown-linux-musl"], ["darwin-arm64", "aarch64-apple-darwin"]])("finds npm's native executable on %s", (target, triple) => {
    fakeInstall(false);
    const bin = join(root!, "@openai", `codex-${target}`, "vendor", triple, "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, "codex");
    writeFileSync(exe, "", { mode: 0o700 });
    expect(npmNativeCommand(root!, target)?.command).toBe(exe);
  });

  it.runIf(process.platform !== "win32")("uses a native CLI installed under the home directory even with a desktop PATH", () => {
    fakeInstall(false);
    const bin = join(root!, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, "codex");
    writeFileSync(exe, "#!/bin/sh\n", { mode: 0o700 });
    expect(resolveCodexCommand({ HOME: root!, PATH: "" })).toMatchObject({ command: exe, source: "path", prefixArgs: [] });
  });
});
