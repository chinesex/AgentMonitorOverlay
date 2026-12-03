import type {
  GameTableExport,
  GameTableReport,
  GameTableRequest,
  GameTableRule,
  GameTableVersion,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export class GameTableError extends Schema.TaggedError<
  GameTableError,
  { readonly brand: unique symbol }
>()("GameTableError", {
  message: Schema.String,
}) {}

export class GameTables extends Context.Service<
  GameTables,
  {
    readonly inspect: (
      root: string,
      input: GameTableRequest,
    ) => Effect.Effect<GameTableReport, GameTableError>;
    readonly stage: (
      root: string,
      dataDir: string,
      projectId: string,
      input: GameTableRequest,
      expectedRevision: string,
    ) => Effect.Effect<GameTableExport, GameTableError>;
    readonly list: (
      dataDir: string,
      projectId: string,
    ) => Effect.Effect<GameTableVersion[], GameTableError>;
  }
>()("t3/game-workbench/tables/GameTables") {}

type Issue = GameTableReport["issues"][number];
type Change = GameTableReport["changes"][number];
type FieldChange = Change["fields"][number];
type Cell = Exclude<FieldChange["before"], undefined>;
type Row = Record<string, Cell>;
type IssueSink = { push(issue: Issue): void };

interface TableFile {
  path: string;
  extension: ".csv" | ".json";
  bytes: Uint8Array;
  columns: string[];
  rows: Row[];
  localizationMap?: boolean;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CELLS = 100_000;
const MAX_ISSUE_DETAILS = 1_000;

function badTable(path: string, detail: string): GameTableError {
  return new GameTableError({ message: `${path}: ${detail}` });
}

function csvRecords(text: string, path: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;
  let cells = 0;

  const endField = () => {
    if (++cells > MAX_CELLS) throw badTable(path, "The table exceeds 100,000 cells.");
    row.push(field);
    field = "";
    afterQuote = false;
  };
  const endRow = () => {
    if (!row.length && !field && !afterQuote) return;
    endField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
        afterQuote = true;
      } else field += ch;
    } else if (ch === ",") endField();
    else if (ch === "\n" || ch === "\r") {
      endRow();
      if (ch === "\r" && text[i + 1] === "\n") i++;
    } else if (ch === '"' && !field && !afterQuote) quoted = true;
    else if (ch === '"' || afterQuote)
      throw badTable(path, `Invalid quoting in CSV record ${rows.length + 1}.`);
    else field += ch;
  }

  if (quoted) throw badTable(path, `Unclosed quote in CSV record ${rows.length + 1}.`);
  endRow();
  return rows;
}

