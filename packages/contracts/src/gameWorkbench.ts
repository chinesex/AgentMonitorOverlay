import * as Schema from "effect/Schema";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const bounded = (max: number) => TrimmedNonEmptyString.check(Schema.isMaxLength(max));
const path = bounded(2048);
const id = bounded(128);
const label = bounded(128);
const locale = bounded(80);

export const GameMarket = Schema.Struct({
  id,
  name: label,
  locale,
  fallbackLocale: Schema.optionalKey(locale),
  currency: Schema.optionalKey(bounded(3)),
  timeZone: Schema.optionalKey(bounded(120)),
});
export type GameMarket = typeof GameMarket.Type;

const Markets = Schema.Array(GameMarket).check(Schema.isMaxLength(100));
export const GameWorkbenchProjectSettings = Schema.Struct({
  revision: Schema.NullOr(Schema.String),
  markets: Markets,
});
export type GameWorkbenchProjectSettings = typeof GameWorkbenchProjectSettings.Type;

export const GameTableRule = Schema.Struct({
  field: label,
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  probability: Schema.optionalKey(Schema.Boolean),
  reference: Schema.optionalKey(Schema.Struct({ path, key: label })),
});
export type GameTableRule = typeof GameTableRule.Type;

export const GameTableRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("localization"),
    source: path,
    candidate: path,
    sourceLocale: Schema.optionalKey(locale),
    targetLocale: Schema.optionalKey(locale),
    fallbackLocale: Schema.optionalKey(locale),
    maxLength: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10000 })),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("balance"),
    source: path,
    candidate: path,
    primaryKey: Schema.optionalKey(label),
    rules: Schema.optionalKey(Schema.Array(GameTableRule).check(Schema.isMaxLength(40))),
  }),
]);
export type GameTableRequest = typeof GameTableRequest.Type;

const TableKind = Schema.Literals(["localization", "balance"]);
const GameTableIssue = Schema.Struct({
  severity: Schema.Literals(["error", "warning"]),
  code: Schema.String,
  message: Schema.String,
  row: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  locale: Schema.optionalKey(Schema.String),
});
const GameTableChange = Schema.Struct({
  row: Schema.String,
  kind: Schema.Literals(["added", "removed", "changed"]),
  fields: Schema.Array(
    Schema.Struct({
      field: Schema.String,
      before: Schema.optionalKey(Schema.Json),
      after: Schema.optionalKey(Schema.Json),
    }),
  ),
});
export const GameTableReport = Schema.Struct({
  kind: TableKind,
  source: Schema.String,
  candidate: Schema.String,
  revision: Schema.String,
  rowCount: Schema.Number,
  issues: Schema.Array(GameTableIssue),
  changes: Schema.Array(GameTableChange),
});
export type GameTableReport = typeof GameTableReport.Type;

export const GameTableVersion = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  path: Schema.String,
  backupPath: Schema.String,
  kind: TableKind,
  source: Schema.String,
  candidate: Schema.String,
  revision: Schema.String,
});
export type GameTableVersion = typeof GameTableVersion.Type;

export const GameTableExport = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  path: Schema.String,
  backupPath: Schema.String,
  report: GameTableReport,
});
export type GameTableExport = typeof GameTableExport.Type;

const GameMcpKind = Schema.Literals(["figma-desktop", "figma", "appsflyer", "custom"]);
const GameMcpTransport = Schema.Union([
  Schema.Struct({ type: Schema.Literal("http"), url: path }),
  Schema.Struct({
    type: Schema.Literal("stdio"),
    command: path,
    args: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMaxLength(2048))).check(Schema.isMaxLength(32)),
    ),
  }),
]);
const GameMcpBinding = Schema.Struct({
  figmaUrl: Schema.optionalKey(path),
  appId: Schema.optionalKey(label),
});
export const GameMcpSettingsInput = Schema.Struct({
  id: Schema.optionalKey(id),
  name: label,
  kind: GameMcpKind,
  transport: Schema.optionalKey(GameMcpTransport),
  binding: Schema.optionalKey(GameMcpBinding),
  bearerToken: Schema.optionalKey(Schema.NullOr(bounded(8192))),
});
export type GameMcpSettingsInput = typeof GameMcpSettingsInput.Type;

