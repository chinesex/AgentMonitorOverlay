import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { firstOnPath } from "@amo-studio/locate";
import { isCommon, isObjectId, type BuildRun, type ProjectArtifactImport, type ProjectBuildConfig, type Workspace } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { hostOnlyEnv } from "../../runtime/agent-env.js";
import { lowerAgentPriority } from "../../runtime/priority.js";

const OUTPUT_ENV = "AMO_BUILD_OUTPUT_DIR";
const LOG_TAIL_BYTES = 64 * 1024;
const RUN_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const BASE_ENV = /^(PATH|HOME|USER|USERNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|COMMONPROGRAMFILES(?:\(X86\))?|SYSTEMDRIVE|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_\w+)$/i;
const HOST_STOPPED = "Host 停止，未能确认构建结果";

type BuildAction =
  | { kind: "command"; cwd: string; command: string; args: string[]; env: Record<string, string> }
  | { kind: "import"; source: string; name: string };

interface Job {
  run: BuildRun;
  record: string;
  project: string;
  output: string;
  action: BuildAction;
  abort: AbortController;
}

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException).code;
const samePath = (a: string, b: string) => relative(a, b) === "";
const inside = (path: string, root: string): boolean => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const overlaps = (a: Pick<Job, "project" | "output">, b: Pick<Job, "project" | "output">): boolean => [a.project, a.output].some((p) => [b.project, b.output].some((q) => inside(p, q) || inside(q, p)));
const unfinished = (run: BuildRun) => run.status === "queued" || run.status === "running";
const validPath = (value: string): boolean => value.trim().length > 0 && value.length <= 4096 && !value.includes("\0");

/** Resolves aliases even when the final directories have not been created yet. */
function canonicalDirectory(path: string, label: string, allowMissing = false): string {
  try {
    const real = realpathSync.native(path);
    if (statSync(real).isDirectory()) return real;
  } catch (err) {
    const parent = dirname(path);
    if (allowMissing && errorCode(err) === "ENOENT" && path !== parent && !lstatSync(path, { throwIfNoEntry: false })) {
      return join(canonicalDirectory(parent, label, true), basename(path));
    }
  }
  throw new HostError("bad_request", `${label}不可用：${path}`);
}

function projectDirectory(workspace: Workspace): string {
  if (isCommon(workspace) || workspace.archivedAt) throw new HostError("conflict", "请选择未归档的项目");
  return canonicalDirectory(workspace.path, "项目目录");
}

function artifactPath(path: string, project: string): string {
  try {
    const real = realpathSync.native(path);
    if (inside(real, project) && /^\.(apk|aab)$/i.test(extname(real)) && statSync(real).isFile()) return real;
  } catch {
    // A missing file and a file outside the project both need a new selection.
  }
  throw new HostError("bad_request", "请选择项目目录内的 APK 或 AAB 文件");
}

function processEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const envKey = (key: string) => process.platform === "win32" ? key.toUpperCase() : key;
  const entries = new Map<string, [string, string]>();
  for (const [key, value] of Object.entries(process.env)) {
    if (BASE_ENV.test(key) && value !== undefined) entries.set(envKey(key), [key, value]);
  }
  for (const [key, value] of Object.entries(extra)) {
    if (key.toUpperCase() !== OUTPUT_ENV && !hostOnlyEnv(key)) entries.set(envKey(key), [key, value]);
  }
  return Object.fromEntries(entries.values());
}

function readCommit(project: string, signal: AbortSignal): Promise<string | undefined> {
  const env = processEnvironment();
  const git = firstOnPath(process.platform === "win32" ? ["git.exe"] : ["git"], env);
  if (!git) return Promise.resolve(undefined);
  return new Promise((done) => {
    execFile(resolve(git), ["rev-parse", "--verify", "HEAD"], { cwd: project, env, signal, encoding: "utf8", maxBuffer: 4096, timeout: 5000, windowsHide: true }, (err, stdout) => {
      const commit = stdout.trim();
      done(!err && isObjectId(commit) ? commit : undefined);
    });
  });
}

interface BuildLease {
  pid: number;
  project: string;
  output: string;
}

function processStillRunning(pid: number): boolean {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) !== "ESRCH";
  }
}

function androidArtifacts(outputDir: string): string[] {
  const files = readdirSync(outputDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(apk|aab)$/i.test(extname(entry.name)))
    .map((entry) => relative(outputDir, join(entry.parentPath, entry.name)))
    .sort();
  if (!files.length) throw new Error("构建命令已退出，但本次产物目录没有 APK 或 AAB。请检查脚本是否使用 AMO_BUILD_OUTPUT_DIR。");
  return files;
}

function writeRecord<T>(file: string, run: T): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, JSON.stringify(run));
  renameSync(temp, file);
}

function readRecord(file: string): BuildRun | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as BuildRun;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return undefined;
    throw err;
  }
}

