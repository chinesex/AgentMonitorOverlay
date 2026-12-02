import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { BuildRun, ProjectBuildConfig, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { ProjectBuilds } from "./builds.js";

let root: string;
let dataDir: string;
let releaseFile: string;
let builds: ProjectBuilds;
let alpha: Workspace;
let beta: Workspace;

function workspace(name: string): Workspace {
  const path = join(root, name);
  mkdirSync(path);
  return { id: name, name, path, createdAt: new Date().toISOString() };
}

function config(patch: Partial<ProjectBuildConfig> = {}): ProjectBuildConfig {
  return { command: process.execPath, args: ["-e", ""], cwd: ".", outputDir: "out", target: "test", market: "测试", env: {}, ...patch };
}

function getBuild(ws: Workspace, id: string): BuildRun {
  return builds.list(ws).find((run) => run.id === id)!;
}

async function completed(ws: Workspace, run: BuildRun): Promise<BuildRun> {
  await expect.poll(() => getBuild(ws, run.id)?.status, { timeout: 5000 }).toMatch(/^(succeeded|failed)$/);
  return getBuild(ws, run.id);
}

function commit(cwd: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=AMO Test", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "--allow-empty", "-qm", "Build fixture");
  return git("rev-parse", "HEAD");
}

const heldCommand = `
  const { existsSync } = require("node:fs");
  const timer = setInterval(() => { if (existsSync(process.argv[1])) clearInterval(timer); }, 10);
`;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "amo-studio-test-builds-")));
  dataDir = join(root, "host");
  releaseFile = join(root, "release");
  builds = new ProjectBuilds(dataDir);
  alpha = workspace("alpha");
  beta = workspace("beta");
});

afterEach(async () => {
  writeFileSync(releaseFile, "");
  await expect.poll(() => [alpha, beta].flatMap((ws) => builds.list(ws)).some((run) => run.status === "queued" || run.status === "running"), { timeout: 5000 }).toBe(false);
  removeTempDir(root);
});

it("persists a build's Git revision, output and both log streams under its project", async () => {
  const revision = commit(alpha.path);
  mkdirSync(join(alpha.path, "tools"));
  const literal = "two words; & echo literal";
  const run = builds.start(alpha, config({
    cwd: "tools",
    target: "Android",
    args: ["-e", `
      const { join } = require("node:path");
      const { writeFileSync } = require("node:fs");
      writeFileSync(join(process.env.AMO_BUILD_OUTPUT_DIR, "sample.apk"), JSON.stringify({
        cwd: process.cwd(), value: process.env.BUILD_FLAVOR, arg: process.argv[1]
      }));
      process.stdout.write("stdout sentinel\\n");
      process.stderr.write("stderr sentinel\\n");
    `, "--", literal],
    env: { BUILD_FLAVOR: "internal", AMO_BUILD_OUTPUT_DIR: beta.path },
  }));

  const result = await completed(alpha, run);
  expect(result).toMatchObject({ status: "succeeded", target: "Android", market: "测试", commit: revision, artifacts: ["sample.apk"] });
  expect(result.finishedAt).toBeDefined();
  expect(dirname(result.outputDir)).toBe(join(alpha.path, "out"));
  expect(JSON.parse(readFileSync(join(result.outputDir, "sample.apk"), "utf8"))).toEqual({ cwd: join(alpha.path, "tools"), value: "internal", arg: literal });

  const reopened = new ProjectBuilds(dataDir);
  expect(reopened.list(alpha)).toEqual([result]);
  expect(reopened.tail(alpha, run.id)).toContain("stdout sentinel");
  expect(reopened.tail(alpha, run.id)).toContain("stderr sentinel");
  expect(reopened.list(beta)).toEqual([]);
  expect(() => reopened.tail(beta, run.id)).toThrow();
  expect(() => reopened.tail(alpha, "../alpha")).toThrow();
});

it("queues builds sharing a canonical project or output root and runs unrelated projects independently", async () => {
  const output = join(root, "shared output");
  const alias = join(root, "alias");
  mkdirSync(output);
  symlinkSync(output, alias, "junction");
  const first = builds.start(alpha, config({
    outputDir: output,
    args: ["-e", heldCommand, "--", releaseFile],
  }));
  const sameProject = builds.start(alpha, config());
  const sameOutputTree = builds.start(beta, config({ outputDir: join(alias, "nested") }));
  const unrelated = workspace("gamma");
  const independent = builds.start(unrelated, config());

  expect(getBuild(alpha, first.id).status).toBe("running");
  expect(getBuild(alpha, sameProject.id).status).toBe("queued");
  expect(getBuild(beta, sameOutputTree.id).status).toBe("queued");
  expect((await completed(unrelated, independent)).status).toBe("succeeded");

  writeFileSync(releaseFile, "");
  const results = await Promise.all([completed(alpha, first), completed(alpha, sameProject), completed(beta, sameOutputTree)]);
  expect(results.map((run) => run.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  expect(new Set(results.map((run) => run.outputDir)).size).toBe(3);
  expect(dirname(results[2]!.outputDir)).toBe(join(output, "nested"));
});

it("rejects working directories outside the project, including links to sibling projects", () => {
  const link = join(alpha.path, "linked");
  symlinkSync(beta.path, link, "junction");
  expect(() => builds.start(alpha, config({ cwd: "../beta" }))).toThrow();
  expect(() => builds.start(alpha, config({ cwd: link }))).toThrow();
  expect(builds.list(alpha)).toEqual([]);
});

it("records subprocess failure and releases the project for its next build", async () => {
  const failed = builds.start(alpha, config({ args: ["-e", `process.stderr.write("compiler diagnostic"); process.exit(13);`] }));
  const next = builds.start(alpha, config());
  expect(await completed(alpha, failed)).toMatchObject({ status: "failed", error: expect.stringContaining("13") });
  expect(builds.tail(alpha, failed.id)).toContain("compiler diagnostic");
  expect((await completed(alpha, next)).status).toBe("succeeded");
});

it("marks unfinished records interrupted when the Host reopens them", async () => {
  const run = builds.start(alpha, config({ args: ["-e", heldCommand, "--", releaseFile] }));
  const queued = builds.start(alpha, config());
  expect(getBuild(alpha, run.id).status).toBe("running");
  expect(getBuild(alpha, queued.id).status).toBe("queued");
  expect(new ProjectBuilds(dataDir).list(alpha)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: run.id, status: "interrupted", finishedAt: expect.any(String) }),
    expect.objectContaining({ id: queued.id, status: "interrupted", finishedAt: expect.any(String) }),
  ]));
  expect(new ProjectBuilds(dataDir).list(alpha).map((entry) => entry.status)).toEqual(["interrupted", "interrupted"]);
  writeFileSync(releaseFile, "");
  await Promise.all([completed(alpha, run), completed(alpha, queued)]);
});