function parseCsv(text: string, path: string): Pick<TableFile, "columns" | "rows"> {
  const [header, ...records] = csvRecords(text, path);
  const columns = header?.map((field) => field.trim()) ?? [];
  if (
    !columns.length ||
    columns.some((column) => !column) ||
    new Set(columns).size !== columns.length
  ) {
    throw badTable(path, "CSV requires unique, nonempty column names.");
  }
  const rows = records.map((record, i) => {
    if (record.length !== columns.length)
      throw badTable(
        path,
        `CSV record ${i + 2} has a different number of columns from the header.`,
      );
    return Object.fromEntries(columns.map((column, index) => [column, record[index]!]));
  });
  return { columns, rows };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isCell(value: unknown): value is Cell {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function parseJson(
  text: string,
  path: string,
  localization: boolean,
): Pick<TableFile, "columns" | "rows" | "localizationMap"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badTable(path, "Invalid JSON.");
  }
  if (localization && isObject(parsed)) {
    // JSON.parse folds repeated keys into the last value. Retain each entry so the key check can report duplicates.
    const dictionary = text.trim().slice(1, -1).trim();
    const entry = /\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")\s*(?:,|$)/gy;
    const rows: Row[] = [];
    while (entry.lastIndex < dictionary.length) {
      const pair = entry.exec(dictionary);
      if (!pair) throw badTable(path, "JSON localization dictionary values must be strings.");
      rows.push({ key: JSON.parse(pair[1]!) as string, text: JSON.parse(pair[2]!) as string });
      if (rows.length * 2 > MAX_CELLS) throw badTable(path, "The table exceeds 100,000 cells.");
    }
    return { columns: ["key", "text"], rows, localizationMap: true };
  }
  if (!Array.isArray(parsed))
    throw badTable(
      path,
      localization
        ? "JSON localization requires a string dictionary or an array of row objects."
        : "JSON requires an array of row objects.",
    );
  const columns = new Set<string>();
  let cells = 0;
  const rows = parsed.map((row, index) => {
    if (!isObject(row)) throw badTable(path, `JSON row ${index + 1} must be an object.`);
    for (const [field, value] of Object.entries(row)) {
      if (++cells > MAX_CELLS) throw badTable(path, "The table exceeds 100,000 cells.");
      if (!isCell(value))
        throw badTable(
          path,
          `In JSON row ${index + 1}, "${field}" must be a string, finite number, boolean, or null.`,
        );
      columns.add(field);
    }
    return row as Row;
  });
  if (rows.length > MAX_CELLS) throw badTable(path, "The table exceeds 100,000 rows.");
  return { columns: [...columns], rows };
}

function cell(row: Row, field: string): Cell | undefined {
  return Object.hasOwn(row, field) ? row[field] : undefined;
}

function keyOf(value: Cell | undefined): string {
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function column(table: TableFile, name: string): string | undefined {
  if (table.columns.includes(name)) return name;
  const matches = table.columns.filter((field) => field.toLowerCase() === name.toLowerCase());
  return matches.length === 1 ? matches[0] : undefined;
}

function indexed(table: TableFile, key: string, issues: IssueSink): Map<string, Row> {
  const rows = new Map<string, Row>();
  if (table.columns.length && !table.columns.includes(key)) {
    issues.push({
      severity: "error",
      code: "missing_key_column",
      message: `No primary key column found in ${table.path}.`,
      field: key,
    });
    return rows;
  }
  table.rows.forEach((row, i) => {
    const id = keyOf(cell(row, key));
    if (!id) {
      issues.push({
        severity: "error",
        code: "missing_key",
        message: `Row ${i + 1} in ${table.path} has no primary key.`,
        row: String(i + 1),
        field: key,
      });
    } else if (rows.has(id)) {
      issues.push({
        severity: "error",
        code: "duplicate_key",
        message: `Duplicate primary key "${id}" in ${table.path}.`,
        row: id,
        field: key,
      });
    } else rows.set(id, row);
  });
  return rows;
}

function textColumn(table: TableFile, key: string, locale?: string): string {
  if (!table.columns.length) return locale ?? "text";
  const matching = locale ? localeColumn(table, locale) : undefined;
  if (matching && matching !== key) return matching;
  const generic = column(table, "text") ?? column(table, "value") ?? column(table, "translation");
  const valueFields = table.columns.filter((field) => field !== key);
  if (generic && generic !== key && (!locale || valueFields.length === 1)) return generic;
  if (!locale && valueFields.length === 1) return valueFields[0]!;
  throw badTable(
    table.path,
    locale ? `No column found for locale "${locale}".` : "Choose the locale column to check.",
  );
}

function localeColumn(table: TableFile, locale: string): string | undefined {
  if (table.localizationMap) return undefined;
  const wanted = locale.toLowerCase();
  return (
    column(table, locale) ??
    table.columns.find((field) => /\(([^()]*)\)\s*$/.exec(field)?.[1]?.toLowerCase() === wanted)
  );
}

function translated(row: Row | undefined, field: string): string | undefined {
  if (!row) return undefined;
  const value = cell(row, field);
  return typeof value === "string" && value.trim() ? value : undefined;
}

function placeholders(text: string): string {
  const tokens: string[] = [];
  let implicit = 0;
  for (const [, brace, position, printf] of text.matchAll(
    /\{\{|\}\}|%%|\{\s*([\p{L}\p{N}_][\p{L}\p{N}_.]*(?:\[[^\]{}]+\])*)\s*(?=[:}]|,\s*-?\d+\s*[:}])|%(?:(\d{1,9})\$)?[-+#0']{0,6}\d{0,9}(?:\.\d{1,9})?(?:hh|ll|[hlLzjt])?([diuoxXfFeEgGaAcsp])/gu,
  )) {
    if (brace) tokens.push(`{${brace}}`);
    if (printf) tokens.push(`%${position ?? ++implicit}$${printf}`);
  }
  return tokens.sort().join("\u0000");
}

