import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuildRun, GameProjectSettings, GameTableExport, GameTableReport, GameTableVersion, HarnessCommandState, ModelProfile, Session, Task, TerminalAttach, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostAlreadyRunningError, hostPaths, readHostInfo, startHost, type RunningHost, type StartHostOptions } from "./host-process.js";
import { FakeServers } from "./runtime/codex/fake-servers.test-support.js";
import { HostError, TERMINAL_TOKEN_ENV } from "./service.js";
import { MIGRATIONS } from "./store/migrations.js";
import { StoreTooNewError } from "./store/store.js";
import { RecordingTerminalLauncher } from "./terminal/launcher.js";

// Each test boots a fresh server, and the OS may hand out a port that a closed server just used. A pooled keep-alive
// socket to that old server would then fail ("fetch failed"), so test requests never reuse connections.
const fetch = (url: string, init: RequestInit = {}) => globalThis.fetch(url, { ...init, headers: { connection: "close", ...(init.headers as Record<string, string> | undefined) } });

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" }];

let root: string;
let dataDir: string;
let servers: FakeServers;
let launcher: RecordingTerminalLauncher;
const running: RunningHost[] = [];

async function boot(extra: Partial<StartHostOptions> = {}) {
  servers = new FakeServers(PROFILES);
  const host = await startHost({ dataDir, port: 0, profiles: PROFILES, servers: Object.assign(servers, { stopAll: () => servers.close() }), launcher, ...extra });
  running.push(host);
  return host;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-host-"));
  dataDir = join(root, "data");
  mkdirSync(join(root, "ws"));
  launcher = new RecordingTerminalLauncher();
});

afterEach(async () => {
  for (const h of running.splice(0)) await h.shutdown();
  removeTempDir(root);
});

