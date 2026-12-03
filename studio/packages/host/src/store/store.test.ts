import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Session, SessionItem } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { MIGRATIONS } from "./migrations.js";
import { Store, StoreTooNewError } from "./store.js";

const open: Store[] = [];
const dirs: string[] = [];
afterEach(() => {
  while (open.length) open.pop()!.close();
  while (dirs.length) removeTempDir(dirs.pop()!);
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "amo-studio-test-store-"));
  dirs.push(dir);
  return join(dir, "studio.db");
}

function makeStore(path = ":memory:"): Store {
  let tick = 0;
  // Deterministic, strictly increasing timestamps keep ordering assertions stable.
  const store = new Store(path, () => new Date(Date.UTC(2026, 9, 12, 10, 0, tick++)));
  open.push(store);
  return store;
}

function withLegacyStore<T>(path: string, version: number, seed: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
    const recordVersion = db.prepare("INSERT INTO schema_migrations VALUES (?, '2026-12-03T00:00:00Z')");
    MIGRATIONS.slice(0, version).forEach((migration, index) => {
      if (typeof migration === "string") {
        db.exec(migration);
      } else {
        db.exec("PRAGMA foreign_keys = OFF");
        db.exec(migration.sql);
        db.exec("PRAGMA foreign_keys = ON");
      }
      recordVersion.run(index + 1);
    });
    return seed(db);
  } finally {
    db.close();
  }
}

