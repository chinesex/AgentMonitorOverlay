import { createHash } from "node:crypto";
import type { HarnessCommand, HarnessCommandState, HarnessReceipt, Id, Session } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError, isRemoteCopy } from "../../core/shared.js";
import { HarnessCommandStore, type HarnessCommandRecord, type HarnessCommandSummary } from "../../store/harness-commands.js";
import type { SessionsFeature } from "./service.js";
import { checkSetups } from "./setups.js";

const UNCERTAIN = "无法确认模型是否已收到这条指令。请先检查会话记录。";
const SHUTTING_DOWN = "Host 正在关闭，请稍后再试";
const MAX_DELIVERIES = 6;

type Outcome = Pick<HarnessReceipt, "status" | "mode" | "error">;

function ids(value: unknown, field: string): Id[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id)) throw new HostError("bad_request", `${field} must be a list of ids`);
  return value as Id[];
}

function parseCommand(value: unknown): HarnessCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostError("bad_request", "请输入会话指令");
  const b = value as Record<string, unknown>;
  if (typeof b.commandId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(b.commandId)) throw new HostError("bad_request", "会话指令编号无效");
  if (b.type === "thread.turn.interrupt") return { commandId: b.commandId, type: b.type };
  if (b.type !== "thread.turn.start") throw new HostError("bad_request", "未知的会话指令");
  if (typeof b.text !== "string" || b.text.length > 1_000_000) throw new HostError("bad_request", "会话消息必须是文本，最多 100 万字符");
  if (b.now !== undefined && typeof b.now !== "boolean") throw new HostError("bad_request", "now must be true or false");
  const attachments = ids(b.attachments, "attachments");
  const annotations = ids(b.annotations, "annotations");
  if (!b.text.trim() && !attachments.length && !annotations.length) throw new HostError("bad_request", "请输入会话消息");
  const subsessions = checkSetups(b.subsessions);
  return { commandId: b.commandId, type: b.type, text: b.text,
    ...(attachments.length ? { attachments } : {}), ...(annotations.length ? { annotations } : {}),
    ...(b.now ? { now: true } : {}), ...(subsessions.length ? { subsessions } : {}) };
}

function commandState(row: HarnessCommandSummary): HarnessCommandState {
  const { commandId, workspaceId, sessionId, provider, profileId, status, mode, error } = row;
  return { commandId, workspaceId, sessionId, provider, profileId, status, ...(mode ? { mode } : {}), ...(error ? { error } : {}) };
}

function receipt(row: HarnessCommandRecord): HarnessReceipt {
  const state = commandState(row);
  if (state.status === "queued" || state.status === "dispatching") throw new Error(`Thread command ${state.commandId} has no delivery receipt yet`);
  return { ...state, status: state.status };
}

export class HarnessCommands {
  private readonly worker = new HarnessEffectWorker(() => this.records, (row) => this.deliver(row), (line) => this.host.log(line));
  private commands: HarnessCommandStore | undefined;

  constructor(private readonly host: FeatureHost<"review">, private readonly sessions: SessionsFeature) {}

  private get records(): HarnessCommandStore {
    return this.commands ??= new HarnessCommandStore(this.host.store.db);
  }

  private thread(workspaceId: Id, sessionId: Id, writable = true): Session {
    const workspace = this.host.store.getWorkspace(workspaceId);
    const session = this.host.store.getSession(sessionId);
    if (!workspace || !session || session.workspaceId !== workspace.id) throw new HostError("not_found", "这个项目没有该会话");
    if (writable && (workspace.archivedAt || session.archivedAt)) throw new HostError("read_only", "这个项目或会话已归档");
    if (isRemoteCopy(session)) throw new HostError("read_only", "请在会话所在的设备上运行此指令");
    return session;
  }

  async dispatch(workspaceId: Id, sessionId: Id, input: unknown): Promise<HarnessReceipt> {
    return this.worker.wait(this.enqueue(workspaceId, sessionId, input));
  }

  admit(workspaceId: Id, sessionId: Id, input: unknown): HarnessCommandState {
    return commandState(this.enqueue(workspaceId, sessionId, input));
  }

  state(workspaceId: Id, sessionId: Id, commandId: Id): HarnessCommandState {
    this.thread(workspaceId, sessionId, false);
    const row = this.records.get(commandId);
    if (!row || row.workspaceId !== workspaceId || row.sessionId !== sessionId) throw new HostError("not_found", "这条会话指令不存在");
    return { ...commandState(row), ...(row.status === "failed" && row.failedDraftText ? { draftText: row.failedDraftText } : {}) };
  }

  recent(workspaceId: Id, sessionId: Id): HarnessCommandState[] {
    this.thread(workspaceId, sessionId, false);
    return this.records.recent(workspaceId, sessionId).map(commandState);
  }

  private enqueue(workspaceId: Id, sessionId: Id, input: unknown): HarnessCommandRecord {
    const session = this.thread(workspaceId, sessionId);
    const command = parseCommand(input);
    const payload = JSON.stringify(command);
    const fingerprint = createHash("sha256").update(payload).digest("hex");
    const existing = this.records.get(command.commandId);
    if (existing) {
      if (existing.workspaceId !== workspaceId || existing.sessionId !== sessionId || existing.fingerprint !== fingerprint) {
        throw new HostError("conflict", "这个指令编号已被使用");
      }
      if (existing.status === "queued") this.worker.wake();
      return existing;
    }
    if (this.worker.stopping) throw new HostError("conflict", SHUTTING_DOWN);
    const queued = this.records.enqueue({ commandId: command.commandId, type: command.type, workspaceId, sessionId, provider: session.runtime, profileId: session.profileId, payload, fingerprint });
    this.worker.wake();
    return queued;
  }

