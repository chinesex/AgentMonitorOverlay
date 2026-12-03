import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_SECRET_MASK, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { StaticCredentialReader, SystemCredentialError } from "../../runtime/credentials.js";
import { codexServerSpec } from "../../runtime/profiles.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { writeGameProjectSettings } from "../projects/game-project.js";
import { mcpTools } from "./mcp.js";
import { toolContext } from "../../mcp/tool-kit.js";
import { expandVars, projectServers, userServers } from "./local.js";

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];

let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let secrets: Record<string, string>;
let claudeDir: string;
let configFile: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-mcp-"));
  claudeDir = join(root, "claude");
  configFile = join(claudeDir, ".claude.json");
  project = join(root, "Alpha");
  mkdirSync(claudeDir);
  mkdirSync(join(project, ".claude"), { recursive: true });
  // The person's own Claude Code config: a user-level server, the relay's MCP, this project's own entry (keyed as
  // Claude Code writes it: forward slashes), and a .mcp.json with one approved and one not.
  writeFileSync(
    configFile,
    JSON.stringify({
      mcpServers: { figma: { type: "http", url: "https://mcp.figma.com/mcp" }, "amo-relay": { command: "node", args: ["relay.mjs"] }, amo: { command: "x" } },
      projects: { [project.replaceAll("\\", "/")]: { mcpServers: { "pixso-desktop": { type: "http", url: "http://127.0.0.1:3667/mcp" } }, enabledMcpjsonServers: ["shared-ok"] } },
    }),
  );
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { "shared-ok": { command: "npx", args: ["ok"] }, "shared-new": { command: "npx", args: ["${HOME_TOOL:-tool}"], env: { KEY: "${MCP_TEST_KEY}" } } } }));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  secrets = {};
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, { credentials: new StaticCredentialReader(secrets), localClaudeHome: claudeDir, claudeConfigFile: configFile });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await servers.close();
  store.close();
  removeTempDir(root);
});

const names = (entries: Array<{ name: string; on: boolean }>) => Object.fromEntries(entries.map((e) => [e.name, e.on]));

describe("the person's Claude Code config", () => {
  it("reads user, local and project servers, with Claude Code's approvals", () => {
    expect(userServers(configFile).map((s) => s.name)).toEqual(["figma", "amo-relay"]);
    const own = projectServers(configFile, claudeDir, project);
    expect(own.map((s) => [s.name, s.source, s.approved])).toEqual([
      ["pixso-desktop", "local", undefined],
      ["shared-ok", "project", true],
      ["shared-new", "project", null],
    ]);
    // A project folder written with backslashes and another case is the same entry.
    expect(projectServers(configFile, claudeDir, project.toUpperCase()).map((s) => s.name)).toContain("pixso-desktop");
    expect(userServers(join(root, "missing.json"))).toEqual([]);
  });

  it("expands ${VAR} and ${VAR:-default} as Claude Code does in .mcp.json", () => {
    const spec = projectServers(configFile, claudeDir, project).find((s) => s.name === "shared-new")!.spec;
    expect(expandVars(spec, { MCP_TEST_KEY: "k1" })).toEqual({ type: "stdio", command: "npx", args: ["tool"], env: { KEY: "k1" } });
  });
});

