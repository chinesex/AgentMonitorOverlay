import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import * as Tables from "./tables.ts";

const layerTest = Tables.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-game-tables-state-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-game-tables-" });
  const project = path.join(root, "project");
  const data = path.join(root, "data");
  yield* fs.makeDirectory(project);
  return {
    data,
    project,
    fs,
    path,
    root,
    write: (file: string, contents: string) =>
      fs.writeFileString(path.join(project, file), contents),
  };
});

it.layer(layerTest)("game tables", (it) => {
  it.effect("compares locale columns, placeholders, fallback and extra keys", () =>
    Effect.gen(function* () {
      const { project, write } = yield* fixture;
      const tables = yield* Tables.GameTables;
      yield* write(
        "en.csv",
        'Key,English(en)\r\nwelcome,"Welcome, {0}"\r\nmissing,Missing\r\nfallback,Back\r\nempty,Back\r\n',
      );
      yield* write(
        "es.csv",
        'Key,Spanish(es),English(en)\nwelcome,"Hola, {1}",\nfallback,,Back\nempty,,\nnew,Nuevo,\n',
      );
      const report = yield* tables.inspect(project, {
        kind: "localization",
        source: "en.csv",
        candidate: "es.csv",
        sourceLocale: "en",
        targetLocale: "es",
        fallbackLocale: "en",
        maxLength: 8,
      });
      expect(report.rowCount).toBe(4);
      expect(report.issues.map(({ code }) => code)).toEqual([
        "placeholder_mismatch",
        "max_length",
        "fallback_used",
        "fallback_used",
        "fallback_used",
        "extra_translation",
      ]);
      expect(report.changes).toContainEqual({
        row: "welcome",
        kind: "changed",
        fields: [{ field: "Spanish(es)", before: "Welcome, {0}", after: "Hola, {1}" }],
      });
    }),
  );

  it.effect("reports duplicate dictionary keys and respects indexed and escaped placeholders", () =>
    Effect.gen(function* () {
      const { project, write } = yield* fixture;
      const tables = yield* Tables.GameTables;
      yield* write("en.json", '{"welcome":"{{Hello}} {0:N2} %2$s %1$d"}');
      yield* write("es.json", '{"welcome":"%1$d %2$s {0} {{Hola}}","welcome":"otro"}');
      const report = yield* tables.inspect(project, {
        kind: "localization",
        source: "en.json",
        candidate: "es.json",
      });
      expect(report.issues.map(({ code }) => code)).toEqual(["duplicate_key"]);
      yield* write("es.json", "{}");
      const missing = yield* tables.inspect(project, {
        kind: "localization",
        source: "en.json",
        candidate: "es.json",
      });
      expect(missing.issues.map(({ code, row }) => [code, row])).toEqual([
        ["missing_translation", "welcome"],
      ]);
    }),
  );

  it.effect("checks reference keys, ranges, probabilities and scalar row differences", () =>
    Effect.gen(function* () {
      const { project, write } = yield* fixture;
      const tables = yield* Tables.GameTables;
      yield* write("base.json", '[{"id":"a","chance":0.5,"value":2},{"id":"gone","value":1}]');
      yield* write(
        "new.json",
        '[{"id":"a","chance":1.2,"value":3,"item":"missing"},{"id":"new","chance":0,"value":"oops","item":"one"}]',
      );
      yield* write("items.csv", "item\none\n");
      const input = {
        kind: "balance" as const,
        source: "base.json",
        candidate: "new.json",
        rules: [
          { field: "chance", probability: true },
          { field: "value", min: 0, max: 2 },
          { field: "item", reference: { path: "items.csv", key: "item" } },
        ],
      };
      const report = yield* tables.inspect(project, input);
      expect(report.issues.map(({ code, row }) => [code, row])).toEqual([
        ["out_of_range", "a"],
        ["out_of_range", "a"],
        ["invalid_number", "new"],
        ["invalid_reference", "a"],
      ]);
      expect(report.changes.map(({ kind, row }) => [kind, row])).toEqual([
        ["changed", "a"],
        ["removed", "gone"],
        ["added", "new"],
      ]);
      expect(report.changes[0]?.fields).toContainEqual({ field: "value", before: 2, after: 3 });
      const failure = yield* Effect.flip(
        tables.stage(project, project, "a", input, report.revision),
      );
      expect(failure.message).toContain("validation errors");
    }),
  );

  it.effect("rejects stale exports and keeps version archives outside the project", () =>
    Effect.gen(function* () {
      const { project, data, fs, path, write } = yield* fixture;
      const tables = yield* Tables.GameTables;
      const input = {
        kind: "balance" as const,
        source: "base.csv",
        candidate: "candidate.csv",
        rules: [{ field: "item", reference: { path: "items.csv", key: "item" } }],
      };
      const source = "id,item\r\na,old\r\n";
      const candidate = "id,item\r\na,new\r\n";
      yield* write("base.csv", source);
      yield* write("candidate.csv", candidate);
      yield* write("items.csv", "item\nnew\n");
      const stale = yield* tables.inspect(project, input);
      yield* write("items.csv", "item\nnew\nother\n");
      const staleError = yield* Effect.flip(
        tables.stage(project, data, "one", input, stale.revision),
      );
      expect(staleError.message).toContain("changed");
      expect(yield* tables.list(data, "one")).toEqual([]);
      const report = yield* tables.inspect(project, input);
      expect(report.revision).toHaveLength(64);
      expect(report.revision).not.toEqual(stale.revision);
      const exported = yield* tables.stage(project, data, "one", input, report.revision);
      expect(yield* fs.readFileString(exported.path)).toBe(candidate);
      expect(yield* fs.readFileString(exported.backupPath)).toBe(source);
      expect(yield* fs.readFileString(path.join(project, "base.csv"))).toBe(source);
      expect(yield* fs.readFileString(path.join(project, "candidate.csv"))).toBe(candidate);
      expect(yield* tables.list(data, "one")).toEqual([
        expect.objectContaining({ id: exported.id, revision: report.revision }),
      ]);
      expect(yield* tables.list(data, "two")).toEqual([]);
    }),
  );

  it.effect("rejects unsafe and non-file paths", () =>
    Effect.gen(function* () {
      const { project, root, path, fs, write } = yield* fixture;
      const tables = yield* Tables.GameTables;
      yield* write("base.csv", "id,value\na,2\n");
      yield* fs.makeDirectory(path.join(project, "directory.csv"));
      yield* fs.writeFileString(path.join(root, "outside.csv"), "id,value\na,8\n");
      const inputs = [
        "../outside.csv",
        path.join(root, "outside.csv"),
        "dir\\a.csv",
        "directory.csv",
      ];
      if (symlinksSupported) {
        yield* fs.symlink(path.join(root, "outside.csv"), path.join(project, "escape.csv"));
        inputs.push("escape.csv");
      }
      for (const candidate of inputs) {
        const error = yield* Effect.flip(
          tables.inspect(project, {
            kind: "balance",
            source: "base.csv",
            candidate,
          }),
        );
        expect(error._tag).toBe("GameTableError");
      }
    }),
  );

  it.effect("keeps server secrets private even when the project contains the state directory", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tables = yield* Tables.GameTables;
      const privateFile = path.join(config.secretsDir, "private.json");
      const root = config.baseDir;
      yield* fs.writeFileString(path.join(root, "public.json"), '[{"id":"public"}]');
      yield* fs.makeDirectory(config.secretsDir, { recursive: true });
      yield* fs.writeFileString(privateFile, '[{"id":"private"}]');
      const error = yield* Effect.flip(
        tables.inspect(root, {
          kind: "balance",
          source: "public.json",
          candidate: path.relative(root, privateFile).split(path.sep).join("/"),
        }),
      );
      expect(error._tag).toBe("GameTableError");
    }),
  );
});