function seedLegacySessions(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO workspaces (id, name, path, created_at) VALUES
      ('alpha', 'Alpha', 'C:/sandbox/alpha', '2026-12-01'),
      ('beta', 'Beta', 'C:/sandbox/beta', '2026-12-01');
    INSERT INTO tasks (id, title, workspace_id, column_name, created_at, updated_at)
      VALUES ('task', 'Existing task', 'alpha', 'doing', '2026-12-01', '2026-12-01');
    INSERT INTO topics (id, title, workspace_ids, created_at, updated_at)
      VALUES ('topic', 'Existing topic', '["alpha"]', '2026-12-01', '2026-12-01');
    INSERT INTO sessions (id, task_id, topic_id, parent_id, kind, runtime, profile_id, workspace_id, title, status,
                          writer, runtime_ref, created_at, updated_at)
      VALUES ('task-main', 'task', NULL, NULL, 'main', 'codex', 'p', 'alpha', 'Existing task chat',
              'idle', 'workbench', 'legacy-ref', '2026-12-01', '2026-12-01'),
             ('task-fork', 'task', NULL, 'task-main', 'fork', 'codex', 'p', 'alpha', 'Existing fork',
              'idle', 'archived', NULL, '2026-12-01', '2026-12-01'),
             ('topic-main', NULL, 'topic', NULL, 'main', 'codex', 'p', 'alpha', 'Existing topic chat',
              'idle', 'workbench', NULL, '2026-12-01', '2026-12-01');
  `);
}

function seed(store: Store) {
  const ws = store.addWorkspace({ path: "C:/sandbox/alpha", name: "alpha" });
  const task = store.createTask({ title: "Retry", workspaceId: ws.id });
  const base = { taskId: task.id, topicId: null, runtime: "codex", profileId: "p", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: null } as const;
  const main = store.createSession({ ...base, parentId: null, kind: "main" });
  const fork = store.createSession({ ...base, parentId: main.id, kind: "fork" });
  const sub = store.createSession({ ...base, parentId: fork.id, kind: "sub" });
  const other = store.createSession({ ...base, parentId: null, kind: "main" });
  return { ws, task, main, fork, sub, other };
}

describe("Store", () => {
  it("applies migrations once", () => {
    const path = tempDbPath();
    expect(makeStore(path).schemaVersion()).toBe(31);
    open.pop()!.close();
    expect(makeStore(path).schemaVersion()).toBe(31);
  });

  it("indexes existing pending approvals on upgrade and removes them from the index when resolved", () => {
    const path = tempDbPath();
    const input = { sessionId: "task-main", createdAt: "2026-12-03T00:00:00.000Z", type: "approval", approvalId: "a", kind: "command", summary: "npm test" } as const;
    const pending = { ...input, id: "pending", seq: 1, state: "pending" } as const;
    withLegacyStore(path, 28, (db) => {
      seedLegacySessions(db);
      const insert = db.prepare("INSERT INTO items (session_id, seq, id, type, created_at, body) VALUES (?, ?, ?, ?, ?, ?)");
      for (const { seq, ...body } of [
        pending,
        { ...input, id: "resolved", seq: 2, state: "accepted" },
        { ...input, id: "other-session", sessionId: "topic-main", seq: 1, state: "pending" },
      ]) {
        insert.run(body.sessionId, seq, body.id, body.type, body.createdAt, JSON.stringify(body));
      }
    });

    const upgraded = makeStore(path);
    expect(upgraded.listPendingQuestionsAndApprovals(input.sessionId, 3)).toEqual([pending]);
    expect(upgraded.listPendingQuestionsAndApprovals(input.sessionId, pending.seq)).toEqual([]);
    upgraded.replaceItem({ ...input, id: pending.id, seq: pending.seq, state: "accepted" });
    expect(upgraded.listPendingQuestionsAndApprovals(input.sessionId, 3)).toEqual([]);
  });

  it("upgrades v29 without changing legacy sessions or receipts and reopens project-owned sessions", () => {
    const path = tempDbPath();
    const legacyMessage = { id: "item", sessionId: "task-fork", createdAt: "2026-12-01", type: "user", text: "Persist me" };
    const insertReceipt = `INSERT INTO harness_commands
      (command_id, command_type, workspace_id, session_id, provider, profile_id, fingerprint, status, mode)
      VALUES (?, 'thread.turn.start', 'alpha', ?, 'codex', 'p', 'fingerprint', 'accepted', 'start')`;
    const readSessions = "SELECT rowid, * FROM sessions ORDER BY rowid";
    const before = withLegacyStore(path, 29, (db) => {
      seedLegacySessions(db);
      db.exec(`
        UPDATE sessions
        SET archived_at = '2026-12-02', options = '{"model":"legacy"}', wake = '{"loop":{"at":"2026-12-04"}}',
            started_by = 'task-main', report_to = 'task-main', ended_at = '2026-12-01',
            fork_of = '{"sessionId":"task-main","turn":1}', rank = 1.5
        WHERE id = 'task-fork';
      `);
      db.prepare("INSERT INTO items VALUES (?, 1, ?, 'user', ?, ?)").run(
        legacyMessage.sessionId, legacyMessage.id, legacyMessage.createdAt, JSON.stringify(legacyMessage),
      );
      db.prepare(insertReceipt).run("old-command", "task-main");
      return {
        sessions: db.prepare(readSessions).all(),
        receipts: db.prepare("SELECT * FROM harness_commands").all(),
      };
    });

    const store = makeStore(path);
    expect(store.schemaVersion()).toBe(31);
    expect(store.db.prepare(readSessions).all()).toEqual(before.sessions);
    const migratedReceipts = before.receipts.map((receipt) => ({ ...receipt, failed_draft_text: null }));
    expect(store.db.prepare("SELECT * FROM harness_commands").all()).toEqual(migratedReceipts);
    expect(store.listItems("task-fork")).toEqual([{ ...legacyMessage, seq: 1 }]);
    expect(store.findSessionByRuntimeRef("codex", "legacy-ref")?.id).toBe("task-main");

    const input = { taskId: null, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p",
      workspaceId: "alpha", title: "Project chat", status: "idle", writer: "workbench", runtimeRef: null } as const;
    const project = store.createSession(input);
    const fork = store.createSession({ ...input, kind: "fork", parentId: project.id });
    store.createSession({ ...input, workspaceId: "beta" });
    expect(store.archiveSubtree(project.id).map((session) => session.id)).toEqual([project.id, fork.id]);
    expect(() => store.createSession({ ...input, taskId: "task", topicId: "topic" })).toThrow(/CHECK constraint failed/);
    expect(() => store.createSession({ ...input, workspaceId: "missing" })).toThrow(/FOREIGN KEY constraint failed/);
    expect(() => store.createSession({ ...input, runtimeRef: "legacy-ref" })).toThrow(/UNIQUE constraint failed/);
    store.db.prepare(insertReceipt).run("new-command", project.id);
    open.pop()!.close();

    const reopened = makeStore(path);
    expect(reopened.listProjectSessions("alpha").map((session) => session.id)).toEqual([project.id, fork.id]);
    expect(reopened.listSessions({ taskId: "task" }).map((session) => session.id)).toEqual(["task-fork", "task-main"]);
    expect(reopened.listSessions({ topicId: "topic" }).map((session) => session.id)).toEqual(["topic-main"]);
    expect(reopened.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() => reopened.db.prepare(insertReceipt).run("bad-command", "missing")).toThrow(/FOREIGN KEY constraint failed/);
    reopened.db.prepare("DELETE FROM sessions WHERE id = ?").run(fork.id);
    reopened.db.prepare("DELETE FROM sessions WHERE id = ?").run(project.id);
    expect(reopened.db.prepare("SELECT * FROM harness_commands").all()).toEqual(migratedReceipts);
  });

  it("refuses data a newer Studio migrated, says so for the person, and leaves the file alone (2026-10-28)", () => {
    const path = tempDbPath();
    const store = makeStore(path);
    store.db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(MIGRATIONS.length + 3, "2026-10-28T00:00:00.000Z");
    open.pop()!.close();
    let caught: unknown;
    try {
      makeStore(path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StoreTooNewError);
    expect((caught as StoreTooNewError).message).toBe(
      `这份数据（${dirname(path)}）被更新版本的 AMO Studio 用过（数据库版本 ${MIGRATIONS.length + 3}，这个版本只认识到 ${MIGRATIONS.length}）。请先把 Studio 更新到新版本再打开。`,
    );
    // Closed again (the temp dir can be removed) and unchanged: nothing was migrated or written.
    const db = new DatabaseSync(path);
    expect((db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(MIGRATIONS.length + 3);
    db.close();
  });

  it("keeps a session's wake until it is cleared (stage 15)", () => {
    const store = makeStore();
    const { main } = seed(store);
    expect("wake" in store.getSession(main.id)!).toBe(false);
    const loop = { at: "2026-10-16T03:00:00.000Z", reason: "兜底", prompt: "/loop go on" };
    store.updateSession(main.id, { wake: { loop } });
    expect(store.getSession(main.id)!.wake).toEqual({ loop });
    // Other changes leave it alone.
    expect(store.updateSession(main.id, { status: "running" }).wake).toEqual({ loop });
    expect(store.getSession(main.id)!.wake).toEqual({ loop });
    // Cleared by null, or by one with nothing in it.
    store.updateSession(main.id, { wake: {} });
    expect("wake" in store.getSession(main.id)!).toBe(false);
    store.updateSession(main.id, { wake: { loop } });
    expect("wake" in store.updateSession(main.id, { wake: null })).toBe(false);
    expect("wake" in store.getSession(main.id)!).toBe(false);
  });

  it("creates, reads and updates workspaces, tasks and sessions", () => {
    const store = makeStore();
    const { ws, task, main } = seed(store);
    expect(store.findWorkspaceByPath("C:/sandbox/alpha")?.id).toBe(ws.id);
    expect(store.updateTask(task.id, { column: "doing" }).column).toBe("doing");
    expect(store.getTask(task.id)?.column).toBe("doing");
    const topic = store.createTopic({ title: "掉落表重构", workspaceIds: [ws.id] });
    expect(store.updateTask(task.id, { topicId: topic.id }).topicId).toBe(topic.id);
    expect(store.updateTopic(topic.id, { title: "掉落表" })).toMatchObject({ title: "掉落表", workspaceIds: [ws.id], archivedAt: null });
    expect(store.listTopics().map((t) => t.id)).toEqual([topic.id]);
    store.updateSession(main.id, { status: "running", runtimeRef: "thread-1" });
    expect(store.findSessionByRuntimeRef("codex", "thread-1")?.id).toBe(main.id);
    expect(store.listSessions({ taskId: task.id })).toHaveLength(4);
  });

  it("rejects a duplicate workspace path and removing a workspace in use", () => {
    const store = makeStore();
    const { ws } = seed(store);
    expect(() => store.addWorkspace({ path: "C:/sandbox/alpha", name: "again" })).toThrow();
    expect(() => store.removeWorkspace(ws.id)).toThrow(/still used/);
    const spare = store.addWorkspace({ path: "C:/sandbox/spare", name: "spare" });
    store.removeWorkspace(spare.id);
    expect(store.getWorkspace(spare.id)).toBeUndefined();
  });

  it("archives and restores a session together with its forks and subagents", () => {
    const store = makeStore();
    const { main, fork, sub, other } = seed(store);
    const archived = store.archiveSubtree(main.id);
    expect(archived.map((s) => s.id)).toEqual([main.id, fork.id, sub.id]);
    expect(archived.every((s) => s.writer === "archived" && s.archivedAt)).toBe(true);
    expect(store.getSession(other.id)?.archivedAt).toBeNull();

    // Archiving again changes nothing; restoring a subtree restores only that subtree.
    expect(store.archiveSubtree(main.id)).toEqual([]);
    expect(store.unarchiveSubtree(fork.id).map((s) => s.id)).toEqual([fork.id, sub.id]);
    expect(store.getSession(main.id)?.archivedAt).not.toBeNull();
    expect(store.getSession(sub.id)?.writer).toBe("workbench");
  });

  it("keeps when a session's turn ended: only a status that ends a turn writes it (2026-11-04)", () => {
    const store = makeStore();
    const { main } = seed(store);
    expect(store.getSession(main.id)?.endedAt).toBeNull();
    store.updateSession(main.id, { status: "running" });
    expect(store.getSession(main.id)?.endedAt).toBeNull();
    const done = store.updateSession(main.id, { status: "idle" });
    const ended = done.endedAt!;
    expect(ended).toBe(done.updatedAt);
    // Renaming, settings, the same status again, archiving and restoring leave it.
    store.updateSession(main.id, { title: "改个名", options: { model: "x" }, status: "idle" });
    store.archiveSubtree(main.id);
    store.unarchiveSubtree(main.id);
    const s = store.getSession(main.id)!;
    expect(s.endedAt).toBe(ended);
    expect(s.updatedAt > ended).toBe(true);
  });

  it("assigns monotonic item seq per session and replaces bodies in place", () => {
    const store = makeStore();
    const { main, fork } = seed(store);
    const at = "2026-10-12T10:00:00.000Z";
    const a = store.appendItem({ id: "i-a", sessionId: main.id, createdAt: at, type: "user", text: "hi" });
    const b = store.appendItem({ id: "i-b", sessionId: main.id, createdAt: at, type: "agent", markdown: "he", streaming: true });
    const c = store.appendItem({ id: "i-c", sessionId: fork.id, createdAt: at, type: "user", text: "fork" });
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 1]);

    const done = store.replaceItem({ ...(b as Extract<SessionItem, { type: "agent" }>), markdown: "hello", streaming: false });
    expect(done.seq).toBe(2);
    expect(store.listItems(main.id)).toEqual([a, done]);
    expect(store.listItems(main.id, 1)).toEqual([done]);
    expect(() => store.replaceItem({ ...a, sessionId: fork.id })).toThrow(/cannot change/);
    expect(() => store.appendItem({ id: "i-a", sessionId: main.id, createdAt: at, type: "user", text: "dup" })).toThrow();
  });

  it("keeps a global monotonic event log", () => {
    const store = makeStore();
    const { task } = seed(store);
    const e1 = store.appendEvent({ type: "task.upserted", task });
    const e2 = store.appendEvent({ type: "item.delta", sessionId: "s", itemId: "i", append: "x" });
    expect(e2.seq).toBeGreaterThan(e1.seq);
    expect(store.listEvents(e1.seq)).toEqual([e2]);
    expect(store.lastEventSeq()).toBe(e2.seq);
  });

  it("keeps only the newest events when pruned, and goes on counting (2026-10-20)", () => {
    const store = makeStore();
    const { task } = seed(store);
    const seqs = Array.from({ length: 10 }, () => store.appendEvent({ type: "task.upserted", task }).seq);
    expect(store.pruneEvents(3)).toBe(7);
    expect(store.listEvents(0).map((e) => e.seq)).toEqual(seqs.slice(-3));
    expect(store.appendEvent({ type: "task.upserted", task }).seq).toBe(seqs.at(-1)! + 1);
    expect(store.pruneEvents(100)).toBe(0);
  });

  it("finds items by type and body fields, and the ones still under way, without reading the session (2026-10-20)", () => {
    const store = makeStore();
    const { main, other } = seed(store);
    const at = "2026-10-12T10:00:00.000Z";
    const add = (id: string, body: Record<string, unknown>, sessionId = main.id) => store.appendItem({ id, sessionId, createdAt: at, ...body } as never);
    add("t1", { type: "turn", turnId: "a", state: "completed", raw: { turnId: "a" } });
    add("t2", { type: "turn", turnId: "b", state: "running", raw: { turnId: "b" } });
    add("g1", { type: "agent", markdown: "one", streaming: false });
    add("g2", { type: "agent", markdown: "two", streaming: true });
    add("q1", { type: "question", state: "pending", source: "codex-async", questions: [] });
    add("b1", { type: "background", taskId: "bg-1", state: "running", command: "x" });
    add("x1", { type: "turn", turnId: "a", state: "running" }, other.id);
    expect(store.findItems(main.id, "turn", { turnId: "a" }).map((i) => i.id)).toEqual(["t1"]);
    expect(store.findItems(main.id, "turn", { "raw.turnId": "b" }).map((i) => i.id)).toEqual(["t2"]);
    expect(store.findItems(main.id, "agent", {}, { newest: true, limit: 1 }).map((i) => i.id)).toEqual(["g2"]);
    expect(store.findItems(main.id, "agent", { streaming: false }).map((i) => i.id)).toEqual(["g1"]);
    expect(store.findItems(main.id, "question", { source: "codex-async", state: "pending" }).map((i) => i.id)).toEqual(["q1"]);
    expect(store.findItems(main.id, "background", { taskId: "bg-1" }).map((i) => i.id)).toEqual(["b1"]);
    expect(() => store.findItems(main.id, "turn", { "a') OR 1=1 --": "x" })).toThrow(/bad item field/);
    expect(store.listUnfinishedItems(main.id).map((i) => i.id)).toEqual(["t2", "g2", "q1", "b1"]);
  });

  it("stores annotations, canvas and todos", () => {
    const store = makeStore();
    const { main } = seed(store);
    const at = "2026-10-12T10:00:00.000Z";
    store.putAnnotation({ id: "a1", sessionId: main.id, itemId: "i", quote: "q", start: 0, end: 1, prefix: "", suffix: "", note: "n", createdAt: at, sentAt: null });
    store.putAnnotation({ id: "a1", sessionId: main.id, itemId: "i", quote: "q", start: 0, end: 1, prefix: "", suffix: "", note: "edited", createdAt: at, sentAt: null });
    expect(store.listAnnotations(main.id).map((a) => a.note)).toEqual(["edited"]);
    const canvas = { id: "main", version: 1, groups: [], nodes: [{ id: "n1", kind: "note" as const, text: "x", groupId: null, pos: { x: 1, y: 2 } }], edges: [], updatedAt: at };
    store.putCanvas(canvas);
    expect(store.getCanvas("main")).toEqual(canvas);
    store.putTodo({ id: "t1", text: "later", done: false, workspaceId: null, taskId: null, createdAt: at });
    expect(store.listTodos()).toHaveLength(1);
  });

  it("stores key/value settings", () => {
    const store = makeStore();
    expect(store.getKv("scratchpad")).toBeUndefined();
    store.setKv("scratchpad", "first");
    const second = store.setKv("scratchpad", "second");
    expect(store.getKv("scratchpad")).toEqual(second);
    expect(second.value).toBe("second");
  });

  it("keeps data across a restart", () => {
    const path = tempDbPath();
    const first = makeStore(path);
    const { main } = seed(first);
    first.appendItem({ id: "i-1", sessionId: main.id, createdAt: "2026-10-12T10:00:00.000Z", type: "user", text: "persist me" });
    first.archiveSubtree(main.id);
    const seq = first.appendEvent({ type: "workspace.removed", workspaceId: "x" }).seq;
    open.pop()!.close();

    const second = makeStore(path);
    expect(second.listWorkspaces()).toHaveLength(1);
    expect(second.listSessions().filter((s: Session) => s.archivedAt)).toHaveLength(3);
    expect(second.listItems(main.id).map((i) => i.type === "user" && i.text)).toEqual(["persist me"]);
    expect(second.lastEventSeq()).toBe(seq);
  });
});