async function call<T>(host: RunningHost, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${host.info.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  const data = (await res.json()) as T;
  if (res.status !== 200) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

describe("Durable thread commands", () => {
  async function thread(host: RunningHost) {
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
    return { ws, session, endpoint: `/api/workspaces/${ws.id}/threads/${session.id}/commands` };
  }

  it("commits admission while delivery is blocked, keeps its thread in order, and lets another thread deliver", async () => {
    const host = await boot();
    const { ws, session, endpoint } = await thread(host);
    const { session: other } = await call<{ session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
    const otherEndpoint = `/api/workspaces/${ws.id}/threads/${other.id}/commands`;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const delivered: string[] = [];
    const send = vi.spyOn(host.service.sessions, "sendMessage").mockImplementation(async (_sessionId, text) => {
      delivered.push(text);
      if (text === "slow") await hold;
      return { mode: "start" };
    });
    try {
      const slow = { commandId: "slow-effect", type: "thread.turn.start", text: "slow" };
      expect(await call<HarnessCommandState>(host, "POST", `${endpoint}/admit`, slow, AbortSignal.timeout(3500))).toMatchObject({ commandId: slow.commandId, status: "queued" });
      await expect.poll(() => delivered).toEqual(["slow"]);
      expect(await call(host, "GET", `${endpoint}/${slow.commandId}`)).toMatchObject({ status: "dispatching", sessionId: session.id });
      const next = { commandId: "next-effect", type: "thread.turn.start", text: "next" };
      expect(await call(host, "POST", `${endpoint}/admit`, next)).toMatchObject({ status: "queued" });
      expect(await call(host, "POST", `${endpoint}/admit`, slow)).toMatchObject({ status: "dispatching" });
      expect(await call(host, "POST", otherEndpoint, { commandId: "other-effect", type: "thread.turn.start", text: "other" })).toMatchObject({ status: "accepted" });
      expect(delivered).toEqual(["slow", "other"]);
      expect(await call(host, "GET", endpoint)).toEqual([
        expect.objectContaining({ commandId: "next-effect", status: "queued" }),
        expect.objectContaining({ commandId: "slow-effect", status: "dispatching" }),
      ]);
      await expect(call(host, "GET", `${otherEndpoint}/${slow.commandId}`)).rejects.toThrow(/404/);

      release();
      await expect.poll(() => call(host, "GET", `${endpoint}/${next.commandId}`)).toMatchObject({ status: "accepted", mode: "start" });
      expect(delivered).toEqual(["slow", "other", "next"]);
    } finally {
      release();
      send.mockRestore();
    }
  });

  it("returns the same persisted receipt for concurrent retries and dispatches the prompt once", async () => {
    const host = await boot();
    const { ws, session, endpoint } = await thread(host);
    const command = { commandId: "retryable", type: "thread.turn.start", text: "unique prompt" };
    const [first, second] = await Promise.all([call(host, "POST", endpoint, command), call(host, "POST", endpoint, command)]);
    expect(first).toMatchObject({ commandId: "retryable", workspaceId: ws.id, sessionId: session.id, provider: "codex", profileId: "p-ds", status: "accepted", mode: "start" });
    expect(second).toEqual(first);
    await expect.poll(() => host.service.store.listItems(session.id).filter((item) => item.type === "user" && item.text.includes("unique prompt"))).toMatchObject([{ harnessCommandId: "retryable" }]);
    expect(host.service.store.db.prepare("SELECT payload FROM harness_commands WHERE command_id = ?").get(command.commandId)).toMatchObject({ payload: null });
    await expect(call(host, "POST", endpoint, { ...command, text: "changed prompt" })).rejects.toThrow(/409/);

    await host.shutdown();
    const restarted = await boot();
    expect(await call(restarted, "POST", endpoint, command)).toEqual(first);
    expect(servers.fakes.size).toBe(0);
  });

  it("preserves only a known failed draft for scoped lookup after a Host restart", async () => {
    const host = await boot();
    const { endpoint } = await thread(host);
    const send = vi.spyOn(host.service.sessions, "sendMessage").mockImplementation(async (_sessionId, text) => {
      if (text === "known failed draft") throw new HostError("bad_request", "提交未通过检查");
      throw new Error("provider acknowledgment was lost");
    });
    try {
      expect(await call(host, "POST", endpoint, { commandId: "known-failure", type: "thread.turn.start", text: "known failed draft" })).toMatchObject({ status: "failed" });
      expect(await call(host, "POST", endpoint, { commandId: "ambiguous-failure", type: "thread.turn.start", text: "ambiguous draft" })).toMatchObject({ status: "uncertain" });
    } finally {
      send.mockRestore();
    }
    await host.shutdown();

    const restarted = await boot();
    const list = await call<HarnessCommandState[]>(restarted, "GET", endpoint);
    expect(list.map((command) => command.status)).toEqual(["uncertain", "failed"]);
    expect(list.every((command) => !Object.hasOwn(command, "draftText"))).toBe(true);
    expect(await call(restarted, "GET", `${endpoint}/known-failure`)).toMatchObject({ status: "failed", draftText: "known failed draft" });
    expect(await call(restarted, "GET", `${endpoint}/ambiguous-failure`)).not.toHaveProperty("draftText");
  });

  it("checks bearer authorization, exact project scope and archive state before returning a receipt", async () => {
    const host = await boot();
    const { ws, session, endpoint } = await thread(host);
    const otherPath = join(root, "other");
    mkdirSync(otherPath);
    const other = await call<Workspace>(host, "POST", "/api/workspaces", { path: otherPath });
    const command = { commandId: "scoped", type: "thread.turn.interrupt" };
    const res = await fetch(`${host.info.url}${endpoint}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
    expect(res.status).toBe(401);
    expect(await call(host, "POST", endpoint, command)).toMatchObject({ status: "accepted" });
    await expect(call(host, "POST", `/api/workspaces/${other.id}/threads/${session.id}/commands`, command)).rejects.toThrow(/404/);
    await call(host, "POST", `/api/workspaces/${ws.id}/archive`);
    await expect(call(host, "POST", endpoint, command)).rejects.toThrow(/409/);
  });

  it("recovers commands queued before dispatch and refuses to resend a command whose dispatch outcome is unknown", async () => {
    const first = await boot();
    const { ws, session, endpoint } = await thread(first);
    const pending = { commandId: "safe-to-recover", type: "thread.turn.interrupt" };
    const inFlight = { commandId: "unknown-outcome", type: "thread.turn.start", text: "possibly delivered" };
    const seed = first.service.store.db.prepare("INSERT INTO harness_commands (command_id, command_type, workspace_id, session_id, provider, profile_id, fingerprint, status, payload) VALUES (?, ?, ?, ?, 'codex', 'p-ds', ?, ?, ?)");
    for (const [command, status] of [[pending, "queued"], [inFlight, "dispatching"]] as const) {
      const payload = JSON.stringify(command);
      seed.run(command.commandId, command.type, ws.id, session.id, createHash("sha256").update(payload).digest("hex"), status, payload);
    }
    await first.shutdown();

    const restarted = await boot();
    await expect.poll(() => restarted.service.store.db.prepare("SELECT status FROM harness_commands WHERE command_id = ?").get(pending.commandId)).toMatchObject({ status: "accepted" });
    expect(await call(restarted, "POST", endpoint, inFlight)).toMatchObject({ status: "uncertain" });
    expect(servers.fakes.size).toBe(0);
  });
});

describe("Game project workbench", () => {
  it("blocks regular Host shutdown while builds are running or queued", async () => {
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const config = {
      command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: ".", outputDir: "out", target: "test", market: "", env: {},
    };
    host.service.projects.gameBuilds.start(ws, config);
    host.service.projects.gameBuilds.start(ws, config);
    const response = await fetch(`${host.info.url}/api/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ running: 2, error: { message: expect.stringContaining("2 项构建") } });
  });

  it("keeps settings, Android artifacts and approved table versions with their project", async () => {
    const host = await boot();
    const alphaRoot = join(root, "ws");
    const betaRoot = join(root, "beta");
    mkdirSync(betaRoot);
    const alpha = await call<Workspace>(host, "POST", "/api/workspaces", { path: alphaRoot });
    const beta = await call<Workspace>(host, "POST", "/api/workspaces", { path: betaRoot });
    const a = `/api/workspaces/${alpha.id}/game`;
    const b = `/api/workspaces/${beta.id}/game`;

    const settings: GameProjectSettings = {
      build: null,
      artifactOutputDir: "artifacts",
      markets: [{ id: "BR", locale: "pt-BR", fallbackLocale: "en", currency: "BRL", timezone: "America/Sao_Paulo" }],
      appsFlyerAppId: "com.example.alpha",
      figmaUrl: "https://www.figma.com/design/alpha",
    };
    expect(await call(host, "PUT", a, settings)).toEqual(settings);
    expect(await call(host, "GET", a)).toEqual(settings);
    expect(await call(host, "GET", b)).toEqual({ build: null, artifactOutputDir: "Builds/Android", markets: [], appsFlyerAppId: "", figmaUrl: "" });

    writeFileSync(join(alphaRoot, "game.apk"), "mock APK");
    const run = await call<BuildRun>(host, "POST", `${a}/artifacts`, { path: "game.apk", target: "Android", market: "BR", outputDir: "artifacts" });
    await expect.poll(() => call<BuildRun[]>(host, "GET", `${a}/builds`)).toMatchObject([{ id: run.id, status: "succeeded", market: "BR" }]);
    expect(readFileSync(join(run.outputDir, "game.apk"), "utf8")).toBe("mock APK");
    expect(await call(host, "GET", `${b}/builds`)).toEqual([]);
    await expect(call(host, "GET", `${b}/builds/${run.id}/log`)).rejects.toThrow(/404/);

    writeFileSync(join(alphaRoot, "balance.csv"), "id,reward\nlevel1,2\n");
    writeFileSync(join(alphaRoot, "candidate.csv"), "id,reward\nlevel1,3\n");
    const request = { kind: "balance", source: "balance.csv", candidate: "candidate.csv", rules: [{ field: "reward", min: 0, max: 10 }] };
    const report = await call<GameTableReport>(host, "POST", `${a}/tables/preview`, request);
    expect(report.changes).toMatchObject([{ row: "level1", kind: "changed", fields: [{ field: "reward" }] }]);
    const candidate = await call<GameTableExport>(host, "POST", `${a}/tables/export`, { request, revision: report.revision });
    expect(readFileSync(candidate.backupPath, "utf8")).toBe(readFileSync(join(alphaRoot, "balance.csv"), "utf8"));
    expect(await call<GameTableVersion[]>(host, "GET", `${a}/tables/versions`)).toMatchObject([{ id: candidate.id, revision: report.revision }]);
    expect(await call(host, "GET", `${b}/tables/versions`)).toEqual([]);
  });
});

describe("Host process", () => {
  it("writes host.json and a token, and refuses a second instance on the same data dir", async () => {
    const host = await boot();
    expect(readHostInfo(dataDir)).toMatchObject({ url: host.info.url, pid: process.pid });
    expect(readFileSync(hostPaths(dataDir).token, "utf8").trim()).toBe(host.token);
    // The lock belongs to this live process, so another start must fail rather than share the database.
    await expect(startHost({ dataDir, port: 0, profiles: PROFILES, servers: new FakeServers(PROFILES), launcher })).rejects.toBeInstanceOf(HostAlreadyRunningError);
  });

  it("releases the lock on shutdown and keeps the token across restarts", async () => {
    const first = await boot();
    const token = first.token;
    await first.shutdown();
    running.splice(running.indexOf(first), 1);
    expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    expect(readHostInfo(dataDir)).toBeNull();
    const second = await boot();
    expect(second.token).toBe(token);
  });

  it("does not start on data a newer Studio migrated, and leaves the data dir free (2026-10-28)", async () => {
    const first = await boot();
    first.service.store.db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(MIGRATIONS.length + 1, "2026-10-28T00:00:00.000Z");
    await first.shutdown();
    running.splice(running.indexOf(first), 1);
    await expect(startHost({ dataDir, port: 0, profiles: PROFILES, servers: new FakeServers(PROFILES), launcher })).rejects.toBeInstanceOf(StoreTooNewError);
    expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    expect(readHostInfo(dataDir)).toBeNull();
  });

  it("answers /api/health without the token, with the number of sessions at work and nothing else (2026-10-28)", async () => {
    const host = await boot();
    const health = async () => (await (await fetch(`${host.info.url}/api/health`)).json()) as Record<string, unknown>;
    expect(await health()).toEqual({ ok: true, pid: process.pid, running: 0, version: "dev" });
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
    expect(await health()).toEqual({ ok: true, pid: process.pid, running: 0, version: "dev" });
    // Counted as the board's 进行中 counts them (sessionMoving): running, or waiting for the person mid-turn.
    host.service.store.updateSession(session.id, { status: "running" });
    expect(await health()).toEqual({ ok: true, pid: process.pid, running: 1, version: "dev" });
    host.service.store.updateSession(session.id, { status: "awaiting-approval" });
    expect((await health()).running).toBe(1);
    host.service.store.updateSession(session.id, { status: "idle" });
    expect((await health()).running).toBe(0);
  });

  it("/api/health says the version of the Studio that started the Host (2026-10-29)", async () => {
    const host = await boot({ version: "0.9.4" });
    const res = await fetch(`${host.info.url}/api/health`);
    expect(await res.json()).toEqual({ ok: true, pid: process.pid, running: 0, version: "0.9.4" });
  });

  it("POST /api/shutdown needs the token, refuses while sessions are at work unless told to interrupt them, then stops the Host and marks why (2026-10-29)", async () => {
    let exited = 0;
    const host = await boot({ exit: () => exited++ });
    const shutdown = (body: unknown, token: string | null = host.token) =>
      fetch(`${host.info.url}/api/shutdown`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    // Never without the token (POST is never open), not even with nothing at work.
    expect((await shutdown({}, null)).status).toBe(401);
    expect((await shutdown({}, "wrong")).status).toBe(401);
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { workspaceId: ws.id, firstSession: { profileId: "p-ds" } });
    host.service.store.updateSession(session.id, { status: "running" });
    // A session at work: refused, with how many, and the Host goes on.
    const refused = await shutdown({});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ ok: false, running: 1 });
    expect((await shutdown({ interrupt: "yes" })).status).toBe(409);
    await new Promise((r) => setTimeout(r, 200));
    expect(exited).toBe(0);
    expect(existsSync(hostPaths(dataDir).exit)).toBe(false);
    expect(((await (await fetch(`${host.info.url}/api/health`)).json()) as { ok: boolean }).ok).toBe(true);
    // Told to interrupt it: accepted, then the Host stops — the mark, host.json and the lock gone, exit called.
    const accepted = await shutdown({ interrupt: true });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, running: 1 });
    await expect.poll(() => exited, { timeout: 5000 }).toBe(1);
    expect(JSON.parse(readFileSync(hostPaths(dataDir).exit, "utf8"))).toMatchObject({ pid: process.pid, reason: "shutdown" });
    expect(readHostInfo(dataDir)).toBeNull();
    expect(existsSync(hostPaths(dataDir).lock)).toBe(false);
    await expect(fetch(`${host.info.url}/api/health`)).rejects.toThrow();
    running.splice(running.indexOf(host), 1);
    // The next Host clears the mark: it has not been asked to stop.
    await boot();
    expect(existsSync(hostPaths(dataDir).exit)).toBe(false);
  });

  it("POST /api/shutdown with nothing at work stops the Host without asking to interrupt (2026-10-29)", async () => {
    let exited = 0;
    const host = await boot({ exit: () => exited++ });
    expect(await call(host, "POST", "/api/shutdown", {})).toEqual({ ok: true, running: 0 });
    await expect.poll(() => exited, { timeout: 5000 }).toBe(1);
    expect(readHostInfo(dataDir)).toBeNull();
    running.splice(running.indexOf(host), 1);
  });

  it("clears a stale lock left by a dead process", async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(hostPaths(dataDir).lock, "999999");
    const host = await boot();
    expect(readFileSync(hostPaths(dataDir).lock, "utf8")).toBe(String(process.pid));
    expect(host.info.pid).toBe(process.pid);
  });
});