function fieldChange(
  field: string,
  before: Cell | undefined,
  after: Cell | undefined,
): FieldChange {
  return {
    field,
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
  };
}

function issueLocation(row: string, field: string, locale: string | undefined) {
  return { row, field, ...(locale === undefined ? {} : { locale }) };
}

function localizationCheck(
  source: TableFile,
  candidate: TableFile,
  input: Extract<GameTableRequest, { kind: "localization" }>,
  issues: IssueSink,
): Change[] {
  if (
    input.maxLength !== undefined &&
    (!Number.isSafeInteger(input.maxLength) || input.maxLength < 1)
  ) {
    throw new GameTableError({
      message: "The translation length limit must be a positive integer.",
    });
  }
  const sourceKey = column(source, "key") ?? column(source, "id") ?? "key";
  const targetKey = column(candidate, "key") ?? column(candidate, "id") ?? "key";
  const sourceField = textColumn(source, sourceKey, input.sourceLocale);
  const targetField = textColumn(candidate, targetKey, input.targetLocale);
  const matchingFallback = input.fallbackLocale
    ? localeColumn(candidate, input.fallbackLocale)
    : undefined;
  const fallbackField =
    matchingFallback !== targetKey && matchingFallback !== targetField
      ? matchingFallback
      : undefined;
  const sourceFallback =
    !!input.fallbackLocale &&
    input.sourceLocale?.toLowerCase() === input.fallbackLocale.toLowerCase();
  const sourceRows = indexed(source, sourceKey, issues);
  const targetRows = indexed(candidate, targetKey, issues);
  const changes: Change[] = [];

  for (const [id, row] of sourceRows) {
    const base = translated(row, sourceField);
    const target = targetRows.get(id);
    let translation = translated(target, targetField);
    const location = issueLocation(id, targetField, input.targetLocale);

    if (!base)
      issues.push({
        severity: "error",
        code: "missing_source_translation",
        message: "Source text is empty or invalid.",
        ...issueLocation(id, sourceField, input.sourceLocale),
      });
    if (!target)
      changes.push({
        row: id,
        kind: "removed",
        fields: [fieldChange(targetField, base, undefined)],
      });
    else if (translation !== base)
      changes.push({
        row: id,
        kind: "changed",
        fields: [fieldChange(targetField, base, translation)],
      });
    if (!translation) {
      const fallback = fallbackField === undefined ? undefined : translated(target, fallbackField);
      translation = fallback ?? (sourceFallback ? base : undefined);
      if (translation)
        issues.push({
          severity: "warning",
          code: "fallback_used",
          message: `Missing translation. Fallback text is available for "${input.fallbackLocale}".`,
          ...location,
        });
      else
        issues.push({
          severity: "error",
          code: "missing_translation",
          message: "Missing translation.",
          ...location,
        });
    }
    if (!translation) continue;
    if (base && placeholders(base) !== placeholders(translation)) {
      issues.push({
        severity: "error",
        code: "placeholder_mismatch",
        message: "Translation placeholders differ from the source.",
        ...location,
      });
    }
    if (input.maxLength !== undefined && Array.from(translation).length > input.maxLength) {
      issues.push({
        severity: "error",
        code: "max_length",
        message: `Translation is longer than ${input.maxLength} characters.`,
        ...location,
      });
    }
  }

  for (const [id, row] of targetRows) {
    if (sourceRows.has(id)) continue;
    issues.push({
      severity: "warning",
      code: "extra_translation",
      message: "This key is absent from the source table.",
      ...issueLocation(id, targetField, input.targetLocale),
    });
    changes.push({
      row: id,
      kind: "added",
      fields: [fieldChange(targetField, undefined, translated(row, targetField))],
    });
  }
  return changes;
}

