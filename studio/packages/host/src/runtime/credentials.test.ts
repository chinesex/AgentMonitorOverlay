import { afterEach, describe, expect, it, vi } from "vitest";
import { createSystemCredentialStore, StaticCredentialReader, WindowsCredentialReader } from "./credentials.js";

const command = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (load) => ({ ...(await load<typeof import("node:child_process")>()), spawnSync: command }));

afterEach(() => command.mockReset());

describe("credentials", () => {
  it("keeps test secrets in memory", () => {
    const store = new StaticCredentialReader({});
    store.write("x", "  secret \n");
    expect(store.read("x")).toBe("secret");
    store.remove("x");
    expect(store.read("x")).toBeNull();
  });

  // Uses its own entry (AmoStudioTest/...), never AgentMonitorOverlay/model-provider/*.
  it.runIf(process.platform === "win32")("saves, reads back and removes an entry in the Credential Manager", () => {
    const id = `probe-${process.pid}`;
    const writer = new WindowsCredentialReader("AmoStudioTest/");
    try {
      writer.write(id, "sk-test 中文 \"quoted\" $(not-run)\n");
      // A fresh reader has no cache: this really reads the entry back.
      expect(new WindowsCredentialReader("AmoStudioTest/").read(id)).toBe('sk-test 中文 "quoted" $(not-run)');
    } finally {
      writer.remove(id);
    }
    expect(new WindowsCredentialReader("AmoStudioTest/").read(id)).toBeNull();
    // Removing what is not there is fine.
    writer.remove(id);
  }, 60_000);

  it.runIf(process.platform === "win32")("preloads every entry at once; afterwards a missing one is null without PowerShell", async () => {
    const id = `probe-pre-${process.pid}`;
    const writer = new WindowsCredentialReader("AmoStudioTest/");
    try {
      writer.write(id, "sk-pre 中文\n");
      const reader = new WindowsCredentialReader("AmoStudioTest/");
      await reader.preload();
      const started = Date.now();
      expect(reader.read(id)).toBe("sk-pre 中文");
      expect(reader.read(`missing-${process.pid}`)).toBeNull();
      expect(Date.now() - started).toBeLessThan(100);
    } finally {
      writer.remove(id);
    }
  }, 60_000);

  it("saves and retrieves Linux credentials through Secret Service, sending the key only on stdin", () => {
    const secret = 'demo-key-中文 "quoted"';
    command.mockReturnValueOnce({ status: 0, stdout: "", stderr: "" });
    const store = createSystemCredentialStore("linux");
    store.write("probe", secret);
    expect(command).toHaveBeenLastCalledWith("/usr/bin/secret-tool", ["store", "--label=XPlatform · probe", "service", "AgentMonitorOverlay/model-provider/", "credential", "probe"], expect.objectContaining({ input: secret }));
    expect(JSON.stringify(command.mock.lastCall?.[1])).not.toContain("demo-key");

    command.mockReturnValueOnce({ status: 0, stdout: secret + "\n", stderr: "" });
    expect(createSystemCredentialStore("linux").read("probe")).toBe(secret);
    command.mockReturnValueOnce({ status: 1, stdout: "", stderr: "" });
    expect(() => store.remove("probe")).not.toThrow();
    expect(store.read("probe")).toBeNull();
  });

  it("keeps missing Linux Secret Service out of startup and reports it when saving", () => {
    command.mockReturnValue({ status: null, error: Object.assign(new Error("child details"), { code: "ENOENT" }) });
    const store = createSystemCredentialStore("linux");
    expect(store.read("probe")).toBeNull();
    expect(() => store.write("probe", "test-secret")).toThrow(/secret-tool/);
    expect(() => store.write("probe", "test-secret")).not.toThrow(/child details|test-secret/);
    expect(store.read("probe")).toBeNull();
  });

  it("reports why a keyring lookup failed and refreshes after the keyring is unlocked", async () => {
    command.mockReturnValueOnce({ status: 1, stdout: "", stderr: "private error from the helper" });
    const store = createSystemCredentialStore("linux");
    expect(store.read("probe")).toBeNull();
    expect(store.statusError?.()).toMatch(/Secret Service/);
    expect(store.statusError?.()).not.toContain("private error");

    command.mockReturnValueOnce({ status: 0, stdout: "newly-added-key\n", stderr: "" });
    await store.refresh?.();
    expect(store.read("probe")).toBe("newly-added-key");
    expect(store.statusError?.()).toBeUndefined();
  });

  it("uses a stdin-only Keychain write and returns the saved UTF-8 Mac credential", () => {
    const secret = 'demo-key-中文 "quoted"\n' + "x".repeat(4096);
    command.mockReturnValueOnce({ status: 0, stdout: '{"status":0}' });
    const store = createSystemCredentialStore("darwin");
    store.write("probe", secret);
    expect(command).toHaveBeenCalledWith("/usr/bin/osascript", expect.arrayContaining(["JavaScript", "write", "AgentMonitorOverlay/model-provider/", "probe"]), expect.objectContaining({ input: secret }));
    expect(JSON.stringify(command.mock.lastCall?.[1])).not.toContain("demo-key");

    const encoded = Buffer.from(secret).toString("base64");
    command.mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ status: 0, data: encoded }) });
    expect(createSystemCredentialStore("darwin").read("probe")).toBe(secret);
    command.mockReturnValueOnce({ status: 0, stdout: '{"status":-25300}' });
    expect(() => store.remove("probe")).not.toThrow();
    expect(store.read("probe")).toBeNull();
  });

  it("reports a locked Mac Keychain without exposing helper stderr", () => {
    command.mockReturnValue({ status: 0, stdout: '{"status":-25308}', stderr: "possibly sensitive helper diagnostics" });
    const store = createSystemCredentialStore("darwin");
    expect(store.read("probe")).toBeNull();
    expect(() => store.write("probe", "test-secret")).toThrow(/钥匙串/);
    expect(() => store.write("probe", "test-secret")).not.toThrow(/possibly sensitive|test-secret/);
  });
});