  recover(): void {
    this.worker.recover();
  }

  stop(): Promise<void> {
    return this.worker.stop();
  }

  private async deliver(row: HarnessCommandRecord): Promise<Outcome> {
    try {
      const session = this.thread(row.workspaceId, row.sessionId);
      if (session.runtime !== row.provider || session.profileId !== row.profileId) throw new HostError("conflict", "会话的模型渠道已改变，请重新发送");
      const command = JSON.parse(row.payload!) as HarnessCommand;
      if (command.type === "thread.turn.interrupt") {
        await this.sessions.interrupt(session.id);
        return { status: "accepted" };
      }
      // Keep only validated setup changes, and apply them before a provider can see the first prompt.
      if (command.subsessions?.length) {
        this.sessions.images(command.attachments ?? []);
        if (command.annotations?.length) this.host.review.referencedAnnotations(session.id, command.annotations);
        this.sessions.rememberSetups(session.id, command.subsessions);
      }
      const { mode } = await this.sessions.sendMessage(session.id, command.text, command.attachments, command.annotations, { now: command.now === true, harnessCommandId: command.commandId });
      return { status: "accepted", mode };
    } catch (err) {
      // A transport error can arrive after the provider got the request. Only a known refusal is safe to call failed.
      return err instanceof HostError && err.code !== "runtime_error" && err.code !== "internal"
        ? { status: "failed", error: err.message.slice(0, 500) }
        : { status: "uncertain", error: UNCERTAIN };
    }
  }
}

type ReceiptWaiter = {
  promise: Promise<HarnessReceipt>;
  resolve: (receipt: HarnessReceipt) => void;
  reject: (reason: unknown) => void;
};

/** SQLite owns queued work and per-thread order. Memory holds only active effects and legacy HTTP response waiters. */
class HarnessEffectWorker {
  private readonly running = new Map<Id, Promise<void>>();
  private readonly waiting = new Map<Id, ReceiptWaiter>();
  private scheduled?: NodeJS.Immediate;
  private retry?: NodeJS.Timeout;
  private recovered = false;
  stopping = false;

  constructor(
    private readonly records: () => HarnessCommandStore,
    private readonly deliver: (row: HarnessCommandRecord) => Promise<Outcome>,
    private readonly log: (line: string) => void,
  ) {}

  wait(row: HarnessCommandRecord): Promise<HarnessReceipt> {
    if (row.status !== "queued" && row.status !== "dispatching") return Promise.resolve(receipt(row));
    if (this.stopping) return Promise.reject(new HostError("conflict", SHUTTING_DOWN));
    const known = this.waiting.get(row.commandId);
    if (known) return known.promise;
    let resolve!: ReceiptWaiter["resolve"];
    let reject!: ReceiptWaiter["reject"];
    const promise = new Promise<HarnessReceipt>((pass, fail) => { resolve = pass; reject = fail; });
    this.waiting.set(row.commandId, { promise, resolve, reject });
    return promise;
  }

  recover(): void {
    this.recoverOnce();
    this.wake();
  }

  wake(): void {
    if (this.stopping || this.scheduled || this.retry) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      this.drain();
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.scheduled) clearImmediate(this.scheduled);
    if (this.retry) clearTimeout(this.retry);
    for (const [id, waiter] of this.waiting) {
      if (this.running.has(id)) continue;
      waiter.reject(new HostError("conflict", SHUTTING_DOWN));
      this.waiting.delete(id);
    }
    await Promise.allSettled(this.running.values());
  }

  private recoverOnce(): void {
    if (this.recovered) return;
    // On restart, an effect that never reached the provider is replayable; a claimed effect might have reached it.
    this.records().recover(UNCERTAIN);
    this.recovered = true;
  }

  private drain(): void {
    try {
      this.recoverOnce();
      while (!this.stopping && this.running.size < MAX_DELIVERIES) {
        const row = this.records().claimNext();
        if (!row) break;
        this.running.set(row.commandId, this.run(row));
      }
      // Project/workspace deletion cascades to the outbox, including commands an old HTTP caller is waiting on.
      for (const [id, waiter] of this.waiting) {
        if (this.running.has(id) || this.records().get(id)) continue;
        waiter.reject(new HostError("not_found", "这条指令已随会话删除"));
        this.waiting.delete(id);
      }
    } catch (error) {
      this.log(`Thread command worker could not claim an effect: ${String(error)}`);
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.wake();
      }, 1000);
      this.retry.unref();
    }
  }

  private async run(row: HarnessCommandRecord): Promise<void> {
    const { commandId } = row;
    try {
      const outcome = await this.deliver(row);
      const settled = this.records().settle(commandId, outcome);
      if (!settled) throw new HostError("not_found", "这条指令已随会话删除");
      this.waiting.get(commandId)?.resolve(receipt(settled));
    } catch (error) {
      this.waiting.get(commandId)?.reject(error);
      this.log(`Thread command ${commandId} could not settle: ${String(error)}`);
    } finally {
      this.waiting.delete(commandId);
      this.running.delete(commandId);
      this.wake();
    }
  }
}