export const GameMcpConnection = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: GameMcpKind,
  transport: GameMcpTransport,
  binding: GameMcpBinding,
  hasCredential: Schema.Boolean,
});
export type GameMcpConnection = typeof GameMcpConnection.Type;

const GameMcpDiscovery = Schema.Struct({
  status: Schema.Literals(["connected", "needs-auth", "unavailable"]),
  checkedAt: Schema.String,
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      inputSchema: Schema.Unknown,
      readOnly: Schema.Boolean,
    }),
  ),
  message: Schema.optionalKey(Schema.String),
});
export type GameMcpDiscovery = typeof GameMcpDiscovery.Type;
const GameMcpResult = Schema.Struct({
  tool: Schema.String,
  retrievedAt: Schema.String,
  data: Schema.Unknown,
});
export type GameMcpResult = typeof GameMcpResult.Type;

export const GameWorkbenchRead = Schema.Struct({
  projectId: ProjectId,
  action: Schema.Union([
    Schema.Struct({ type: Schema.Literal("overview") }),
    Schema.Struct({ type: Schema.Literal("tablePreview"), request: GameTableRequest }),
  ]),
});
export type GameWorkbenchRead = typeof GameWorkbenchRead.Type;

export const GameWorkbenchWrite = Schema.Struct({
  projectId: ProjectId,
  action: Schema.Union([
    Schema.Struct({
      type: Schema.Literal("saveMarkets"),
      markets: Markets,
      expectedRevision: Schema.NullOr(Schema.String),
    }),
    Schema.Struct({
      type: Schema.Literal("exportTable"),
      request: GameTableRequest,
      expectedRevision: bounded(128),
    }),
    Schema.Struct({ type: Schema.Literal("saveMcp"), input: GameMcpSettingsInput }),
    Schema.Struct({ type: Schema.Literal("removeMcp"), id }),
    Schema.Struct({ type: Schema.Literal("discoverMcp"), id }),
    Schema.Struct({
      type: Schema.Literal("readMcp"),
      id,
      tool: label,
      arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    }),
  ]),
});
export type GameWorkbenchWrite = typeof GameWorkbenchWrite.Type;

export const GameWorkbenchOverview = Schema.Struct({
  type: Schema.Literal("overview"),
  settings: GameWorkbenchProjectSettings,
  exports: Schema.Array(GameTableVersion),
  connections: Schema.Array(GameMcpConnection),
});
export type GameWorkbenchOverview = typeof GameWorkbenchOverview.Type;

export const GameWorkbenchReadResult = Schema.Union([
  GameWorkbenchOverview,
  Schema.Struct({ type: Schema.Literal("tablePreview"), report: GameTableReport }),
]);
export type GameWorkbenchReadResult = typeof GameWorkbenchReadResult.Type;
export const GameWorkbenchWriteResult = Schema.Union([
  Schema.Struct({ type: Schema.Literal("saveMarkets"), settings: GameWorkbenchProjectSettings }),
  Schema.Struct({ type: Schema.Literal("exportTable"), export: GameTableExport }),
  Schema.Struct({ type: Schema.Literal("saveMcp"), connection: GameMcpConnection }),
  Schema.Struct({ type: Schema.Literal("removeMcp") }),
  Schema.Struct({ type: Schema.Literal("discoverMcp"), discovery: GameMcpDiscovery }),
  Schema.Struct({ type: Schema.Literal("readMcp"), result: GameMcpResult }),
]);
export type GameWorkbenchWriteResult = typeof GameWorkbenchWriteResult.Type;
export type GameWorkbenchResult = GameWorkbenchReadResult | GameWorkbenchWriteResult;

export class GameWorkbenchError extends Schema.TaggedError<GameWorkbenchError>()(
  "GameWorkbenchError",
  { message: Schema.String },
) {}
