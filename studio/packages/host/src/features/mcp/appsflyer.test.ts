import { afterEach, expect, it, vi } from "vitest";
import { APPSFLYER_URL, appsFlyerApps, appsFlyerFailure } from "./appsflyer.js";

const token = "fixture-appsflyer-token";
const authorization = `Bearer ${token}`;
const getAppsTool = { name: "get_apps", inputSchema: { type: "object" } };

afterEach(() => vi.unstubAllGlobals());

function provider(result: Record<string, unknown>, tools = [getAppsTool], paged = false) {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    expect(String(url)).toBe(APPSFLYER_URL);
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Authorization")).toBe(authorization);
    const request = JSON.parse(String(init.body));
    calls.push(request);
    if (request.id === undefined) return new Response(null, { status: 202 });
    const reply = request.method === "initialize"
      ? { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "AppsFlyer", version: "1" } }
      : request.method === "tools/list" ? (paged && !request.params?.cursor ? { tools: [], nextCursor: "tools-page-2" } : { tools })
      : result;
    return Response.json({ jsonrpc: "2.0", id: request.id, result: reply });
  });
  return calls;
}

it("returns only safe discovery fields from permitted apps, dropping duplicates, transfers and token echoes", async () => {
  const calls = provider({
    content: [],
    structuredContent: {
      pinned_apps: [
        { app_id: "id12345", app_name: "纵横", platform: "iOS", access_token: token },
        { app_id: token, app_name: "secret in ID" },
        { app_id: "id98765", app_name: `secret ${token}` },
        { app_id: "id98766", app_name: "safe name", platform: token },
        { app_id: "../123", app_name: "bad ID" },
      ],
      unpinned_apps: [
        { appId: "id12345", name: "Duplicate" },
        { appId: "com.example.game", name: "游戏", platform: "Android" },
      ],
      transfer_requests: [{ app_id: "id2244", name: "Waiting for transfer" }],
    },
  }, [getAppsTool, { name: "create_onelink_link", inputSchema: { type: "object" } }]);
  expect(await appsFlyerApps(authorization)).toEqual([
    { id: "id12345", name: "纵横", platform: "iOS" },
    { id: "id98766", name: "safe name" },
    { id: "com.example.game", name: "游戏", platform: "Android" },
  ]);
  expect(calls.filter((call) => call.method === "tools/call").map((call) => call.params)).toEqual([{ name: "get_apps", arguments: {} }]);
});

it("reads a JSON text envelope, caps the apps, and ignores an undocumented cursor", async () => {
  const apps = Array.from({ length: 600 }, (_, i) => ({ id: `id${i}`, name: `Game ${i}` }));
  const calls = provider({ content: [{ type: "text", text: JSON.stringify({ data: { apps, next_cursor: "ignored" } }) }] });
  const entries = await appsFlyerApps(authorization);
  expect(entries).toHaveLength(500);
  expect(entries[0]).toEqual({ id: "id0", name: "Game 0" });
  expect(calls.filter((call) => call.method === "tools/call")).toHaveLength(1);
});

it("does not invoke unlisted tools or guess required tool inputs", async () => {
  for (const tools of [[], [{ ...getAppsTool, inputSchema: { type: "object", required: ["account_id"] } }]]) {
    const calls = provider({ content: [] }, tools);
    await expect(appsFlyerApps(authorization)).rejects.toThrow(/应用列表/);
    expect(calls.some((call) => call.method === "tools/call")).toBe(false);
  }
});

it("follows a standard tool-list cursor and can return a genuinely empty app list", async () => {
  const calls = provider({ content: [], structuredContent: { pinnedApps: [], unpinnedApps: [] } }, [getAppsTool], true);
  expect(await appsFlyerApps(authorization)).toEqual([]);
  expect(calls.filter((call) => call.method === "tools/list").map((call) => call.params?.cursor)).toEqual([undefined, "tools-page-2"]);
});

it("reports provider errors and unknown shapes without forwarding their contents", async () => {
  for (const result of [
    { isError: true, content: [{ type: "text", text: token }] },
    { content: [], structuredContent: { users: [{ id: "id123", name: token }] } },
  ]) {
    provider(result);
    await expect(appsFlyerApps(authorization)).rejects.toThrow(/应用列表/);
    await expect(appsFlyerApps(authorization)).rejects.not.toThrow(token);
  }
});

it("treats unauthorized HTTP responses as an auth failure without exposing the response body", async () => {
  vi.stubGlobal("fetch", async () => new Response(token, { status: 403 }));
  const failure = await appsFlyerApps(authorization).catch(appsFlyerFailure);
  expect(failure).toMatchObject({ status: "needs-auth" });
  expect(JSON.stringify(failure)).not.toContain(token);
});
