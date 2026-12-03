import {
  GameMcpConnection,
  type GameMcpDiscovery,
  type GameMcpResult,
  type GameMcpSettingsInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Struct from "effect/Struct";
import * as McpClient from "effect/ai/McpClient";
import type { McpClientError } from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import { UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE, type Tool } from "effect/ai/McpSchema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { HttpClient } from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const Config = GameMcpConnection.mapFields(Struct.omit(["hasCredential"]));
const StoredConnection = Schema.Struct({
  config: Config,
  bearerToken: Schema.optionalKey(Schema.String),
});
const StoredConnections = Schema.fromJsonString(Schema.Array(StoredConnection));
const decodeConnections = Schema.decodeEffect(StoredConnections);
const encodeConnections = Schema.encodeEffect(StoredConnections);

type Config = typeof Config.Type;
type Transport = Config["transport"];
type StoredConnection = typeof StoredConnection.Type;
interface McpReadInput {
  readonly tool: string;
  readonly arguments?: Readonly<Record<string, unknown>> | undefined;
}
interface Permissions {
  readonly allowStdio: boolean;
}

export class GameWorkbenchMcpError extends Schema.TaggedError<
  GameWorkbenchMcpError,
  { readonly brand: unique symbol }
>()("GameWorkbenchMcpError", { detail: Schema.String }) {
  override get message(): string {
    return this.detail;
  }
}

export class GameWorkbenchMcp extends Context.Service<
  GameWorkbenchMcp,
  {
    readonly list: (
      projectId: string,
    ) => Effect.Effect<ReadonlyArray<GameMcpConnection>, GameWorkbenchMcpError>;
    readonly get: (
      projectId: string,
      id: string,
    ) => Effect.Effect<GameMcpConnection, GameWorkbenchMcpError>;
    readonly save: (
      projectId: string,
      input: GameMcpSettingsInput,
      permissions?: Permissions,
    ) => Effect.Effect<GameMcpConnection, GameWorkbenchMcpError>;
    readonly remove: (projectId: string, id: string) => Effect.Effect<void, GameWorkbenchMcpError>;
    readonly discover: (
      projectId: string,
      id: string,
      permissions?: Permissions,
    ) => Effect.Effect<GameMcpDiscovery, GameWorkbenchMcpError>;
    readonly read: (
      projectId: string,
      id: string,
      input: McpReadInput,
      permissions?: Permissions,
    ) => Effect.Effect<GameMcpResult, GameWorkbenchMcpError>;
  }
>()("t3/game-workbench/mcp/GameWorkbenchMcp") {}

const presetUrls = {
  "figma-desktop": "http://127.0.0.1:3845/mcp",
  figma: "https://mcp.figma.com/mcp",
  appsflyer: "https://mcp.appsflyer.com/auth/mcp",
};
const figmaReads = new Set([
  "get_metadata",
  "get_design_context",
  "get_variable_defs",
  "get_code_connect_map",
  "get_screenshot",
]);
const appsFlyerAggregateArguments = new Set([
  "start_date",
  "end_date",
  "startDate",
  "endDate",
  "date_from",
  "date_to",
  "from_date",
  "to_date",
  "date_range",
  "time_range",
  "metrics",
  "dimensions",
  "group_by",
  "groupBy",
  "groupings",
  "filters",
  "timezone",
  "time_zone",
  "currency",
  "limit",
  "sort_by",
  "sort_order",
]);
const appsFlyerAppKeys = ["app_id", "app_ids", "appId", "appIds"];
const error = (detail: string) => new GameWorkbenchMcpError({ detail });
const noStdio: Permissions = { allowStdio: false };
const toolsClientOptions = {
  name: "T3 Game Workbench",
  version: "1.0.0",
  timeout: "10 seconds",
  discoveryLimits: { maxPages: 8, maxItems: 200 },
  maxMessageBytes: "4 MiB",
} as const;
// The client runtime handles legacy negotiation through the same stateful adapter.
// Its public option currently narrows the protocol union to the newest revisions.
const legacyProtocols = [
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
] as unknown as ReadonlyArray<McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>>;

const publicConfig = ({ config, bearerToken }: StoredConnection): GameMcpConnection => ({
  ...config,
  hasCredential: bearerToken !== undefined,
});
const missingCredential = (kind: Config["kind"]): string | undefined => {
  if (kind === "appsflyer") return "Add an AppsFlyer MCP Token from its Security Center.";
  if (kind === "figma") return "Add a Figma MCP OAuth access token from an authorized client.";
  return undefined;
};

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function figmaTarget(value: string) {
  const url = parseUrl(value);
  const fileKey = /^\/(?:design|file)\/([A-Za-z0-9]+)(?:\/|$)/.exec(url?.pathname ?? "")?.[1];
  if (
    url?.protocol !== "https:" ||
    !["www.figma.com", "figma.com"].includes(url.hostname) ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    fileKey === undefined
  )
    return undefined;
  const node = url.searchParams.get("node-id");
  const nodeId = node?.replace("-", ":");
  if (nodeId !== undefined && !/^\d+:\d+$/.test(nodeId)) return undefined;
  return { fileKey, nodeId, url: url.href };
}

function destinationMatches(previous: Transport | undefined, next: Transport): boolean {
  return previous?.type === "http" && next.type === "http" && previous.url === next.url;
}

function toolProperties(tool: Tool): Readonly<Record<string, unknown>> {
  return tool.inputSchema.properties ?? {};
}

function appsFlyerBinding(properties: Readonly<Record<string, unknown>>, appId: string) {
  return Object.fromEntries(
    appsFlyerAppKeys
      .filter((key) => Object.hasOwn(properties, key))
      .map((key) => [key, key === "app_ids" || key === "appIds" ? [appId] : appId]),
  );
}

function scopedReadKind(
  connection: Config,
  tool: Tool,
): "figma" | "appsflyer" | "custom" | undefined {
  const properties = toolProperties(tool);
  switch (connection.kind) {
    case "figma":
    case "figma-desktop": {
      const target = connection.binding.figmaUrl
        ? figmaTarget(connection.binding.figmaUrl)
        : undefined;
      return target !== undefined &&
        figmaReads.has(tool.name) &&
        Object.hasOwn(properties, "fileKey") &&
        (target.nodeId === undefined || Object.hasOwn(properties, "nodeId"))
        ? "figma"
        : undefined;
    }
    case "appsflyer":
      return connection.binding.appId === undefined ||
        !appsFlyerAppKeys.some((key) => Object.hasOwn(properties, key)) ||
        (tool.name !== "fetch_aggregated_data" && tool.name !== "get_app_settings")
        ? undefined
        : "appsflyer";
    case "custom":
      return tool.annotations?.readOnlyHint === true ? "custom" : undefined;
  }
}

const toolArguments = Effect.fn("GameWorkbenchMcp.toolArguments")(function* (
  connection: Config,
  tool: Tool,
  input: McpReadInput,
) {
  const args = input.arguments ?? {};
  switch (scopedReadKind(connection, tool)) {
    case "figma": {
      const target = figmaTarget(connection.binding.figmaUrl ?? "");
      if (target === undefined)
        return yield* error("Bind a Figma file before reading design data.");
      const properties = toolProperties(tool);
      const nodeId = target.nodeId ?? args.nodeId;
      if (nodeId !== undefined && (typeof nodeId !== "string" || !/^\d+:\d+$/.test(nodeId))) {
        return yield* error("Use the Figma node ID format 123:456.");
      }
      return {
        fileKey: target.fileKey,
        ...(nodeId === undefined || !Object.hasOwn(properties, "nodeId") ? {} : { nodeId }),
      };
    }
    case "appsflyer": {
      const appId = connection.binding.appId;
      if (appId === undefined)
        return yield* error("Bind one AppsFlyer App ID before reading data.");
      const properties = toolProperties(tool);
      const reportArgs = Object.fromEntries(
        Object.entries(args).filter(
          ([key]) => appsFlyerAggregateArguments.has(key) && Object.hasOwn(properties, key),
        ),
      );
      return { ...reportArgs, ...appsFlyerBinding(properties, appId) };
    }
    case "custom":
      return args;
    default:
      return yield* error(
        "This tool cannot be used for a read within the current project binding.",
      );
  }
});

function isAuthFailure(cause: McpClientError): boolean {
  return cause.reason._tag === "HttpError" && [401, 403].includes(cause.reason.status);
}

function isVersionMismatch({ reason }: McpClientError): boolean {
  return (
    reason._tag === "UnsupportedError" ||
    ((reason._tag === "ProtocolError" || reason._tag === "HttpError") &&
      reason.code === UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE)
  );
}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const updateLock = yield* Semaphore.make(1);
  const projectKey = (projectId: string) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(projectId))
      .pipe(Effect.map((hash) => `game-workbench-mcp-${hash}`));

  const load = Effect.fn("GameWorkbenchMcp.load")(function* (projectId: string) {
    const key = yield* projectKey(projectId);
    const bytes = yield* secrets
      .get(key)
      .pipe(Effect.mapError(() => error("Couldn't load this project's MCP connections.")));
    if (Option.isNone(bytes)) return [];
    return yield* decodeConnections(new TextDecoder().decode(bytes.value)).pipe(
      Effect.mapError(() => error("This project's saved MCP connections couldn't be decoded.")),
    );
  });

  const persist = Effect.fn("GameWorkbenchMcp.persist")(function* (
    projectId: string,
    connections: ReadonlyArray<StoredConnection>,
  ) {
    const key = yield* projectKey(projectId);
    if (connections.length === 0) {
      return yield* secrets
        .remove(key)
        .pipe(Effect.mapError(() => error("Couldn't remove this project's MCP connections.")));
    }
    const encoded = yield* encodeConnections(connections).pipe(
      Effect.mapError(() => error("Couldn't encode this project's MCP connections.")),
    );
    yield* secrets
      .set(key, new TextEncoder().encode(encoded))
      .pipe(Effect.mapError(() => error("Couldn't save this project's MCP connections.")));
  });

  const resolve = Effect.fn("GameWorkbenchMcp.resolve")(function* (projectId: string, id: string) {
    const connection = (yield* load(projectId)).find((entry) => entry.config.id === id);
    if (connection === undefined) return yield* error("MCP connection not found in this project.");
    return connection;
  });

  const normalizeTransport = Effect.fn("GameWorkbenchMcp.normalizeTransport")(function* (
    kind: Config["kind"],
    transport: Transport | undefined,
  ) {
    if (kind !== "custom") return { type: "http" as const, url: presetUrls[kind] };
    if (transport?.type === "stdio") {
      const { command, args = [] } = transport;
      if (
        !path.isAbsolute(command) ||
        command.includes("\0") ||
        command.length > 2048 ||
        args.length > 32 ||
        args.some((value) => value.includes("\0") || value.length > 2048)
      ) {
        return yield* error(
          "Use the absolute path to an installed MCP executable and valid arguments.",
        );
      }
      return { type: "stdio" as const, command, args };
    }
    const url = transport && parseUrl(transport.url);
    const local = url && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (
      !url ||
      (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      return yield* error(
        "Use an HTTPS MCP URL or a local loopback HTTP URL without credentials or query parameters.",
      );
    return { type: "http" as const, url: url.href };
  });

  const list = Effect.fn("GameWorkbenchMcp.list")(function* (projectId: string) {
    return (yield* load(projectId)).map(publicConfig);
  });
  const get = Effect.fn("GameWorkbenchMcp.get")(function* (projectId: string, id: string) {
    return publicConfig(yield* resolve(projectId, id));
  });
  const save = Effect.fn("GameWorkbenchMcp.save")(function* (
    projectId: string,
    input: GameMcpSettingsInput,
    permissions: Permissions = noStdio,
  ) {
    return yield* updateLock.withPermit(
      Effect.gen(function* () {
        const name = input.name.trim();
        if (name.length === 0 || name.length > 100)
          return yield* error("Enter an MCP connection name up to 100 characters.");
        const connections = yield* load(projectId);
        const previous = connections.find((entry) => entry.config.id === input.id);
        if (input.id !== undefined && previous === undefined) {
          return yield* error("MCP connection not found in this project.");
        }
        if (previous === undefined && connections.length >= 32) {
          return yield* error("This project already has 32 MCP connections.");
        }
        const transport = yield* normalizeTransport(
          input.kind,
          input.transport ?? previous?.config.transport,
        );
        yield* authorizeTransport(transport, permissions);
        const figmaUrl = input.binding?.figmaUrl?.trim();
        const appId = input.binding?.appId?.trim();
        let binding: Config["binding"] = {};
        if ((input.kind === "figma" || input.kind === "figma-desktop") && figmaUrl) {
          const target = figmaTarget(figmaUrl);
          if (target === undefined) return yield* error("Enter a Figma Design file or node URL.");
          binding = { figmaUrl: target.url };
        }
        if (input.kind === "appsflyer" && appId) {
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(appId)) {
            return yield* error("Enter one valid AppsFlyer App ID.");
          }
          binding = { appId };
        }
        if (input.binding === undefined && previous?.config.kind === input.kind) {
          binding = previous.config.binding;
        }
        const sameDestination =
          previous?.config.kind === input.kind &&
          destinationMatches(previous.config.transport, transport);
        const bearerToken =
          input.bearerToken === undefined
            ? sameDestination
              ? previous?.bearerToken
              : undefined
            : input.bearerToken?.trim() || undefined;
        if (bearerToken !== undefined) {
          if (transport.type !== "http" || input.kind === "figma-desktop") {
            return yield* error(
              "Store a bearer credential only for an authenticated HTTP MCP connection.",
            );
          }
          if (!/^[A-Za-z0-9._~+/=-]{1,8192}$/.test(bearerToken)) {
            return yield* error("Enter a valid bearer token without a Bearer prefix.");
          }
        }
        const id =
          previous?.config.id ??
          (yield* random
            .uuidV4()
            .pipe(Effect.mapError(() => error("Couldn't create an MCP connection ID."))));
        const config = { id, name, kind: input.kind, transport, binding };
        const entry = { config, ...(bearerToken === undefined ? {} : { bearerToken }) };
        const updated =
          previous === undefined
            ? [...connections, entry]
            : connections.map((candidate) =>
                candidate.config.id === config.id ? entry : candidate,
              );
        yield* persist(projectId, updated);
        return publicConfig(entry);
      }),
    );
  });

  const remove = Effect.fn("GameWorkbenchMcp.remove")(function* (projectId: string, id: string) {
    return yield* updateLock.withPermit(
      Effect.gen(function* () {
        const connections = yield* load(projectId);
        const next = connections.filter((entry) => entry.config.id !== id);
        if (next.length !== connections.length) yield* persist(projectId, next);
      }),
    );
  });

  const withClient = <A, E>(
    connection: StoredConnection,
    effect: Effect.Effect<A, E, McpClient.McpClient>,
  ): Effect.Effect<A, E | McpClientError> => {
    const { transport } = connection.config;
    if (transport.type === "stdio") {
      const clientLayer = McpClient.layerStdio({
        ...toolsClientOptions,
        protocol: McpProtocol.v2025_11_25,
        command: ChildProcess.make(transport.command, transport.args ?? [], {
          env: {},
          extendEnv: false,
          shell: false,
          stderr: "ignore",
        }),
      }).pipe(Layer.provide(Layer.succeed(ChildProcessSpawner, spawner)));
      return effect.pipe(Effect.provide(clientLayer));
    }
    const httpClient = (protocol: McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>) =>
      McpClient.layerHttp({
        ...toolsClientOptions,
        protocol,
        url: transport.url,
        ...(connection.bearerToken === undefined
          ? {}
          : {
              headers: { Authorization: `Bearer ${connection.bearerToken}` },
            }),
      });
    const clientLayer = legacyProtocols
      .reduce<Layer.Layer<McpClient.McpClient, McpClientError, HttpClient>>(
        (current, protocol) =>
          current.pipe(
            Layer.catch((cause) =>
              isVersionMismatch(cause)
                ? httpClient(protocol)
                : Layer.effect(McpClient.McpClient, Effect.fail(cause)),
            ),
          ),
        httpClient(McpProtocol.v2025_11_25),
      )
      .pipe(Layer.provide(FetchHttpClient.layer));
    return effect.pipe(
      Effect.provide(clientLayer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );
  };

  const authorizeTransport = (transport: Transport, permissions: Permissions) =>
    transport.type === "stdio" && !permissions.allowStdio
      ? Effect.fail(error("Terminal access is required to use this stdio MCP connection."))
      : Effect.void;

  const discover = Effect.fn("GameWorkbenchMcp.discover")(function* (
    projectId: string,
    id: string,
    permissions: Permissions = noStdio,
  ) {
    const connection = yield* resolve(projectId, id);
    yield* authorizeTransport(connection.config.transport, permissions);
    const authMessage =
      connection.bearerToken === undefined && missingCredential(connection.config.kind);
    if (authMessage) {
      return {
        status: "needs-auth" as const,
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        tools: [],
        message: authMessage,
      };
    }
    const outcome = yield* withClient(
      connection,
      Effect.gen(function* () {
        const client = yield* McpClient.McpClient;
        return yield* client.listTools();
      }),
    ).pipe(Effect.result);
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (outcome._tag === "Failure") {
      return isAuthFailure(outcome.failure)
        ? {
            status: "needs-auth" as const,
            checkedAt,
            tools: [],
            message: "The MCP server requires a valid credential.",
          }
        : {
            status: "unavailable" as const,
            checkedAt,
            tools: [],
            message: "Couldn't reach or initialize this MCP server.",
          };
    }
    const tools = outcome.success.map((tool) => ({
      name: tool.name,
      inputSchema: tool.inputSchema,
      readOnly: scopedReadKind(connection.config, tool) !== undefined,
    }));
    const { kind, binding } = connection.config;
    const message =
      kind === "appsflyer" && !binding.appId
        ? "Bind an AppsFlyer App ID to run project reports."
        : (kind === "figma" || kind === "figma-desktop") && !binding.figmaUrl
          ? "Bind a Figma file or node to read its design."
          : kind === "figma-desktop" && !tools.some((tool) => tool.readOnly)
            ? "This Figma desktop server did not expose reads that can be limited to the project's file."
            : undefined;
    return { status: "connected" as const, checkedAt, tools, ...(message ? { message } : {}) };
  });

  const read = Effect.fn("GameWorkbenchMcp.read")(function* (
    projectId: string,
    id: string,
    input: McpReadInput,
    permissions: Permissions = noStdio,
  ) {
    const connection = yield* resolve(projectId, id);
    yield* authorizeTransport(connection.config.transport, permissions);
    const authMessage =
      connection.bearerToken === undefined && missingCredential(connection.config.kind);
    if (authMessage) return yield* error(authMessage);
    const data = yield* withClient(
      connection,
      Effect.gen(function* () {
        const client = yield* McpClient.McpClient;
        const tools = yield* client.listTools();
        const tool = tools.find((candidate) => candidate.name === input.tool);
        if (tool === undefined)
          return yield* error("This MCP server did not advertise the requested tool.");
        const args = yield* toolArguments(connection.config, tool, input);
        const result = yield* client.callTool({ tool, arguments: args }, { timeout: "15 seconds" });
        return {
          content: result.content,
          ...(result.structuredContent === undefined
            ? {}
            : { structuredContent: result.structuredContent }),
        };
      }),
    ).pipe(
      Effect.mapError((cause) =>
        cause._tag === "GameWorkbenchMcpError"
          ? cause
          : error(
              isAuthFailure(cause)
                ? "The MCP server requires a valid credential."
                : "The MCP read did not complete.",
            ),
      ),
    );
    return { tool: input.tool, retrievedAt: DateTime.formatIso(yield* DateTime.now), data };
  });

  return GameWorkbenchMcp.of({ list, get, save, remove, discover, read });
});

export const layer = Layer.effect(GameWorkbenchMcp, make);