describe("MCP 设置", () => {
  it("lists the global level: Studio's, the person's user servers; amo-relay off by default, amo never", () => {
    const state = service.mcp.state();
    expect(state.loadLocal).toBe(true);
    expect(names(state.entries)).toEqual({ figma: true, "amo-relay": false });
    expect(state.entries.find((e) => e.name === "amo-relay")?.note).toContain("team_ask");
  });

  it("keeps Studio's servers with their secrets in the credential store, masked when shown", () => {
    const s = service.mcp.create({ name: "img", spec: { command: "npx", args: ["-y", "img-mcp"], env: { IMG_KEY: "sk-1", EMPTY: "" } } });
    expect(s.spec.env).toEqual({ IMG_KEY: MCP_SECRET_MASK, EMPTY: "" });
    expect(JSON.parse(secrets[`mcp-${s.id}`]!)).toEqual({ env: { IMG_KEY: "sk-1", EMPTY: "" } });
    expect(store.getKv("mcp:servers")?.value).not.toContain("sk-1");
    // Sending the mask back keeps the stored value; a new value replaces it.
    service.mcp.update(s.id, { spec: { command: "npx", args: ["-y", "img-mcp"], env: { IMG_KEY: MCP_SECRET_MASK, EMPTY: "e" } } });
    expect(JSON.parse(secrets[`mcp-${s.id}`]!)).toEqual({ env: { IMG_KEY: "sk-1", EMPTY: "e" } });
    expect(() => service.mcp.create({ name: "img", spec: { command: "x" } })).toThrow("已经有");
    expect(() => service.mcp.create({ name: "amo", spec: { command: "x" } })).toThrow("Studio 自己");
    expect(() => service.mcp.create({ name: "bad name", spec: { command: "x" } })).toThrow("名字");
    expect(() => service.mcp.create({ name: "nourl", spec: { type: "http" } })).toThrow("url");
    service.mcp.remove(s.id);
    expect(secrets[`mcp-${s.id}`]).toBeUndefined();
    expect(service.mcp.state().servers).toEqual([]);
  });

  it("leaves the MCP configuration unchanged when the system credential store cannot save a secret", () => {
    const unavailable = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES, {
      credentials: { read: () => null, write: () => { throw new SystemCredentialError("请解锁系统钥匙串"); }, remove: () => undefined },
    });
    const draft = unavailable.mcp.create({ name: "analysis", spec: { type: "http", url: "https://example.test/mcp", headers: { Authorization: "" } } });
    const before = store.getKv("mcp:servers")?.value;
    expect(() => unavailable.mcp.update(draft.id, { spec: { ...draft.spec, headers: { Authorization: "front-end-token" } } })).toThrow("请解锁系统钥匙串");
    expect(store.getKv("mcp:servers")?.value).toBe(before);
    expect(unavailable.mcp.state().servers.find((s) => s.id === draft.id)?.spec.headers).toEqual({ Authorization: "" });
  });

  it("resolves global → project → session, and the task's next session inherits", async () => {
    const ws = store.addWorkspace({ name: "Alpha", path: project });
    const p0 = service.mcp.project(ws.id);
    expect(names(p0.entries)).toEqual({ "pixso-desktop": true, "shared-ok": true, "shared-new": false, figma: true, "amo-relay": false });
    expect(p0.entries.find((e) => e.name === "shared-new")?.note).toContain("还没批准");
    service.mcp.setGlobal({ choices: { figma: false } });
    const p1 = service.mcp.setProject(ws.id, { choices: { figma: true, "shared-new": true } });
    expect(p1.entries.find((e) => e.name === "figma")).toMatchObject({ on: true, inherited: false, choice: true });

    const task = store.createTask({ workspaceId: ws.id, title: "t" });
    const session = await service.tasks.startSession({ taskId: task.id, topicId: null }, ws, { profileId: "p-ds" });
    // Codex: no per-session choices (its app-server is shared).
    await expect(service.mcp.setSession(session.id, { choices: { figma: false } })).rejects.toThrow("Codex");

    // A DSH session (made in the store; this test has no DSH): choices on the session itself.
    const dsh = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "dsh", profileId: "p-ds", workspaceId: ws.id, title: "", status: "idle", runtimeRef: null, writer: "workbench" } as never);
    // The runtimes store the options (this test's Codex runtime does not know a DSH session).
    service.runtime.setOptions = async (id, options) => store.updateSession(id, { options });
    const after = await service.mcp.setSession(dsh.id, { choices: { figma: false, "pixso-desktop": false } });
    expect(names(after.entries)).toMatchObject({ figma: false, "pixso-desktop": false, "shared-new": true });
    expect(store.getSession(dsh.id)?.options.mcp).toEqual({ figma: false, "pixso-desktop": false });
    expect(service.mcp.inherited(task.id)).toEqual({ figma: false, "pixso-desktop": false });
    // null follows the level above again.
    await service.mcp.setSession(dsh.id, { choices: { "pixso-desktop": null } });
    expect(store.getSession(dsh.id)?.options.mcp).toEqual({ figma: false });
  });

  it("lets the agent that opens a session name its MCP servers, over what the task's sessions had (session_start's mcp, 2026-11-09)", async () => {
    const ws = store.addWorkspace({ name: "Alpha", path: project });
    const task = store.createTask({ workspaceId: ws.id, title: "t" });
    const dsh = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "dsh", profileId: "p-ds", workspaceId: ws.id, title: "", status: "idle", runtimeRef: null, writer: "workbench" } as never);
    service.runtime.setOptions = async (id, options) => store.updateSession(id, { options });
    await service.mcp.setSession(dsh.id, { choices: { figma: false, "pixso-desktop": false } });
    expect(service.mcp.chooseFor(ws.id, task.id, "dsh", undefined)).toBeUndefined();
    expect(service.mcp.chooseFor(ws.id, task.id, "dsh", { figma: true })).toEqual({ figma: true, "pixso-desktop": false });
    expect(() => service.mcp.chooseFor(ws.id, task.id, "dsh", { playwright: true })).toThrow("没有这个 MCP：playwright。这个项目能用的：pixso-desktop、shared-ok、shared-new、figma、amo-relay");
    expect(() => service.mcp.chooseFor(ws.id, task.id, "dsh", { amo: false })).toThrow("每个会话都带着");
    expect(() => service.mcp.chooseFor(ws.id, task.id, "dsh", { figma: "on" })).toThrow("true 或 false");
    expect(() => service.mcp.chooseFor(ws.id, task.id, "codex", { figma: true })).toThrow("Codex");
  });

  it("works out what each runtime starts with", () => {
    const ws = store.addWorkspace({ name: "Alpha", path: project });
    const img = service.mcp.create({ name: "img", spec: { command: "npx", env: { IMG_KEY: "sk-1" } } });
    service.mcp.setProject(ws.id, { choices: { "shared-new": true, figma: false } });
    // Claude in the person's own dir: their servers load natively; off ones are denied, .mcp.json ones approved.
    const native = service.mcp.launch({ workspaceId: ws.id }, true);
    expect(native.strict).toBe(false);
    expect(native.explicit).toEqual({ img: { type: "stdio", command: "npx", env: { IMG_KEY: "sk-1" } } });
    expect(native.deny.sort()).toEqual(["amo-relay", "figma"]);
    expect(native.enableJson.sort()).toEqual(["shared-new", "shared-ok"]);
    // Elsewhere (DSH, another account's dir): everything that is on, passed explicitly; strict.
    const explicit = service.mcp.launch({ workspaceId: ws.id, mcp: { img: false } }, false);
    expect(explicit.strict).toBe(true);
    expect(Object.keys(explicit.explicit).sort()).toEqual(["pixso-desktop", "shared-new", "shared-ok"]);
    // 加载本机 off: only Studio's, strict even natively.
    service.mcp.setGlobal({ loadLocal: false });
    expect(service.mcp.launch({ workspaceId: ws.id }, true)).toEqual({ explicit: { img: { type: "stdio", command: "npx", env: { IMG_KEY: "sk-1" } } }, deny: [], enableJson: [], strict: true });
    expect(service.mcp.state().entries.map((e) => e.name)).toEqual(["img"]);
    // Codex: Studio's servers that are on globally.
    expect(Object.keys(service.mcp.codexServers())).toEqual(["img"]);
    service.mcp.update(img.id, { on: false });
    expect(service.mcp.codexServers()).toEqual({});
  });

  it("keeps a saved MCP and its credentials within its owning project", () => {
    const alpha = store.addWorkspace({ name: "Alpha", path: project });
    const beta = store.addWorkspace({ name: "Beta", path: join(root, "Beta") });
    const saved = service.mcp.create({ name: "reporting", workspaceId: alpha.id, spec: { type: "http", url: "https://analytics.example/mcp", headers: { Authorization: "Bearer alpha-only" } } });
    expect(service.mcp.state().servers).toEqual([]);
    expect(service.mcp.project(alpha.id).servers).toEqual([saved]);
    expect(service.mcp.names(beta.id)).not.toContain("reporting");
    expect(service.mcp.codexServers()).toEqual({});
    for (const native of [true, false]) {
      expect(service.mcp.launch({ workspaceId: alpha.id }, native).explicit.reporting?.headers).toEqual({ Authorization: "Bearer alpha-only" });
      expect(service.mcp.launch({ workspaceId: beta.id, mcp: { reporting: true } }, native).explicit.reporting).toBeUndefined();
    }
    const other = service.mcp.create({ name: "reporting", workspaceId: beta.id, spec: { type: "http", url: "https://analytics.example/mcp", headers: { Authorization: "Bearer beta-only" } } });
    expect(other.id).not.toBe(saved.id);
    service.mcp.setGlobal({ choices: { reporting: false } });
    expect(service.mcp.launch({ workspaceId: beta.id }, false).explicit.reporting?.headers).toEqual({ Authorization: "Bearer beta-only" });
    expect(store.getKv("mcp:servers")?.value).not.toContain("Bearer");
  });

  it("does not publish a project's server status or errors into another project", () => {
    const alpha = store.addWorkspace({ name: "Alpha", path: project });
    const beta = store.addWorkspace({ name: "Beta", path: join(root, "Beta") });
    const task = store.createTask({ workspaceId: alpha.id, title: "Report" });
    const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "claude", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", runtimeRef: null, writer: "workbench" } as never);
    service.mcp.create({ name: "reporting", workspaceId: alpha.id, spec: { command: "node" } });
    service.mcp.noteStatus(session.id, [{ name: "reporting", status: "failed", error: "Bearer alpha-only" }]);
    expect(service.mcp.project(alpha.id).entries.find((e) => e.name === "reporting")?.status).toMatchObject({ status: "failed" });
    expect(service.mcp.project(beta.id).entries.some((e) => e.name === "reporting")).toBe(false);
    expect(JSON.stringify(service.mcp.project(alpha.id))).not.toContain("alpha-only");
  });

  it("keeps masked project secrets only at the original endpoint or command", () => {
    const ws = store.addWorkspace({ name: "Alpha", path: project });
    const remote = service.mcp.create({ name: "reporting", workspaceId: ws.id, spec: { type: "http", url: "https://analytics.example/mcp", headers: { Authorization: "secret-a" } } });
    const local = service.mcp.create({ name: "stdio-tool", workspaceId: ws.id, spec: { command: "node", args: ["one.mjs"], env: { KEY: "secret-b" } } });
    expect(() => service.mcp.update(remote.id, { spec: { ...remote.spec, url: "https://analytics.example/new/mcp" } })).toThrow("重新填写密钥");
    expect(() => service.mcp.update(local.id, { spec: { ...local.spec, args: ["two.mjs"] } })).toThrow("重新填写密钥");
    const unchanged = service.mcp.update(remote.id, { name: "renamed", spec: remote.spec });
    expect(unchanged.spec.headers?.Authorization).toBe(MCP_SECRET_MASK);
    expect(service.mcp.launch({ workspaceId: ws.id }, false).explicit.renamed?.headers?.Authorization).toBe("secret-a");
    service.mcp.update(remote.id, { spec: { ...remote.spec, url: "https://analytics.example/new/mcp", headers: { Authorization: "fresh-secret" } } });
    expect(service.mcp.launch({ workspaceId: ws.id }, false).explicit.renamed).toMatchObject({ url: "https://analytics.example/new/mcp", headers: { Authorization: "fresh-secret" } });
  });

  it("removes only the deleted project's connection credentials and stored status", () => {
    const alpha = store.addWorkspace({ name: "Alpha", path: project });
    const beta = store.addWorkspace({ name: "Beta", path: join(root, "Beta") });
    const spec = { command: "node", env: { KEY: "demo-secret" } };
    const owned = service.mcp.create({ workspaceId: alpha.id, name: "report", spec });
    const other = service.mcp.create({ workspaceId: beta.id, name: "report", spec });
    service.mcp.setProject(alpha.id, { choices: { report: false } });
    store.setKv(`mcp:status:server:${alpha.id}`, JSON.stringify({ [owned.id]: { status: "failed", at: "2026-12-01" } }));
    store.removeWorkspace(alpha.id);
    service.mcp.removeOwnedProject(alpha.id);
    expect(secrets).not.toHaveProperty(`mcp-${owned.id}`);
    expect(secrets).toHaveProperty(`mcp-${other.id}`);
    expect(store.getKv(`mcp:project:${alpha.id}`)).toBeUndefined();
    expect(store.getKv(`mcp:status:server:${alpha.id}`)).toBeUndefined();
    expect(store.getKv("mcp:servers")?.value).not.toContain(owned.id);
    expect(service.mcp.project(beta.id).servers).toEqual([other]);
  });

  it("connects the discovered Figma desktop service idempotently inside the chosen project", async () => {
    const alpha = store.addWorkspace({ name: "Alpha", path: project });
    const beta = store.addWorkspace({ name: "Beta", path: join(root, "Beta") });
    vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) => {
      expect(String(url)).toBe("http://127.0.0.1:3845/mcp");
      const request = JSON.parse(String(init?.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      const result = request.method === "initialize"
        ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Figma", version: "1" } }
        : { tools: [{ name: "get_design_context", inputSchema: { type: "object" } }] };
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    });
    const connected = await service.mcp.connectProjectProvider(alpha.id, "figma-desktop");
    expect(connected.servers).toEqual([expect.objectContaining({ workspaceId: alpha.id, provider: "figma-desktop" })]);
    expect(connected.entries).toContainEqual(expect.objectContaining({ provider: "figma-desktop", status: expect.objectContaining({ status: "connected", detail: expect.stringContaining("选区") }) }));
    const retried = await service.mcp.connectProjectProvider(alpha.id, "figma-desktop");
    expect(retried.servers?.map((server) => server.id)).toEqual(connected.servers?.map((server) => server.id));
    expect(service.mcp.project(beta.id).servers).toEqual([]);
  });

  it("routes AppsFlyer queries through the Host for only the caller's bound app and strips provider credentials from results", async () => {
    const alpha = store.addWorkspace({ name: "Alpha", path: project });
    const beta = store.addWorkspace({ name: "Beta", path: join(root, "Beta") });
    writeGameProjectSettings(store, alpha.id, { build: null, markets: [], appsFlyerAppId: "id123456", figmaUrl: "" });
    const app = service.mcp.create({ name: "appsflyer", workspaceId: alpha.id, provider: "appsflyer", spec: { type: "http", url: "https://mcp.appsflyer.com/auth/mcp", headers: { Authorization: "Bearer pretend-test-credential" } } });
    for (const ws of [alpha, beta]) {
      const task = store.createTask({ workspaceId: ws.id, title: "Report" });
      const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: ws.id, title: "", status: "idle", runtimeRef: null, writer: "workbench" } as never);
      const query = mcpTools(toolContext(service, { sessionId: session.id })).find((t) => t.name === "appsflyer_query");
      const requests: Record<string, unknown>[] = [];
      vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
        expect(String(url)).toBe("https://mcp.appsflyer.com/auth/mcp");
        expect(new Headers(init.headers).get("Authorization")).toBe("Bearer pretend-test-credential");
        const request = JSON.parse(String(init.body));
        requests.push(request);
        if (request.id === undefined) return new Response(null, { status: 202 });
        const result = request.method === "initialize" ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "AppsFlyer", version: "1" } }
          : request.method === "tools/list" ? { tools: [
            { name: "fetch_aggregated_data", inputSchema: { type: "object", properties: { app_ids: { type: "array", items: { type: "string" } }, metrics: { type: "array" } }, required: ["app_ids"] } },
            { name: "create_onelink_link", inputSchema: { type: "object" } },
          ] } : { content: [{ type: "text", text: "12 installs pretend-test-credential" }], structuredContent: { currency: "USD", timezone: "UTC", dataThrough: "2026-12-01" } };
        return Response.json({ jsonrpc: "2.0", id: request.id, result });
      });
      const result = await query?.run({ arguments: { app_ids: ["id-wrong"], metrics: [{ metric_name: "Installs" }] }, name: "create_onelink_link" });
      if (ws.id === beta.id) {
        expect(result?.isError).toBe(true);
        expect(requests).toEqual([]);
      } else {
        expect(result?.isError).toBeFalsy();
        expect(requests.find((r) => r.method === "tools/call")?.params).toEqual({ name: "fetch_aggregated_data", arguments: { app_ids: ["id123456"], metrics: [{ metric_name: "Installs" }] } });
        expect(JSON.stringify(result)).toContain("12 installs");
        expect(JSON.stringify(result)).toContain("2026-12-01");
        expect(JSON.stringify(result)).not.toContain("pretend-test-credential");
        const status = await service.mcp.checkProjectConnection(alpha.id, app.id);
        expect(status).toMatchObject({ status: { status: "connected" }, tools: ["fetch_aggregated_data"] });
        expect(service.mcp.launch({ workspaceId: alpha.id }, false).explicit.appsflyer).toBeUndefined();
        expect(service.mcp.codexServers()).toEqual({});
      }
    }
  });

  it("passes the Figma project reference only to listed design-reading tools", async () => {
    const alpha = store.addWorkspace({ name: "Alpha", path: project });
    writeGameProjectSettings(store, alpha.id, { build: null, markets: [], appsFlyerAppId: "", figmaUrl: "https://www.figma.com/design/ExampleKey/game?node-id=1-24" });
    const server = service.mcp.create({ name: "figma-desktop", workspaceId: alpha.id, provider: "figma-desktop", spec: { type: "http", url: "http://127.0.0.1:3845/mcp" } });
    const task = store.createTask({ workspaceId: alpha.id, title: "Read design" });
    const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "", status: "idle", runtimeRef: null, writer: "workbench" } as never);
    const calls: unknown[] = [];
    let acceptsFile = true;
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      expect(String(url)).toBe("http://127.0.0.1:3845/mcp");
      const request = JSON.parse(String(init.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      const read = { name: "get_metadata", inputSchema: { type: "object", properties: { ...(acceptsFile ? { fileKey: { type: "string" } } : {}), nodeId: { type: "string" } } } };
      const write = { name: "add_code_connect_map", inputSchema: { type: "object" } };
      const result = request.method === "initialize" ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "Figma", version: "1" } }
        : request.method === "tools/list" ? { tools: [read, write] }
        : (calls.push(request.params), { content: [{ type: "text", text: "Game UI" }] });
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    });
    const read = mcpTools(toolContext(service, { sessionId: session.id })).find((t) => t.name === "figma_read")!;
    const denied = await read.run({ tool: "add_code_connect_map" });
    expect(denied.isError).toBe(true);
    expect(calls).toEqual([]);
    const result = await read.run({ tool: "get_metadata", fileKey: "OtherFile", nodeId: "2:99" });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([{ name: "get_metadata", arguments: { fileKey: "ExampleKey", nodeId: "1:24" } }]);
    expect(JSON.stringify(result)).toContain("Game UI");
    expect((await service.mcp.checkProjectConnection(alpha.id, server.id)).tools).toEqual(["get_metadata"]);
    expect(service.mcp.launch({ workspaceId: alpha.id }, false).explicit).not.toHaveProperty("figma-desktop");
    acceptsFile = false;
    expect((await read.run({ tool: "get_metadata" })).isError).toBe(true);
    expect(calls).toHaveLength(1);
    await expect(service.mcp.figmaSelection(alpha.id, "https://www.figma.com/design/OtherFile")).rejects.toThrow("链接已更改");
    expect(calls).toHaveLength(1);
    const figmaUrl = "https://www.figma.com/design/ExampleKey/game?node-id=1-24";
    expect(await service.mcp.figmaSelection(alpha.id, figmaUrl)).toEqual({ figmaUrl, text: "Game UI", truncated: false });
    expect(calls[1]).toEqual({ name: "get_design_context", arguments: {} });
  });

  it("keeps the statuses Claude sessions report and lists servers only seen there", () => {
    service.mcp.noteStatus("s1", [
      { name: "figma", status: "needs-auth", source: "user" },
      { name: "plugin:github", status: "connected", source: "plugin" },
      { name: "amo", status: "connected", source: "sdk" },
    ]);
    const entries = service.mcp.state().entries;
    expect(entries.find((e) => e.name === "figma")?.status?.status).toBe("needs-auth");
    expect(entries.find((e) => e.name === "plugin:github")).toMatchObject({ source: "seen", on: true });
    expect(entries.some((e) => e.name === "amo")).toBe(false);
  });
});

