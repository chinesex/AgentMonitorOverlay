import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import type { GameTableExport, GameTableReport, GameTableRequest, GameTableRule, GameTableVersion } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

type Issue = GameTableReport["issues"][number];
type Change = GameTableReport["changes"][number];
type FieldChange = Change["fields"][number];
type Cell = Exclude<FieldChange["before"], undefined>;
type Row = Record<string, Cell>;
type IssueSink = { push(issue: Issue): void };

interface TableFile {
  path: string;
  extension: ".csv" | ".json";
  bytes: Buffer;
  columns: string[];
  rows: Row[];
  localizationMap?: boolean;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CELLS = 100_000;
const MAX_ISSUE_DETAILS = 1_000;

function badTable(path: string, detail: string): HostError {
  return new HostError("bad_request", `${path}：${detail}`);
}

function csvRecords(text: string, path: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;
  let cells = 0;

  const endField = () => {
    if (++cells > MAX_CELLS) throw badTable(path, "表格最多支持 100,000 个单元格");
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
    else if (ch === '"' || afterQuote) throw badTable(path, `CSV 第 ${rows.length + 1} 条记录的引号无效`);
    else field += ch;
  }

  if (quoted) throw badTable(path, `CSV 第 ${rows.length + 1} 条记录的引号未闭合`);
  endRow();
  return rows;
}

function parseCsv(text: string, path: string): Pick<TableFile, "columns" | "rows"> {
  const [header, ...records] = csvRecords(text, path);
  const columns = header?.map((field) => field.trim()) ?? [];
  if (!columns.length || columns.some((column) => !column) || new Set(columns).size !== columns.length) {
    throw badTable(path, "CSV 首行需要唯一且非空的列名");
  }
  const rows = records.map((record, i) => {
    if (record.length !== columns.length) throw badTable(path, `CSV 第 ${i + 2} 条记录的列数与表头不一致`);
    return Object.fromEntries(columns.map((column, index) => [column, record[index]!]));
  });
  return { columns, rows };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isCell(value: unknown): value is Cell {
  return value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value);
}

function parseJson(text: string, path: string, localization: boolean): Pick<TableFile, "columns" | "rows" | "localizationMap"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badTable(path, "JSON 格式无效");
  }
  if (localization && isObject(parsed)) {
    // JSON.parse folds repeated keys into the last value. Retain each entry so the key check can report duplicates.
    const dictionary = text.trim().slice(1, -1).trim();
    const entry = /\s*("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")\s*(?:,|$)/gy;
    const rows: Row[] = [];
    while (entry.lastIndex < dictionary.length) {
      const pair = entry.exec(dictionary);
      if (!pair) throw badTable(path, "JSON 本地化字典的值需要是文本");
      rows.push({ key: JSON.parse(pair[1]!) as string, text: JSON.parse(pair[2]!) as string });
      if (rows.length * 2 > MAX_CELLS) throw badTable(path, "表格最多支持 100,000 个单元格");
    }
    return { columns: ["key", "text"], rows, localizationMap: true };
  }
  if (!Array.isArray(parsed)) throw badTable(path, localization ? "JSON 需要键值字典或对象数组" : "JSON 需要对象数组");
  const columns = new Set<string>();
  let cells = 0;
  const rows = parsed.map((row, index) => {
    if (!isObject(row)) throw badTable(path, `JSON 第 ${index + 1} 行需要是对象`);
    for (const [field, value] of Object.entries(row)) {
      if (++cells > MAX_CELLS) throw badTable(path, "表格最多支持 100,000 个单元格");
      if (!isCell(value)) throw badTable(path, `JSON 第 ${index + 1} 行的「${field}」需要是文本、有限数字、布尔值或 null`);
      columns.add(field);
    }
    return row as Row;
  });
  if (rows.length > MAX_CELLS) throw badTable(path, "表格最多支持 100,000 行");
  return { columns: [...columns], rows };
}

