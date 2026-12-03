import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeAppServer, type FakeAppServerOptions } from "@amo-studio/testkit";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { BUILTIN_PROFILES } from "../../runtime/profiles.js";
import { RuntimeRouter } from "../../runtime/runtime.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { startHostServer, type HostServer } from "../../http/server.js";

const profiles = BUILTIN_PROFILES.filter((p) => p.id === "codex-default");
const accountPath = "/api/codex/account";
const token = "test-host-token";
let store: Store;
let servers: FakeServers;
let http: HostServer;

beforeEach(async () => {
  store = new Store(":memory:");
  servers = new FakeServers(profiles);
  const runtime = new RuntimeRouter(store, profiles, { codex: new CodexRuntime({ store, servers, profiles }) });
  http = await startHostServer({ service: new HostService(store, runtime, profiles), token, allowedOrigins: [] });
});

afterEach(async () => {
  await http.close();
  await servers.close();
  store.close();
});

async function fixture(options: FakeAppServerOptions = { account: null }) {
  const app = await startFakeAppServer(options);
  servers.fakes.set("codex-default", app);
  return app;
}

async function account(method: "GET" | "POST" | "DELETE") {
  const response = await fetch(http.url + accountPath + (method === "GET" ? "" : "/login"), {
    method,
    headers: { authorization: `Bearer ${token}`, connection: "close" },
  });
  expect(response.status).toBe(200);
  return response.json();
}

it("starts one ChatGPT login for concurrent clicks and reports completion without account data", async () => {
  const app = await fixture();
  expect(await account("GET")).toEqual({ status: "signed_out" });
  const waiting = { status: "waiting", method: "chatgpt", authorizationUrl: "https://auth.openai.com/oauth/authorize?state=fixture" };
  expect(await Promise.all([account("POST"), account("POST")])).toEqual([waiting, waiting]);
  expect(await account("GET")).toEqual(waiting);
  expect(app.calls.filter((c) => c.method === "account/login/start")).toEqual([{ method: "account/login/start", params: { type: "chatgpt" } }]);
  app.completeAccountLogin(true);
  await expect.poll(() => account("GET")).toEqual({ status: "connected", method: "chatgpt" });
  expect(app.calls.filter((c) => c.method === "account/read").every((c) => JSON.stringify(c.params) === '{"refreshToken":false}')).toBe(true);
});

it("cancels this attempt, hides provider errors, and can start again", async () => {
  const app = await fixture();
  expect(await account("POST")).toMatchObject({ status: "waiting" });
  expect(await account("DELETE")).toEqual({ status: "signed_out" });
  expect(app.calls.filter((c) => c.method === "account/login/cancel")).toHaveLength(1);
  expect(await account("POST")).toMatchObject({ status: "waiting" });
  app.completeAccountLogin(false, "fixture private error");
  await expect.poll(() => account("GET")).toEqual({ status: "error", message: "Codex 登录未完成，请重新登录。" });
  expect(await account("POST")).toMatchObject({ status: "waiting" });
});

it("rejects lookalike authorization URLs and preserves an existing API key login", async () => {
  const app = await fixture({ account: "apiKey", accountLoginUrl: "https://auth.openai.com.attacker.example/oauth/authorize" });
  expect(await account("GET")).toEqual({ status: "connected", method: "apiKey" });
  expect(await account("POST")).toEqual({ status: "error", message: "Codex 未提供有效的官方登录地址。" });
  expect(app.calls.filter((c) => c.method === "account/login/cancel")).toHaveLength(1);
  expect(await account("GET")).toEqual({ status: "connected", method: "apiKey" });
});

it("can restart an existing ChatGPT login and leaves it connected if the new attempt is canceled", async () => {
  await fixture({ account: "chatgpt" });
  expect(await account("GET")).toEqual({ status: "connected", method: "chatgpt" });
  expect(await account("POST")).toMatchObject({ status: "waiting" });
  expect(await account("DELETE")).toEqual({ status: "connected", method: "chatgpt" });
});

it("does not start ChatGPT login when the configured provider manages its own authentication", async () => {
  const app = await fixture({ account: "managed" });
  for (const method of ["GET", "POST"] as const) {
    expect(await account(method)).toEqual({ status: "connected", method: "managed" });
  }
  expect(app.calls.some((c) => c.method === "account/login/start")).toBe(false);
});