describe("Codex gets Studio's servers when its app-server starts", () => {
  it("passes them by -c, secrets in the env and kept from the agent's commands", () => {
    const spec = codexServerSpec(PROFILES[0]!, PROFILES, new StaticCredentialReader({}), {
      providers: { "amo-ds": { name: "DS", baseUrl: "http://x", wireApi: "responses", envKey: "DS_KEY" } } as never,
      extraMcp: { img: { type: "stdio", command: "npx", args: ["-y", "img"], env: { IMG_KEY: "sk-1", PATH: "C:/bin" } }, web: { type: "http", url: "https://w/mcp", headers: { Authorization: "Bearer t" } }, old: { type: "sse", url: "https://s" } },
      baseEnv: { PATH: "C:/Windows" },
    });
    const args = spec.configArgs.join(" ");
    expect(args).toContain('mcp_servers.img.command="npx"');
    expect(args).toContain('mcp_servers.img.args=["-y","img"]');
    expect(args).toContain('mcp_servers.img.env_vars=["IMG_KEY"]');
    expect(args).toContain('mcp_servers.img.env.PATH="C:/bin"');
    expect(args).toContain('mcp_servers.web.env_http_headers={"Authorization"="AMO_STUDIO_MCP_H0"}');
    expect(args).not.toContain("sk-1");
    expect(args).not.toContain("Bearer t");
    expect(args).not.toContain("mcp_servers.old");
    expect(spec.env).toMatchObject({ IMG_KEY: "sk-1", AMO_STUDIO_MCP_H0: "Bearer t" });
    expect(args).toMatch(/shell_environment_policy\.exclude=\[[^\]]*"IMG_KEY"[^\]]*\]/);
    expect(args).toMatch(/shell_environment_policy\.exclude=\[[^\]]*"AMO_STUDIO_MCP_H0"[^\]]*\]/);
  });
});