async function readTable(root: string, path: string, localization: boolean): Promise<TableFile> {
  const parts = path.split("/");
  const extension = extname(path).toLowerCase();
  if (parts.some((part) => !part || part === "." || part === ".." || /[\u0000-\u001f\\:*?"<>|]|[. ]$/.test(part))) {
    throw badTable(path, "请使用相对项目目录的文件路径，目录之间用 / 分隔");
  }
  if (extension !== ".csv" && extension !== ".json") throw badTable(path, "请选择 UTF-8 CSV 或 JSON 文件");

  let bytes: Buffer;
  try {
    const resolved = await realpath(join(root, ...parts));
    const inside = relative(root, resolved);
    if (!inside || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) throw badTable(path, "文件必须位于项目目录内");
    const handle = await open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const file = await handle.stat();
      if (!file.isFile()) throw badTable(path, "路径必须指向普通文件");
      if (file.size > MAX_FILE_BYTES) throw badTable(path, "文件最大支持 2 MiB");
      const buffer = Buffer.allocUnsafe(file.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const current = await handle.stat();
      if (offset !== file.size || current.size !== file.size || current.mtimeMs !== file.mtimeMs) {
        throw new HostError("conflict", `${path} 在读取过程中发生变化，请重新预览`);
      }
      bytes = buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw badTable(path, "无法读取项目中的表格文件");
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw badTable(path, "文件需要使用 UTF-8 编码");
  }
  const parsed = extension === ".csv" ? parseCsv(text, path) : parseJson(text, path, localization);
  return { path, extension, bytes, ...parsed };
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
    issues.push({ severity: "error", code: "missing_key_column", message: `${table.path} 找不到主键列`, field: key });
    return rows;
  }
  table.rows.forEach((row, i) => {
    const id = keyOf(cell(row, key));
    if (!id) {
      issues.push({ severity: "error", code: "missing_key", message: `${table.path} 第 ${i + 1} 行缺少主键`, row: String(i + 1), field: key });
    } else if (rows.has(id)) {
      issues.push({ severity: "error", code: "duplicate_key", message: `${table.path} 的主键「${id}」重复`, row: id, field: key });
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
  throw badTable(table.path, locale ? `找不到语言「${locale}」对应的列` : "请填写要检查的语言列");
}

function localeColumn(table: TableFile, locale: string): string | undefined {
  if (table.localizationMap) return undefined;
  const wanted = locale.toLowerCase();
  return column(table, locale) ?? table.columns.find((field) => /\(([^()]*)\)\s*$/.exec(field)?.[1]?.toLowerCase() === wanted);
}

function translated(row: Row | undefined, field: string): string | undefined {
  if (!row) return undefined;
  const value = cell(row, field);
  return typeof value === "string" && value.trim() ? value : undefined;
}

function placeholders(text: string): string {
  const tokens: string[] = [];
  let implicit = 0;
  for (const [, brace, position, printf] of text.matchAll(/\{\{|\}\}|%%|\{\s*([\p{L}\p{N}_][\p{L}\p{N}_.]*(?:\[[^\]{}]+\])*)\s*(?=[:}]|,\s*-?\d+\s*[:}])|%(?:(\d{1,9})\$)?[-+#0']{0,6}\d{0,9}(?:\.\d{1,9})?(?:hh|ll|[hlLzjt])?([diuoxXfFeEgGaAcsp])/gu)) {
    if (brace) tokens.push(`{${brace}}`);
    if (printf) tokens.push(`%${position ?? ++implicit}$${printf}`);
  }
  return tokens.sort().join("\u0000");
}

function localizationCheck(source: TableFile, candidate: TableFile, input: Extract<GameTableRequest, { kind: "localization" }>, issues: IssueSink): Change[] {
  if (input.maxLength !== undefined && (!Number.isSafeInteger(input.maxLength) || input.maxLength < 1)) {
    throw new HostError("bad_request", "译文长度上限需要是正整数");
  }
  const sourceKey = column(source, "key") ?? column(source, "id") ?? "key";
  const targetKey = column(candidate, "key") ?? column(candidate, "id") ?? "key";
  const sourceField = textColumn(source, sourceKey, input.sourceLocale);
  const targetField = textColumn(candidate, targetKey, input.targetLocale);
  const matchingFallback = input.fallbackLocale ? localeColumn(candidate, input.fallbackLocale) : undefined;
  const fallbackField = matchingFallback !== targetKey && matchingFallback !== targetField ? matchingFallback : undefined;
  const sourceFallback = !!input.fallbackLocale && input.sourceLocale?.toLowerCase() === input.fallbackLocale.toLowerCase();
  const sourceRows = indexed(source, sourceKey, issues);
  const targetRows = indexed(candidate, targetKey, issues);
  const changes: Change[] = [];

  for (const [id, row] of sourceRows) {
    const base = translated(row, sourceField);
    const target = targetRows.get(id);
    let translation = translated(target, targetField);
    const location = { row: id, field: targetField, locale: input.targetLocale };

    if (!base) issues.push({ severity: "error", code: "missing_source_translation", message: "原文为空或不是文本", row: id, field: sourceField, locale: input.sourceLocale });
    if (!target) changes.push({ row: id, kind: "removed", fields: [{ field: targetField, before: base }] });
    else if (translation !== base) changes.push({ row: id, kind: "changed", fields: [{ field: targetField, before: base, after: translation }] });
    if (!translation) {
      translation = fallbackField !== undefined ? translated(target, fallbackField) : sourceFallback ? base : undefined;
      if (translation) issues.push({ severity: "warning", code: "fallback_used", message: `目标译文为空，已有「${input.fallbackLocale}」回退文本`, ...location });
      else issues.push({ severity: "error", code: "missing_translation", message: "目标译文为空或缺少对应的条目", ...location });
    }
    if (!translation) continue;
    if (base && placeholders(base) !== placeholders(translation)) {
      issues.push({ severity: "error", code: "placeholder_mismatch", message: "译文占位符与原文不一致", ...location });
    }
    if (input.maxLength !== undefined && Array.from(translation).length > input.maxLength) {
      issues.push({ severity: "error", code: "max_length", message: `译文超过 ${input.maxLength} 个字符`, ...location });
    }
  }

  for (const [id, row] of targetRows) {
    if (sourceRows.has(id)) continue;
    issues.push({ severity: "warning", code: "extra_translation", message: "原表没有对应的条目", row: id, field: targetField, locale: input.targetLocale });
    changes.push({ row: id, kind: "added", fields: [{ field: targetField, after: translated(row, targetField) }] });
  }
  return changes;
}

function diffRows(source: Map<string, Row>, candidate: Map<string, Row>, sourceKey: string, targetKey: string): Change[] {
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
      if (old !== next) fields.push({ field, ...(old !== undefined ? { before: old } : {}), ...(next !== undefined ? { after: next } : {}) });
    }
    if (fields.length || !before || !after) changes.push({ row: id, kind: !before ? "added" : !after ? "removed" : "changed", fields });
  }
  return changes;
}

function numericCell(value: Cell | undefined): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

async function balanceCheck(
  source: TableFile, candidate: TableFile, input: Extract<GameTableRequest, { kind: "balance" }>, issues: IssueSink,
  load: (path: string) => Promise<TableFile>,
): Promise<Change[]> {
  const primaryKey = input.primaryKey ?? "id";
  const sourceKey = column(source, primaryKey) ?? primaryKey;
  const targetKey = column(candidate, primaryKey) ?? primaryKey;
  const sourceRows = indexed(source, sourceKey, issues);
  const targetRows = indexed(candidate, targetKey, issues);
  const references = new Map<TableFile, Map<string, Map<string, Row>>>();

  for (const rule of input.rules ?? []) {
    const min = rule.probability ? Math.max(0, rule.min ?? 0) : rule.min;
    const max = rule.probability ? Math.min(1, rule.max ?? 1) : rule.max;
    if ((min !== undefined && !Number.isFinite(min)) || (max !== undefined && !Number.isFinite(max)) || (min !== undefined && max !== undefined && min > max)) {
      throw new HostError("bad_request", `字段「${rule.field}」的数值范围无效`);
    }
    if (min === undefined && max === undefined && !rule.reference) continue;
    let reference: Map<string, Row> | undefined;
    if (rule.reference) {
      const table = await load(rule.reference.path);
      const key = column(table, rule.reference.key) ?? rule.reference.key;
      const indexes = references.get(table) ?? new Map<string, Map<string, Row>>();
      reference = indexes.get(key) ?? indexed(table, key, issues);
      indexes.set(key, reference);
      references.set(table, indexes);
    }
    const field = column(candidate, rule.field);
    if (!field) {
      if (candidate.columns.length) issues.push({ severity: "error", code: "missing_column", message: "候选表找不到规则对应的字段", field: rule.field });
      continue;
    }
    for (const [id, row] of targetRows) {
      const value = cell(row, field);
      if (min !== undefined || max !== undefined) {
        const number = numericCell(value);
        if (number === undefined) issues.push({ severity: "error", code: "invalid_number", message: "需要有限的十进制数值", row: id, field });
        else if ((min !== undefined && number < min) || (max !== undefined && number > max)) {
          const bound = min === undefined ? `小于或等于 ${max}` : max === undefined ? `大于或等于 ${min}` : `在 ${min} 到 ${max} 之间`;
          issues.push({ severity: "error", code: "out_of_range", message: `数值需${bound}`, row: id, field });
        }
      }
      if (reference && !reference.has(keyOf(value))) {
        issues.push({ severity: "error", code: "invalid_reference", message: `在「${rule.reference!.path}」中找不到引用的主键`, row: id, field });
      }
    }
  }
  return diffRows(sourceRows, targetRows, sourceKey, targetKey);
}

function ruleSignature(rule: GameTableRule): unknown[] {
  const ref = rule.reference;
  return [rule.field, rule.min ?? null, rule.max ?? null, rule.probability ?? false, ref ? [ref.path, ref.key] : null];
}

async function snapshot(root: string, input: GameTableRequest): Promise<{ source: TableFile; candidate: TableFile; report: GameTableReport }> {
  const project = await realpath(root).catch(() => {
    throw new HostError("bad_request", "项目文件夹不可用");
  });
  const files = new Map<string, Promise<TableFile>>();
  const load = (path: string) => {
    const cached = files.get(path);
    if (cached) return cached;
    const file = readTable(project, path, input.kind === "localization");
    files.set(path, file);
    return file;
  };
  const [source, candidate] = await Promise.all([load(input.source), load(input.candidate)]);
  const details: Issue[] = [];
  const omitted = { error: 0, warning: 0 };
  const issues = {
    push(issue: Issue) {
      if (details.length < MAX_ISSUE_DETAILS) details.push(issue);
      else omitted[issue.severity]++;
    },
  };
  const changes = input.kind === "localization"
    ? localizationCheck(source, candidate, input, issues)
    : await balanceCheck(source, candidate, input, issues, load);
  const options = input.kind === "localization"
    ? [input.sourceLocale ?? null, input.targetLocale ?? null, input.fallbackLocale ?? null, input.maxLength ?? null]
    : [input.primaryKey ?? "id", (input.rules ?? []).map(ruleSignature)];
  const hash = createHash("sha256").update(JSON.stringify([input.kind, input.source, input.candidate, options]));
  for (const path of [...files.keys()].sort()) {
    const { bytes } = await files.get(path)!;
    hash.update(JSON.stringify([path, bytes.length])).update(bytes);
  }
  if (omitted.error || omitted.warning) details.push({
    severity: omitted.error ? "error" : "warning", code: "issues_truncated",
    message: `还有 ${omitted.error} 条错误、${omitted.warning} 条警告`,
  });
  return { source, candidate, report: {
    kind: input.kind, source: source.path, candidate: candidate.path,
    revision: hash.digest("hex"), rowCount: candidate.rows.length, issues: details, changes,
  } };
}

export async function inspectGameTable(root: string, input: GameTableRequest): Promise<GameTableReport> {
  return (await snapshot(root, input)).report;
}

function exportDirectory(dataDir: string, workspaceId: string): string {
  return join(dataDir, "game-table-exports", createHash("sha256").update(workspaceId).digest("hex"));
}

export async function listGameTableExports(dataDir: string, workspaceId: string): Promise<GameTableVersion[]> {
  const directory = exportDirectory(dataDir, workspaceId);
  const entries = await readdir(directory, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  const names = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort().reverse();
  const versions: GameTableVersion[] = [];
  for (const id of names) {
    const versionDir = join(directory, id);
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(join(versionDir, "manifest.json"), "utf8"));
    } catch {
      continue;
    }
    if (!isObject(manifest) || manifest.id !== id || manifest.workspaceId !== workspaceId) continue;
    const { createdAt, kind, source, candidate, revision, candidateFile, backupFile } = manifest;
    if (typeof createdAt !== "string" || (kind !== "localization" && kind !== "balance") || typeof source !== "string" || typeof candidate !== "string" || typeof revision !== "string") continue;
    if ((candidateFile !== "candidate.csv" && candidateFile !== "candidate.json") || (backupFile !== "backup.csv" && backupFile !== "backup.json")) continue;
    versions.push({ id, createdAt, kind, source, candidate, revision, path: join(versionDir, candidateFile), backupPath: join(versionDir, backupFile) });
  }
  return versions;
}

export async function stageGameTable(root: string, dataDir: string, workspaceId: string, input: GameTableRequest, expectedRevision?: string): Promise<GameTableExport> {
  const { source, candidate, report } = await snapshot(root, input);
  if (expectedRevision !== undefined && expectedRevision !== report.revision) {
    throw new HostError("conflict", "表格、引用文件或校验条件已变化，请重新预览");
  }
  if (report.issues.some((issue) => issue.severity === "error")) {
    throw new HostError("bad_request", "还有表格校验错误，请处理后重新预览");
  }
  const createdAt = new Date().toISOString();
  const id = `${createdAt.replaceAll(":", "-")}-${randomUUID()}`;
  const projectDir = exportDirectory(dataDir, workspaceId);
  const versionDir = join(projectDir, id);
  const candidateName = `candidate${candidate.extension}`;
  const backupName = `backup${source.extension}`;
  await mkdir(projectDir, { recursive: true });
  const pending = await mkdtemp(join(projectDir, ".pending-"));
  try {
    await writeFile(join(pending, candidateName), candidate.bytes, { flag: "wx" });
    await writeFile(join(pending, backupName), source.bytes, { flag: "wx" });
    await writeFile(join(pending, "manifest.json"), JSON.stringify({
      id, createdAt, workspaceId, kind: report.kind, revision: report.revision,
      source: source.path, candidate: candidate.path, candidateFile: candidateName, backupFile: backupName,
    }, null, 2) + "\n", { flag: "wx" });
    await rename(pending, versionDir);
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
  return { id, createdAt, path: join(versionDir, candidateName), backupPath: join(versionDir, backupName), report };
}