async function stopCommand(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    return new Promise((done) => {
      execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { timeout: 5000, windowsHide: true }, (err) => {
        if (err) child.kill();
        done();
      });
    });
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

async function runCommand(action: Extract<BuildAction, { kind: "command" }>, outputDir: string, logFile: string, signal: AbortSignal, launched: (pid: number) => void): Promise<void> {
  const log = openSync(logFile, "a");
  let stopping: Promise<void> | undefined;
  try {
    await new Promise<void>((done, fail) => {
      const child = spawn(action.command, action.args, {
        cwd: action.cwd,
        stdio: ["ignore", log, log],
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32", // Give the entire build a process group to stop during Host shutdown.
        env: { ...processEnvironment(action.env), [OUTPUT_ENV]: outputDir },
      });
      lowerAgentPriority(child.pid);
      const abort = () => { stopping = stopCommand(child); };
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", fail);
      child.once("close", (code, exitSignal) => {
        signal.removeEventListener("abort", abort);
        if (code === 0) done();
        else fail(new Error(exitSignal ? `构建进程被 ${exitSignal} 终止` : `构建进程退出码 ${code}`));
      });
      if (child.pid) {
        try {
          launched(child.pid);
        } catch (err) {
          abort();
          fail(err);
        }
      }
    });
  } finally {
    try {
      await stopping;
    } finally {
      closeSync(log);
    }
  }
}

/** Host-owned build history. Project and output directories are locked together while each job runs. */
export class ProjectBuilds {
  private readonly root: string;
  private readonly leases: string;
  private readonly active = new Map<Job, Promise<void>>();
  private queue: Job[] = [];
  private closing: Promise<void> | undefined;

  constructor(dataDir: string) {
    this.root = join(dataDir, "project-builds");
    this.leases = join(this.root, "leases");
  }

  private history(workspace: Workspace): string {
    return join(this.root, createHash("sha256").update(workspace.id).digest("hex"));
  }