function diffRows(
  source: Map<string, Row>,
  candidate: Map<string, Row>,
  sourceKey: string,
  targetKey: string,
): Change[] {
  const changes: Change[] = [];
  const ids = new Set([...source.keys(), ...candidate.keys()]);
  for (const id of ids) {
    const before = source.get(id);
    const after = candidate.get(id);
    const columns = new Set([
      ...Object.keys(before ?? {}).filter((field) => field !== sourceKey),
      ...Object.keys(after ?? {}).filter((field) => field !== targetKey),
    ]);
    const fields: FieldChange[] = [];
    for (const field of columns) {
      const old = before && field !== sourceKey ? cell(before, field) : undefined;
      const next = after && field !== targetKey ? cell(after, field) : undefined;
      if (old !== next) fields.push(fieldChange(field, old, next));
    }
    if (fields.length || !before || !after)
      changes.push({ row: id, kind: !before ? "added" : !after ? "removed" : "changed", fields });
  }
  return changes;
}

function numericCell(value: Cell | undefined): number | undefined {
  if (typeof value === "number") return value;
  if (
    typeof value !== "string" ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value.trim())
  )
    return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function balanceCheck(
  source: TableFile,
  candidate: TableFile,
  input: Extract<GameTableRequest, { kind: "balance" }>,
  issues: IssueSink,
  load: (path: string) => TableFile,
): Change[] {
  const primaryKey = input.primaryKey ?? "id";
  const sourceKey = column(source, primaryKey) ?? primaryKey;
  const targetKey = column(candidate, primaryKey) ?? primaryKey;
  const sourceRows = indexed(source, sourceKey, issues);
  const targetRows = indexed(candidate, targetKey, issues);
  const references = new Map<TableFile, Map<string, Map<string, Row>>>();

  for (const rule of input.rules ?? []) {
    const min = rule.probability ? Math.max(0, rule.min ?? 0) : rule.min;
    const max = rule.probability ? Math.min(1, rule.max ?? 1) : rule.max;
    if (
      (min !== undefined && !Number.isFinite(min)) ||
      (max !== undefined && !Number.isFinite(max)) ||
      (min !== undefined && max !== undefined && min > max)
    ) {
      throw new GameTableError({ message: `Invalid numeric bounds for "${rule.field}".` });
    }
    if (min === undefined && max === undefined && !rule.reference) continue;
    let reference: Map<string, Row> | undefined;
    if (rule.reference) {
      const table = load(rule.reference.path);
      const key = column(table, rule.reference.key) ?? rule.reference.key;
      const indexes = references.get(table) ?? new Map<string, Map<string, Row>>();
      reference = indexes.get(key) ?? indexed(table, key, issues);
      indexes.set(key, reference);
      references.set(table, indexes);
    }
    const field = column(candidate, rule.field);
    if (!field) {
      if (candidate.columns.length)
        issues.push({
          severity: "error",
          code: "missing_column",
          message: "The rule refers to a column absent from the candidate table.",
          field: rule.field,
        });
      continue;
    }
    for (const [id, row] of targetRows) {
      const value = cell(row, field);
      if (min !== undefined || max !== undefined) {
        const number = numericCell(value);
        if (number === undefined)
          issues.push({
            severity: "error",
            code: "invalid_number",
            message: "Expected a finite decimal number.",
            row: id,
            field,
          });
        else if ((min !== undefined && number < min) || (max !== undefined && number > max)) {
          const bound =
            min === undefined
              ? `at most ${max}`
              : max === undefined
                ? `at least ${min}`
                : `between ${min} and ${max}`;
          issues.push({
            severity: "error",
            code: "out_of_range",
            message: `Value must be ${bound}.`,
            row: id,
            field,
          });
        }
      }
      if (reference && !reference.has(keyOf(value))) {
        issues.push({
          severity: "error",
          code: "invalid_reference",
          message: `No matching primary key in "${rule.reference!.path}".`,
          row: id,
          field,
        });
      }
    }
  }
  return diffRows(sourceRows, targetRows, sourceKey, targetKey);
}