describe("terminal attach", () => {
  async function session(host: RunningHost) {
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    return call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", {
      workspaceId: ws.id,
      firstSession: { profileId: "p-ds", text: "seed" },
    });
  }

  it("returns the remote command without the token and launches only on request", async () => {
    const host = await boot();
    const { session: s } = await session(host);
    const dry = await call<TerminalAttach>(host, "POST", `/api/sessions/${s.id}/terminal`, { launch: false });
    const fake = servers.fakes.get("p-ds")!;
    expect(dry).toEqual({
      command: `codex --remote ${fake.url} --remote-auth-token-env ${TERMINAL_TOKEN_ENV} resume ${s.runtimeRef}`,
      envVar: TERMINAL_TOKEN_ENV,
      launched: false,
    });
    expect(dry.command).not.toContain(fake.token);
    expect(launcher.launches).toHaveLength(0);

    const launched = await call<TerminalAttach>(host, "POST", `/api/sessions/${s.id}/terminal`, { launch: true });
    expect(launched.launched).toBe(true);
    expect(launcher.launches).toHaveLength(1);
    expect(launcher.launches[0]).toMatchObject({ command: dry.command, cwd: join(root, "ws"), env: { [TERMINAL_TOKEN_ENV]: fake.token } });
    expect(host.service.store.getSession(s.id)!.writer).toBe("terminal-shared");

    // Codex sharing keeps the workbench writable; reclaim just records that the terminal is gone.
    expect(await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "still writable" })).toMatchObject({ mode: expect.any(String) });
    expect((await call<Session>(host, "POST", `/api/sessions/${s.id}/reclaim`)).writer).toBe("workbench");
  });

  it("refuses to attach an archived session", async () => {
    const host = await boot();
    const { session: s } = await session(host);
    await call(host, "POST", `/api/sessions/${s.id}/archive`);
    const res = await fetch(`${host.info.url}/api/sessions/${s.id}/terminal`, {
      method: "POST",
      headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
      body: JSON.stringify({ launch: true }),
    });
    expect(res.status).toBe(409);
    expect(launcher.launches).toHaveLength(0);
  });
});
