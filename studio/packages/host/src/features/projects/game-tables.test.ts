import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GameTableRequest } from "@amo-studio/protocol";
import { inspectGameTable, listGameTableExports, stageGameTable } from "./game-tables.js";

let sandbox: string;
let project: string;
let data: string;

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "amo-studio-test-game-tables-"));
  project = join(sandbox, "project");
  data = join(sandbox, "data");
  await mkdir(project);
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
});

async function table(name: string, contents: string): Promise<void> {
  await writeFile(join(project, name), contents, "utf8");
}

const balance = { kind: "balance", source: "base.json", candidate: "candidate.json" } satisfies GameTableRequest;

describe("game project table checks", () => {
  it("parses Unity-style quoted CSV and checks each configured locale", async () => {
    await table("locale.csv", '\uFEFFKey,en,zh,ja\r\nintro,"Hello, {0}!","你好, {1}!",こんにちは\r\nquit,Quit,,終了\r\nlong,Done,再试一次啊,完了\r\nquotes,"He said ""Hi""\r\nLater",好,好\r\nnone,Missing,,\r\n');
    const report = await inspectGameTable(project, { kind: "localization", source: "locale.csv", candidate: "locale.csv", sourceLocale: "en", targetLocale: "zh", fallbackLocale: "ja", maxLength: 4 });
    expect(report.rowCount).toBe(5);
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "placeholder_mismatch", row: "intro", locale: "zh", severity: "error" }),
      expect.objectContaining({ code: "fallback_used", row: "quit", locale: "zh", severity: "warning" }),
      expect.objectContaining({ code: "max_length", row: "long", locale: "zh", severity: "error" }),
      expect.objectContaining({ code: "missing_translation", row: "none", locale: "zh", severity: "error" }),
    ]));
  });

  it("compares flat JSON translations with escaped literals and reordered placeholders", async () => {
    await table("en.json", '{"score":"{{literal}} {0:N2} {name} %2$s","missing":"Missing","blank":""}');
    await table("ja.json", '{"score":"{name} %2$s {0:N2}","extra":"追加","blank":"空"}');
    const report = await inspectGameTable(project, { kind: "localization", source: "en.json", candidate: "ja.json", targetLocale: "ja" });
    expect(report.issues.map((issue) => [issue.code, issue.row])).toEqual([
      ["missing_translation", "missing"], ["missing_source_translation", "blank"], ["extra_translation", "extra"],
    ]);
  });

  it("reports duplicate keys in a flat localization map before JSON can overwrite them", async () => {
    await table("en.json", '{"intro":"One","in\\u0074ro":"Two"}');
    await table("ja.json", '{"intro":"一"}');
    const report = await inspectGameTable(project, { kind: "localization", source: "en.json", candidate: "ja.json" });
    expect(report.issues).toContainEqual(expect.objectContaining({ code: "duplicate_key", row: "intro", severity: "error" }));
  });

  it("rejects a non-string translation hidden by a repeated JSON key", async () => {
    await table("en.json", '{"intro":{"nested":"One"},"intro":"Two"}');
    await table("ja.json", '{"intro":"一"}');
    await expect(inspectGameTable(project, { kind: "localization", source: "en.json", candidate: "ja.json" })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("checks the actual fallback column in a candidate Unity locale table", async () => {
    await table("en.json", '{"intro":"Hello, {name}"}');
    await table("candidate.csv", "Key,Id,English(en),Japanese(ja)\nintro,0,Changed {player},\n");
    const report = await inspectGameTable(project, { kind: "localization", source: "en.json", candidate: "candidate.csv", sourceLocale: "en", targetLocale: "ja", fallbackLocale: "en" });
    expect(report.issues).toContainEqual(expect.objectContaining({ code: "placeholder_mismatch", row: "intro", severity: "error" }));
  });

  it("keeps exports blocked when preview caps details before reaching a validation error", async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => `key-${i},{name},`).join("\n");
    await table("locales.csv", `Key,en,ja\n${rows}\nlast,{name},{other}\n`);
    const request: GameTableRequest = { kind: "localization", source: "locales.csv", candidate: "locales.csv", sourceLocale: "en", targetLocale: "ja", fallbackLocale: "en" };
    const report = await inspectGameTable(project, request);
    expect(report.issues).toHaveLength(1001);
    expect(report.issues.at(-1)).toMatchObject({ code: "issues_truncated", severity: "error" });
    await expect(stageGameTable(project, data, "project-1", request, report.revision)).rejects.toMatchObject({ code: "bad_request" });
  });

  it("reports stable row changes and validates numeric rules and foreign keys", async () => {
    await table("base.json", '[{"id":"a","hp":10,"chance":0.4,"reward":"gold"},{"id":"b","hp":5}]');
    await table("candidate.json", '[{"id":"a","hp":12,"chance":1.25,"reward":"missing"},{"id":"c","hp":"=2+3"},{"id":"c","hp":5},{"id":"","hp":4}]');
    await table("rewards.csv", "key,name\ngold,Gold\n");
    const report = await inspectGameTable(project, { ...balance, rules: [{ field: "hp", min: 0, max: 10 }, { field: "chance", probability: true }, { field: "reward", reference: { path: "rewards.csv", key: "key" } }] });
    expect(report.changes).toEqual([
      { row: "a", kind: "changed", fields: [{ field: "hp", before: 10, after: 12 }, { field: "chance", before: 0.4, after: 1.25 }, { field: "reward", before: "gold", after: "missing" }] },
      { row: "b", kind: "removed", fields: [{ field: "hp", before: 5 }] },
      { row: "c", kind: "added", fields: [{ field: "hp", after: "=2+3" }] },
    ]);
    expect(report.issues.map((issue) => [issue.code, issue.row, issue.field])).toEqual(expect.arrayContaining([
      ["out_of_range", "a", "hp"], ["out_of_range", "a", "chance"], ["invalid_reference", "a", "reward"],
      ["invalid_number", "c", "hp"], ["duplicate_key", "c", "id"], ["missing_key", "4", "id"],
    ]));
  });

  it.each(["../secret.json", "tables/../candidate.json", "./candidate.json", "C:/outside.json", "nested\\candidate.json", "base.json:secret.json"])("rejects a noncanonical path %s", async (candidate) => {
    await table("base.json", '[]');
    await expect(inspectGameTable(project, { ...balance, candidate })).rejects.toMatchObject({ code: "bad_request" });
  });

  it.skipIf(process.platform === "win32")("rejects a symbolic directory whose canonical path escapes the project", async () => {
    await table("base.json", '[]');
    await writeFile(join(sandbox, "candidate.json"), '[]');
    await symlink(sandbox, join(project, "alias"), "dir");
    await expect(inspectGameTable(project, { ...balance, candidate: "alias/candidate.json" })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("rejects CSV that would silently shift fields or spreadsheets that are not CSV files", async () => {
    await table("base.csv", "id,name\na,A\n");
    await table("broken.csv", 'id,name\na,"not closed\n');
    await table("data.xlsx", "id,name\na,A\n");
    await expect(inspectGameTable(project, { kind: "balance", source: "base.csv", candidate: "broken.csv" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(inspectGameTable(project, { kind: "balance", source: "base.csv", candidate: "data.xlsx" })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("stages independent candidate versions with byte-exact baseline backups", async () => {
    await table("base.json", '[{"id":1,"value":10}]\n');
    await table("candidate.json", '[{"id":1,"value":20}]\r\n');
    const first = await stageGameTable(project, data, "project-1", balance);
    await table("candidate.json", '[{"id":1,"value":30}]\n');
    const second = await stageGameTable(project, data, "project-1", balance);
    expect(first.id).not.toBe(second.id);
    expect(await readFile(first.path, "utf8")).toBe('[{"id":1,"value":20}]\r\n');
    expect(await readFile(second.path, "utf8")).toBe('[{"id":1,"value":30}]\n');
    expect(await readFile(first.backupPath, "utf8")).toBe('[{"id":1,"value":10}]\n');
    expect(await readFile(join(project, "base.json"), "utf8")).toBe('[{"id":1,"value":10}]\n');
  });

  it("leaves no export version when candidate checks fail", async () => {
    await mkdir(data);
    await table("base.json", '[{"id":"a","chance":0.25}]');
    await table("candidate.json", '[{"id":"a","chance":-0.25}]');
    await expect(stageGameTable(project, data, "project-1", { ...balance, rules: [{ field: "chance", probability: true }] })).rejects.toMatchObject({ code: "bad_request" });
    expect(await readdir(data)).toEqual([]);
  });

  it("requires a fresh preview when a reference changes after inspection", async () => {
    await mkdir(data);
    await table("base.json", '[{"id":"a","reward":"gold"}]');
    await table("candidate.json", '[{"id":"a","reward":"silver"}]');
    await table("rewards.csv", "id,name\ngold,Gold\nsilver,Silver\n");
    const request: GameTableRequest = { ...balance, rules: [{ field: "reward", reference: { path: "rewards.csv", key: "id" } }] };
    const preview = await inspectGameTable(project, request);
    await table("rewards.csv", "id,name\ngold,Gold\nsilver,New label\n");
    await expect(stageGameTable(project, data, "project-1", request, preview.revision)).rejects.toMatchObject({ code: "conflict" });
    expect(await readdir(data)).toEqual([]);
  });

  it("lists published version metadata and rollback backups for the requested project only", async () => {
    await table("base.json", '[{"id":"a","value":5}]');
    await table("candidate.json", '[{"id":"a","value":10}]');
    expect(await listGameTableExports(data, "project-1")).toEqual([]);
    const first = await stageGameTable(project, data, "project-1", balance);
    const second = await stageGameTable(project, data, "project-1", balance);
    await stageGameTable(project, data, "project-2", balance);
    const versions = await listGameTableExports(data, "project-1");
    expect(versions.map((version) => version.id)).toEqual([first.id, second.id].sort().reverse());
    expect(versions.find((version) => version.id === first.id)).toMatchObject({ path: first.path, backupPath: first.backupPath, source: "base.json", candidate: "candidate.json", kind: "balance", revision: first.report.revision });
    expect(await readFile(versions[0]!.backupPath, "utf8")).toBe('[{"id":"a","value":5}]');
  });
});