const MAX_REFERENCE_FILES = 16;
const VERSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const error = (message: string) => new GameTableError({ message });
const isGameTableError = Schema.is(GameTableError);
const tableProblem = (cause: unknown) =>
  isGameTableError(cause) ? cause : error("Could not parse the game table.");

function settingsForRevision(input: GameTableRequest) {
  if (input.kind === "localization") {
    return [
      input.sourceLocale ?? null,
      input.targetLocale ?? null,
      input.fallbackLocale ?? null,
      input.maxLength ?? null,
    ];
  }
  return [
    input.primaryKey ?? "id",
    (input.rules ?? []).map((rule: GameTableRule) => [
      rule.field,
      rule.min ?? null,
      rule.max ?? null,
      rule.probability ?? false,
      rule.reference ? [rule.reference.path, rule.reference.key] : null,
    ]),
  ];
}

const candidateFile = Schema.Literals(["candidate.csv", "candidate.json"]);
const backupFile = Schema.Literals(["backup.csv", "backup.json"]);
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    createdAt: Schema.String,
    projectId: Schema.String,
    kind: Schema.Literals(["localization", "balance"]),
    source: Schema.String,
    candidate: Schema.String,
    revision: Schema.String,
    candidateFile,
    backupFile,
    fingerprints: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  }),
);
const decodeManifest = Schema.decodeEffect(Manifest);
const encodeManifest = Schema.encodeEffect(Manifest);
const encodeRevisionInputs = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const hash = (bytes: Uint8Array) =>
    digest.digest(Digest.sha256, bytes).pipe(
      Effect.map(Hex.encode),
      Effect.mapError(() => error("Could not calculate the table revision.")),
    );
  const hashText = (text: string) => hash(new TextEncoder().encode(text));

  const readFile = Effect.fn("GameTables.readFile")(function* (
    resolved: string,
    relative: string,
    project: string,
  ) {
    const initial = yield* fs.stat(resolved);
    if (initial.type !== "File") return yield* badTable(relative, "Expected a regular file.");
    if (initial.size > BigInt(MAX_FILE_BYTES))
      return yield* badTable(relative, "The file exceeds 2 MiB.");
    const handle = yield* fs.open(resolved, path.sep === "/" ? { noFollow: true } : undefined);
    const opened = yield* handle.stat;
    const afterOpen = yield* fs.realPath(resolved);
    if (!isWithinRoot(path, afterOpen, project) || (yield* isServerInternalPath(afterOpen)))
      return yield* badTable(relative, "The file must stay inside the project.");
    if (
      opened.type !== "File" ||
      opened.dev !== initial.dev ||
      Option.getOrUndefined(opened.ino) !== Option.getOrUndefined(initial.ino)
    ) {
      return yield* badTable(relative, "The file changed while opening. Preview it again.");
    }
    const bytes = new Uint8Array(Number(initial.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = yield* handle.read(bytes.subarray(offset));
      if (read === 0) break;
      offset += read;
    }
    const afterRead = yield* handle.stat;
    const timestamp = (value: Option.Option<Date>) => Option.getOrUndefined(value)?.getTime();
    if (
      BigInt(offset) !== initial.size ||
      afterRead.size !== initial.size ||
      timestamp(afterRead.mtime) !== timestamp(initial.mtime)
    ) {
      return yield* badTable(relative, "The file changed while reading. Preview it again.");
    }
    return bytes.subarray(0, offset);
  }, Effect.scoped);

  const readTable = Effect.fn("GameTables.readTable")(function* (
    project: string,
    relative: string,
    localization: boolean,
  ): Effect.fn.Return<TableFile, GameTableError> {
    const segments = relative.split("/");
    const extension = path.extname(relative).toLowerCase();
    if (
      segments.some(
        (segment) =>
          !segment ||
          segment === "." ||
          segment === ".." ||
          Array.from(segment).some((character) => character.charCodeAt(0) < 32) ||
          /[\\:*?"<>|]|[. ]$/.test(segment),
      )
    ) {
      return yield* badTable(
        relative,
        "Use a path relative to the project with / between directories.",
      );
    }
    if (extension !== ".csv" && extension !== ".json") {
      return yield* badTable(relative, "Choose a UTF-8 CSV or JSON file.");
    }
    const resolved = yield* fs
      .realPath(path.join(project, ...segments))
      .pipe(Effect.mapError(() => badTable(relative, "Could not find this file in the project.")));
    if (!isWithinRoot(path, resolved, project) || (yield* isServerInternalPath(resolved))) {
      return yield* badTable(relative, "The file must stay inside the project.");
    }
    const bytes = yield* readFile(resolved, relative, project).pipe(
      Effect.mapError((cause) =>
        isGameTableError(cause)
          ? cause
          : badTable(relative, "Could not read this file in the project."),
      ),
    );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => badTable(relative, "The file must use UTF-8 encoding."),
    });
    const parsed = yield* Effect.try({
      try: () =>
        extension === ".csv" ? parseCsv(text, relative) : parseJson(text, relative, localization),
      catch: tableProblem,
    });
    return { path: relative, extension, bytes, ...parsed };
  });

  const snapshot = Effect.fn("GameTables.snapshot")(function* (
    root: string,
    input: GameTableRequest,
  ) {
    const project = yield* fs
      .realPath(root)
      .pipe(Effect.mapError(() => error("The project directory is unavailable.")));
    const paths = new Set([input.source, input.candidate]);
    if (input.kind === "balance") {
      for (const rule of input.rules ?? []) {
        if (rule.reference) paths.add(rule.reference.path);
      }
    }
    if (paths.size > MAX_REFERENCE_FILES + 2) return yield* error("Too many reference files.");
    const files = new Map<string, TableFile>();
    const fingerprints: Array<readonly [string, string]> = [];
    for (const relative of [...paths].sort()) {
      const file = yield* readTable(project, relative, input.kind === "localization");
      files.set(relative, file);
      fingerprints.push([relative, yield* hash(file.bytes)]);
    }
    const source = files.get(input.source)!;
    const candidate = files.get(input.candidate)!;
    const details: Issue[] = [];
    const omitted = { error: 0, warning: 0 };
    const issues: IssueSink = {
      push(issue) {
        if (details.length < MAX_ISSUE_DETAILS) details.push(issue);
        else omitted[issue.severity]++;
      },
    };
    const changes = yield* Effect.try({
      try: () =>
        input.kind === "localization"
          ? localizationCheck(source, candidate, input, issues)
          : balanceCheck(source, candidate, input, issues, (relative) => files.get(relative)!),
      catch: tableProblem,
    });
    const revisionInputs = yield* encodeRevisionInputs([
      input.kind,
      input.source,
      input.candidate,
      settingsForRevision(input),
      fingerprints,
    ]).pipe(Effect.mapError(() => error("Could not encode the table revision.")));
    const revision = yield* hashText(revisionInputs);
    if (omitted.error || omitted.warning) {
      details.push({
        severity: omitted.error ? "error" : "warning",
        code: "issues_truncated",
        message: `${omitted.error} more errors and ${omitted.warning} more warnings.`,
      });
    }
    const report: GameTableReport = {
      kind: input.kind,
      source: source.path,
      candidate: candidate.path,
      revision,
      rowCount: candidate.rows.length,
      issues: details,
      changes,
    };
    return { source, candidate, report, fingerprints };
  });

  const exportDirectory = (dataDir: string, projectId: string) =>
    hashText(projectId).pipe(Effect.map((key) => path.join(dataDir, "game-table-exports", key)));

  const inspect: GameTables["Service"]["inspect"] = Effect.fn("GameTables.inspect")(
    function* (root, input) {
      return (yield* snapshot(root, input)).report;
    },
  );

  const list: GameTables["Service"]["list"] = Effect.fn("GameTables.list")(
    function* (dataDir, projectId) {
      const directory = yield* exportDirectory(dataDir, projectId);
      const entries = yield* fs
        .readDirectoryEntries(directory)
        .pipe(
          Effect.catch((cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeed([])
              : Effect.fail(error("Could not read the table export history.")),
          ),
        );
      const versions: GameTableVersion[] = [];
      for (const { name: id, type } of entries) {
        if (type !== "Directory" || !VERSION.test(id)) continue;
        const versionDir = path.join(directory, id);
        const manifest = yield* fs
          .readFileString(path.join(versionDir, "manifest.json"))
          .pipe(Effect.flatMap(decodeManifest), Effect.option);
        if (
          Option.isNone(manifest) ||
          manifest.value.id !== id ||
          manifest.value.projectId !== projectId
        )
          continue;
        const { createdAt, kind, source, candidate, revision, candidateFile, backupFile } =
          manifest.value;
        versions.push({
          id,
          createdAt,
          kind,
          source,
          candidate,
          revision,
          path: path.join(versionDir, candidateFile),
          backupPath: path.join(versionDir, backupFile),
        });
      }
      return versions.sort((left, right) => right.id.localeCompare(left.id));
    },
  );

  const stage: GameTables["Service"]["stage"] = Effect.fn("GameTables.stage")(
    function* (root, dataDir, projectId, input, expectedRevision) {
      const { source, candidate, report, fingerprints } = yield* snapshot(root, input);
      if (expectedRevision !== report.revision) {
        return yield* error(
          "The table files or rules changed. Preview them again before exporting.",
        );
      }
      if (report.issues.some((issue) => issue.severity === "error")) {
        return yield* error("Fix the table validation errors before exporting.");
      }
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      const id = yield* random.uuidV7();
      const directory = yield* exportDirectory(dataDir, projectId);
      const versionDir = path.join(directory, id);
      const candidateName = `candidate${candidate.extension}` as const;
      const backupName = `backup${source.extension}` as const;
      yield* fs
        .makeDirectory(directory, { recursive: true })
        .pipe(Effect.mapError(() => error("Could not create the table export directory.")));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const pending = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".pending-" });
          yield* fs.writeFile(path.join(pending, candidateName), candidate.bytes, { flag: "wx" });
          yield* fs.writeFile(path.join(pending, backupName), source.bytes, { flag: "wx" });
          const manifest = yield* encodeManifest({
            id,
            createdAt,
            projectId,
            kind: report.kind,
            revision: report.revision,
            source: source.path,
            candidate: candidate.path,
            candidateFile: candidateName,
            backupFile: backupName,
            fingerprints,
          });
          yield* fs.writeFileString(path.join(pending, "manifest.json"), manifest + "\n", {
            flag: "wx",
          });
          yield* fs.rename(pending, versionDir);
        }),
      ).pipe(Effect.mapError(() => error("Could not save the table export version.")));
      return {
        id,
        createdAt,
        path: path.join(versionDir, candidateName),
        backupPath: path.join(versionDir, backupName),
        report,
      };
    },
  );

  return GameTables.of({ inspect, stage, list });
});

export const layer = Layer.effect(GameTables, make);
