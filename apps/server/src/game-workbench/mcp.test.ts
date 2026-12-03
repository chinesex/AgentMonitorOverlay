import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as Mcp from "./mcp.ts";

const layerTest = Mcp.layer.pipe(
  Layer.provide(
    ServerSecretStore.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-game-mcp-test-" })),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const tool = (name: string, keys: string[], readOnly = false) => ({
  name,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(keys.map((key) => [key, {}])),
  },
  annotations: { readOnlyHint: readOnly },
});

function mockServer(tools: ReadonlyArray<ReturnType<typeof tool>>, version = "2025-11-25") {
  const calls: Array<{
    url: string;
    redirect: RequestInit["redirect"];
    authorization: string | null;
    args: unknown;
    protocol: string | null;
  }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    const request = JSON.parse(String(init?.body)) as {
      id?: string | number;
      method: string;
      params?: { arguments?: unknown };
    };
    if (request.id === undefined) return new Response(null, { status: 202 });
    const headers = new Headers(init?.headers);
    if (request.method === "tools/call") {
      calls.push({
        url: input instanceof Request ? input.url : input.toString(),
        args: request.params?.arguments,
        redirect: init?.redirect,
        authorization: headers.get("Authorization"),
        protocol: headers.get("Mcp-Protocol-Version"),
      });
    }
    const result =
      request.method === "initialize"
        ? {
            protocolVersion: version,
            serverInfo: { name: "test", version: "1" },
            capabilities: { tools: {} },
          }
        : request.method === "tools/list"
          ? { tools }
          : {
              content: [{ type: "text", text: "Provider report" }],
              structuredContent: { installs: 3, currency: "USD", timezone: "UTC" },
            };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
  return { fetch, calls };
}

