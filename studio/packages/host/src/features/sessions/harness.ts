import { createHash } from "node:crypto";
import type { HarnessCommand, HarnessReceipt, Id, Session } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError, isRemoteCopy } from "../../core/shared.js";
import { HarnessCommandStore, type HarnessCommandRecord } from "../../store/harness-commands.js";
import type { SessionsFeature } from "./service.js";
import { checkSetups } from "./setups.js";

const UNCERTAIN = "无法确认模型是否已收到这条指令。请先检查会话记录。";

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

function receipt(row: HarnessCommandRecord): HarnessReceipt {
  const { commandId, workspaceId, sessionId, provider, profileId, status, mode, error } = row;
  if (status === "queued" || status === "dispatching") throw new Error(`Thread command ${commandId} has no receipt yet`);
  return { commandId, workspaceId, sessionId, provider, profileId, status, ...(mode ? { mode } : {}), ...(error ? { error } : {}) };
}

/** A Host crashes safely on either side of the dispatch claim: queued is replayable and dispatching is uncertain. */
export class HarnessCommands {
  private readonly inFlight = new Map<Id, Promise<HarnessReceipt>>();
  private readonly tails = new Map<Id, Promise<HarnessReceipt>>();
  private commands: HarnessCommandStore | undefined;
  private stopping = false;

  constructor(private readonly host: FeatureHost<"review">, private readonly sessions: SessionsFeature) {}

  private get records(): HarnessCommandStore {
    return this.commands ??= new HarnessCommandStore(this.host.store.db);
  }

  private thread(workspaceId: Id, sessionId: Id): Session {
    const workspace = this.host.store.getWorkspace(workspaceId);
    const session = this.host.store.getSession(sessionId);
    if (!workspace || !session || session.workspaceId !== workspace.id) throw new HostError("not_found", "这个项目没有该会话");
    if (workspace.archivedAt || session.archivedAt) throw new HostError("read_only", "这个项目或会话已归档");
    if (isRemoteCopy(session)) throw new HostError("read_only", "请在会话所在的设备上运行此指令");
    return session;
  }

  async dispatch(workspaceId: Id, sessionId: Id, input: unknown): Promise<HarnessReceipt> {
    const session = this.thread(workspaceId, sessionId);
    const command = parseCommand(input);
    const payload = JSON.stringify(command);
    const fingerprint = createHash("sha256").update(payload).digest("hex");
    const existing = this.records.get(command.commandId);
    if (existing) {
      if (existing.workspaceId !== workspaceId || existing.sessionId !== sessionId || existing.fingerprint !== fingerprint) {
        throw new HostError("conflict", "这个指令编号已被使用");
      }
      if (existing.status !== "queued" && existing.status !== "dispatching") return receipt(existing);
      return this.schedule(existing);
    }
    if (this.stopping) throw new HostError("conflict", "Host 正在关闭，请稍后再试");
    return this.schedule(this.records.enqueue({ commandId: command.commandId, type: command.type, workspaceId, sessionId, provider: session.runtime, profileId: session.profileId, payload, fingerprint }));
  }

  recover(): void {
    for (const row of this.records.recover(UNCERTAIN)) {
      void this.schedule(row).catch((err: unknown) => this.host.log(`Thread command ${row.commandId} could not be recovered: ${String(err)}`));
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled(this.inFlight.values());
  }

  private schedule(row: HarnessCommandRecord): Promise<HarnessReceipt> {
    const known = this.inFlight.get(row.commandId);
    if (known) return known;
    const prior = this.tails.get(row.sessionId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(() => this.run(row.commandId)).finally(() => {
      this.inFlight.delete(row.commandId);
      if (this.tails.get(row.sessionId) === next) this.tails.delete(row.sessionId);
    });
    this.inFlight.set(row.commandId, next);
    this.tails.set(row.sessionId, next);
    return next;
  }

  private async run(commandId: Id): Promise<HarnessReceipt> {
    if (this.stopping) throw new HostError("conflict", "Host 正在关闭，请稍后再试");
    const row = this.records.claim(commandId);
    if (!row) {
      const existing = this.records.get(commandId);
      if (!existing) throw new HostError("not_found", "这条指令已随会话删除");
      return receipt(existing);
    }
    let outcome: Pick<HarnessReceipt, "status" | "mode" | "error">;
    try {
      const session = this.thread(row.workspaceId, row.sessionId);
      if (session.runtime !== row.provider || session.profileId !== row.profileId) throw new HostError("conflict", "会话的模型渠道已改变，请重新发送");
      const command = JSON.parse(row.payload!) as HarnessCommand;
      if (command.type === "thread.turn.interrupt") {
        await this.sessions.interrupt(session.id);
        outcome = { status: "accepted" };
      } else {
        // Keep only validated setup changes, and apply them before a provider can see the first prompt.
        if (command.subsessions?.length) {
          this.sessions.images(command.attachments ?? []);
          if (command.annotations?.length) this.host.review.referencedAnnotations(session.id, command.annotations);
          this.sessions.rememberSetups(session.id, command.subsessions);
        }
        const { mode } = await this.sessions.sendMessage(session.id, command.text, command.attachments, command.annotations, { now: command.now === true, harnessCommandId: command.commandId });
        outcome = { status: "accepted", mode };
      }
    } catch (err) {
      // A transport error can arrive after the provider got the request. Only a known refusal is safe to call failed.
      outcome = err instanceof HostError && err.code !== "runtime_error" && err.code !== "internal"
        ? { status: "failed", error: err.message.slice(0, 500) }
        : { status: "uncertain", error: UNCERTAIN };
    }
    this.records.settle(commandId, outcome);
    return receipt({ ...row, ...outcome, mode: outcome.mode ?? null, error: outcome.error ?? null });
  }
}