  list(workspace: Workspace): BuildRun[] {
    const history = this.history(workspace);
    const tracked = new Set([...this.active.keys(), ...this.queue].map((job) => job.run.id));
    let entries;
    try {
      entries = readdirSync(history, { withFileTypes: true });
    } catch (err) {
      if (errorCode(err) === "ENOENT") return [];
      throw err;
    }
    const runs: BuildRun[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
      const file = join(history, entry.name, "run.json");
      const run = readRecord(file);
      if (!run) continue;
      if (unfinished(run) && !tracked.has(run.id)) {
        run.status = "interrupted";
        run.finishedAt = new Date().toISOString();
        run.error = HOST_STOPPED;
        writeRecord(file, run);
      }
      runs.push(run);
    }
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  start(workspace: Workspace, config: ProjectBuildConfig): BuildRun {
    const project = projectDirectory(workspace);
    const cwd = canonicalDirectory(resolve(project, config.cwd), "构建工作目录");
    if (!inside(cwd, project)) throw new HostError("bad_request", "构建工作目录必须在项目目录内");
    return this.enqueue(workspace, project, config, { kind: "command", cwd, command: config.command, args: [...config.args], env: { ...config.env } });
  }

  async importArtifact(workspace: Workspace, input: ProjectArtifactImport): Promise<BuildRun> {
    if (!validPath(input.path)) throw new HostError("bad_request", "产物路径无效");
    const project = projectDirectory(workspace);
    const source = artifactPath(resolve(project, input.path), project);
    return this.enqueue(workspace, project, input, { kind: "import", source, name: basename(source) });
  }

  get pendingCount(): number {
    return this.active.size + this.queue.length;
  }

  close(): Promise<void> {
    return this.closing ??= this.stop();
  }

  private async stop(): Promise<void> {
    for (const job of this.active.keys()) job.abort.abort();
    for (const { run, record } of this.queue.splice(0)) {
      run.status = "interrupted";
      run.finishedAt = new Date().toISOString();
      run.error = HOST_STOPPED;
      try {
        writeRecord(record, run);
      } catch (err) {
        console.error("Failed to persist project build", run.id, err);
      }
    }
    await Promise.all(this.active.values());
  }

  tail(workspace: Workspace, id: string): string {
    if (!RUN_ID.test(id)) throw new HostError("not_found", "找不到此项目的构建记录");
    const dir = join(this.history(workspace), id);
    if (!readRecord(join(dir, "run.json"))) throw new HostError("not_found", "找不到此项目的构建记录");
    let fd: number;
    try {
      fd = openSync(join(dir, "build.log"), "r");
    } catch (err) {
      if (errorCode(err) === "ENOENT") return "";
      throw err;
    }
    try {
      const start = Math.max(0, fstatSync(fd).size - LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(LOG_TAIL_BYTES);
      const bytes = readSync(fd, buffer, 0, buffer.length, start);
      let first = 0;
      if (start > 0) while (first < bytes && (buffer[first]! & 0xc0) === 0x80) first++;
      return new StringDecoder("utf8").write(buffer.subarray(first, bytes));
    } finally {
      closeSync(fd);
    }
  }

  private enqueue(workspace: Workspace, project: string, input: Pick<ProjectBuildConfig, "target" | "market" | "outputDir">, action: BuildAction): BuildRun {
    if (this.closing) throw new HostError("conflict", "Host 正在停止");
    if (!validPath(input.outputDir)) throw new HostError("bad_request", "构建输出目录无效");
    if (!input.target.trim() || input.target.length > 100 || input.market.length > 100) throw new HostError("bad_request", "构建目标或市场无效");
    const output = canonicalDirectory(resolve(project, input.outputDir), "构建输出目录", true);
    this.checkLeases({ project, output });
    const id = randomUUID();
    const dir = join(this.history(workspace), id);
    const run: BuildRun = { id, status: "queued", target: input.target, market: input.market, outputDir: join(output, id), createdAt: new Date().toISOString() };
    const record = join(dir, "run.json");
    mkdirSync(dir, { recursive: true });
    writeRecord(record, run);
    this.queue.push({ run, record, project, output, action, abort: new AbortController() });
    this.drain();
    return { ...run };
  }

  private checkLeases(paths: Pick<Job, "project" | "output">): void {
    const owned = new Set([...this.active.keys()].map(({ run }) => run.id));
    let entries;
    try { entries = readdirSync(this.leases, { withFileTypes: true }); }
    catch (err) { if (errorCode(err) === "ENOENT") return; throw err; }
    for (const name of entries) {
      const id = name.name.slice(0, -5);
      if (!name.isFile() || !name.name.endsWith(".json") || !RUN_ID.test(id) || owned.has(id)) continue;
      const file = join(this.leases, name.name);
      let lease: BuildLease;
      try { lease = JSON.parse(readFileSync(file, "utf8")) as BuildLease; }
      catch (err) { if (errorCode(err) === "ENOENT") continue; throw err; }
      if (!Number.isSafeInteger(lease.pid) || lease.pid < 1 || !processStillRunning(lease.pid)) rmSync(file, { force: true });
      else if (overlaps(paths, lease)) throw new HostError("conflict", `上一次构建的进程（PID ${lease.pid}）仍在使用项目目录或产物目录，请等它退出后再运行`);
    }
  }

  private drain(): void {
    const queued = this.queue;
    this.queue = [];
    for (const job of queued) {
      if ([...this.active.keys(), ...this.queue].some((other) => overlaps(job, other))) {
        this.queue.push(job);
        continue;
      }
      const execution = this.execute(job).catch((err) => console.error("Failed to persist project build", job.run.id, err)).finally(() => {
        this.active.delete(job);
        this.drain();
      });
      this.active.set(job, execution);
    }
  }

  private async execute({ run, record, project, output, action, abort: { signal } }: Job): Promise<void> {
    const logFile = join(dirname(record), "build.log");
    const leaseFile = join(this.leases, `${run.id}.json`);
    let leasePid: number | undefined;
    run.status = "running";
    try {
      writeRecord(record, run);
      this.checkLeases({ project, output });
      if (!samePath(canonicalDirectory(project, "项目目录"), project)) throw new Error("项目目录已改变，请重新开始构建");
      const commit = await readCommit(project, signal);
      signal.throwIfAborted();
      // A queued path may have been replaced while waiting. The job may only use the paths it reserved.
      if (!samePath(canonicalDirectory(project, "项目目录"), project) || !samePath(canonicalDirectory(output, "构建输出目录", true), output)) {
        throw new Error("项目或输出目录已改变，请重新开始构建");
      }
      if (action.kind === "command" && !samePath(canonicalDirectory(action.cwd, "构建工作目录"), action.cwd)) {
        throw new Error("构建工作目录已改变，请重新开始构建");
      }
      if (commit) {
        run.commit = commit;
        writeRecord(record, run);
      }
      mkdirSync(output, { recursive: true });
      mkdirSync(run.outputDir);
      if (action.kind === "command") {
        mkdirSync(this.leases, { recursive: true });
        await runCommand(action, run.outputDir, logFile, signal, (pid) => {
          leasePid = pid;
          writeRecord(leaseFile, { pid, project, output } satisfies BuildLease);
        });
        if (run.target.trim().toLowerCase() === "android") run.artifacts = androidArtifacts(run.outputDir);
      } else {
        const source = artifactPath(action.source, project);
        await copyFile(source, join(run.outputDir, action.name), constants.COPYFILE_EXCL);
        appendFileSync(logFile, `已登记 ${action.name}\n`);
        run.artifacts = [action.name];
      }
      run.status = "succeeded";
    } catch (err) {
      run.status = signal.aborted ? "interrupted" : "failed";
      run.error = signal.aborted ? HOST_STOPPED : err instanceof Error ? err.message : String(err);
    }
    if (leasePid !== undefined && !processStillRunning(leasePid)) rmSync(leaseFile, { force: true });
    run.finishedAt = new Date().toISOString();
    writeRecord(record, run);
  }
}