it.layer(layerTest)("project MCP", (it) => {
  it.effect("isolates saved configs and credentials by project and destination", () =>
    Effect.gen(function* () {
      const mcp = yield* Mcp.GameWorkbenchMcp;
      const first = yield* mcp.save("one", {
        name: "Custom",
        kind: "custom",
        transport: { type: "http", url: "https://first.example/mcp" },
        bearerToken: "only-for-first",
      });
      expect(first.hasCredential).toBe(true);
      expect(first).not.toHaveProperty("bearerToken");
      expect(yield* mcp.list("two")).toEqual([]);
      expect(yield* mcp.get("two", first.id).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
      });
      expect((yield* mcp.save("one", { ...first, name: "Renamed" })).hasCredential).toBe(true);
      expect(
        (yield* mcp.save("one", {
          ...first,
          transport: { type: "http", url: "https://second.example/mcp" },
        })).hasCredential,
      ).toBe(false);
      yield* mcp.remove("two", first.id);
      expect(yield* mcp.list("one")).toHaveLength(1);
      yield* mcp.remove("one", first.id);
      expect(yield* mcp.list("one")).toEqual([]);
    }),
  );

  it.effect("negotiates a legacy AppsFlyer MCP server and pins the App ID, URL and bearer", () => {
    const server = mockServer(
      [
        tool("fetch_aggregated_data", ["app_ids", "metrics", "currency", "timezone"]),
        tool("mutate", [], true),
      ],
      "2025-06-18",
    );
    return Effect.gen(function* () {
      const mcp = yield* Mcp.GameWorkbenchMcp;
      const connection = yield* mcp.save("apps", { name: "AppsFlyer", kind: "appsflyer" });
      expect(yield* mcp.discover("apps", connection.id)).toMatchObject({ status: "needs-auth" });
      yield* mcp.save("apps", {
        ...connection,
        transport: { type: "http", url: "https://different.example/mcp" },
        binding: { appId: "com.example.game" },
        bearerToken: "example-token",
      });
      expect(yield* mcp.discover("apps", connection.id)).toMatchObject({
        status: "connected",
        tools: [
          { name: "fetch_aggregated_data", readOnly: true },
          { name: "mutate", readOnly: false },
        ],
      });
      expect(
        yield* mcp.read("apps", connection.id, { tool: "mutate" }).pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" });
      const result = yield* mcp.read("apps", connection.id, {
        tool: "fetch_aggregated_data",
        arguments: {
          app_ids: ["com.other.game"],
          metrics: ["installs"],
          currency: "USD",
          timezone: "UTC",
        },
      });
      expect(Date.parse(result.retrievedAt)).not.toBeNaN();
      expect(result.data).toEqual({
        content: [{ type: "text", text: "Provider report" }],
        structuredContent: { installs: 3, currency: "USD", timezone: "UTC" },
      });
      expect(server.calls).toEqual([
        {
          url: "https://mcp.appsflyer.com/auth/mcp",
          redirect: "error",
          authorization: "Bearer example-token",
          protocol: "2025-06-18",
          args: {
            app_ids: ["com.example.game"],
            metrics: ["installs"],
            currency: "USD",
            timezone: "UTC",
          },
        },
      ]);
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, server.fetch));
  });

  it.effect("denies unscoped Figma desktop reads and applies the linked file and node", () => {
    const server = mockServer([
      tool("get_design_context", ["nodeId"], true),
      tool("get_metadata", ["fileKey", "nodeId"], true),
    ]);
    return Effect.gen(function* () {
      const mcp = yield* Mcp.GameWorkbenchMcp;
      const connection = yield* mcp.save("design", {
        name: "Figma Desktop",
        kind: "figma-desktop",
        binding: { figmaUrl: "https://www.figma.com/design/abc123/Example?node-id=3-42" },
      });
      expect(
        yield* mcp
          .read("design", connection.id, { tool: "get_design_context" })
          .pipe(Effect.result),
      ).toMatchObject({ _tag: "Failure" });
      expect(server.calls).toHaveLength(0);
      yield* mcp.read("design", connection.id, {
        tool: "get_metadata",
        arguments: { fileKey: "other", nodeId: "8:21" },
      });
      expect(server.calls).toMatchObject([
        {
          url: "http://127.0.0.1:3845/mcp",
          authorization: null,
          args: { fileKey: "abc123", nodeId: "3:42" },
        },
      ]);
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, server.fetch));
  });

  it.effect(
    "requires the read-only declaration for custom tools and terminal access for stdio",
    () => {
      const server = mockServer([tool("inspect", [], true), tool("mutate", [])]);
      return Effect.gen(function* () {
        const mcp = yield* Mcp.GameWorkbenchMcp;
        const connection = yield* mcp.save("custom", {
          name: "Custom",
          kind: "custom",
          transport: { type: "http", url: "https://tools.example/mcp" },
        });
        expect(
          yield* mcp.read("custom", connection.id, { tool: "mutate" }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure" });
        yield* mcp.read("custom", connection.id, { tool: "inspect" });
        expect(server.calls).toHaveLength(1);
        const input = {
          ...connection,
          transport: { type: "stdio" as const, command: process.execPath },
        };
        expect(yield* mcp.save("custom", input).pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
        });
        yield* mcp.save("custom", input, { allowStdio: true });
        expect(
          yield* mcp
            .save("custom", { id: connection.id, name: "Retain", kind: "custom" })
            .pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure" });
        expect(yield* mcp.discover("custom", connection.id).pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
          failure: { detail: expect.stringContaining("Terminal access") },
        });
        expect(
          yield* mcp.read("custom", connection.id, { tool: "inspect" }).pipe(Effect.result),
        ).toMatchObject({ _tag: "Failure" });
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, server.fetch));
    },
  );

  it.effect(
    "uses an approved installed stdio executable without inheriting server credentials",
    () =>
      Effect.gen(function* () {
        const mcp = yield* Mcp.GameWorkbenchMcp;
        const fixture = `
        const lines = require('node:readline').createInterface({ input: process.stdin });
        lines.on('line', (line) => {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) return;
          const result = method === 'initialize'
            ? { protocolVersion: params.protocolVersion, serverInfo: { name: 'stdio', version: '1' }, capabilities: { tools: {} } }
            : method === 'tools/list'
              ? { tools: [{ name: 'inspect', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] }
              : { content: [], structuredContent: { hasPath: typeof process.env.PATH === 'string' } };
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        });
      `;
        const access = { allowStdio: true };
        const connection = yield* mcp.save(
          "stdio",
          {
            name: "Local fixture",
            kind: "custom",
            transport: { type: "stdio", command: process.execPath, args: ["-e", fixture] },
          },
          access,
        );
        expect(yield* mcp.read("stdio", connection.id, { tool: "inspect" }, access)).toMatchObject({
          data: { content: [], structuredContent: { hasPath: false } },
        });
      }),
  );
});