it("interrupts active and queued builds when the Host shuts down", async () => {
  const run = builds.start(alpha, config({ args: ["-e", `process.stdout.write("started"); ${heldCommand}`, "--", releaseFile] }));
  const queued = builds.start(alpha, config());
  await expect.poll(() => builds.tail(alpha, run.id), { timeout: 5000 }).toContain("started");

  await builds.close();

  const reopened = new ProjectBuilds(dataDir);
  expect(reopened.list(alpha)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: run.id, status: "interrupted", finishedAt: expect.any(String) }),
    expect.objectContaining({ id: queued.id, status: "interrupted", finishedAt: expect.any(String) }),
  ]));
  expect(existsSync(queued.outputDir)).toBe(false);
  expect(reopened.tail(alpha, run.id)).toContain("started");
  expect(() => builds.start(alpha, config())).toThrow();
});

it("copies an existing Android artifact into a distinct recorded output and rejects outside files", async () => {
  const revision = commit(alpha.path);
  const input = { path: "client release.AAB", outputDir: "recorded", target: "Android", market: "Google Play" };
  writeFileSync(join(alpha.path, input.path), "artifact contents");
  writeFileSync(join(beta.path, "outside.apk"), "outside");
  symlinkSync(beta.path, join(alpha.path, "linked"), "junction");
  await expect(builds.importArtifact(alpha, { ...input, path: join(beta.path, "outside.apk") })).rejects.toThrow();
  await expect(builds.importArtifact(alpha, { ...input, path: "linked/outside.apk" })).rejects.toThrow();
  await expect(builds.importArtifact(alpha, { ...input, outputDir: "" })).rejects.toThrow();

  const receipt = await builds.importArtifact(alpha, input);
  const result = await completed(alpha, receipt);
  expect(result).toMatchObject({ status: "succeeded", commit: revision, market: "Google Play" });
  expect(dirname(result.outputDir)).toBe(join(alpha.path, "recorded"));
  expect(readFileSync(join(result.outputDir, input.path), "utf8")).toBe("artifact contents");
  expect(builds.tail(alpha, result.id)).toContain(input.path);
});

it("rejects a queued output path that was redirected to a different directory", async () => {
  const first = builds.start(alpha, config({ args: ["-e", heldCommand, "--", releaseFile] }));
  const queued = builds.start(alpha, config({ outputDir: "pending/exports" }));
  expect(getBuild(alpha, queued.id).status).toBe("queued");
  symlinkSync(beta.path, join(alpha.path, "pending"), "junction");

  writeFileSync(releaseFile, "");
  expect((await completed(alpha, first)).status).toBe("succeeded");
  expect((await completed(alpha, queued)).status).toBe("failed");
  expect(existsSync(join(beta.path, "exports"))).toBe(false);
});

it("reads a bounded tail of a large UTF-8 build log", async () => {
  const run = builds.start(alpha, config({ args: ["-e", `process.stdout.write("old line\\n" + "字".repeat(30_000) + "\\nlast line");`] }));
  expect((await completed(alpha, run)).status).toBe("succeeded");
  const tail = builds.tail(alpha, run.id);
  expect(tail.endsWith("\nlast line")).toBe(true);
  expect(tail).not.toContain("old line");
  expect(tail).not.toContain("\uFFFD");
  expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(64 * 1024);
});


it("reports Android commands without an APK or AAB as failed even if they exit zero", async () => {
  const run = builds.start(alpha, config({ target: "Android" }));
  expect(await completed(alpha, run)).toMatchObject({ status: "failed", error: expect.stringContaining("没有 APK 或 AAB") });
});

it("refuses a competing build while a prior Host's recorded process group is still alive", async () => {
  const run = builds.start(alpha, config({ args: ["-e", `process.stdout.write("started"); ${heldCommand}`, "--", releaseFile] }));
  await expect.poll(() => builds.tail(alpha, run.id)).toContain("started");
  const restarted = new ProjectBuilds(dataDir);
  expect(() => restarted.start(alpha, config())).toThrow(/上一次构建的进程/);
  writeFileSync(releaseFile, "");
  await completed(alpha, run);
  const next = restarted.start(alpha, config());
  await expect.poll(() => restarted.list(alpha).find((entry) => entry.id === next.id)?.status).toBe("succeeded");
});
