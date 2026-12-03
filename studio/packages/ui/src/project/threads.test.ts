import { describe, expect, it } from "vitest";
import type { Session, Task } from "@amo-studio/protocol";
import { projectThreads } from "./threads.js";

const now = "2026-12-03T00:00:00Z";
const task: Task = { id: "quest", title: "Quest", workspaceId: "game", topicId: null, column: "doing", createdAt: now, updatedAt: now, archivedAt: null };
const session: Session = { id: "root", taskId: task.id, topicId: null, parentId: null, kind: "main", workspaceId: task.workspaceId, runtime: "codex", profileId: "test", title: "Design", runtimeRef: null, writer: "workbench", status: "idle", options: {}, createdAt: now, updatedAt: now, archivedAt: null };

describe("project conversations", () => {
  it("includes local task branches and excludes legacy sessions outside the selected project's ownership", () => {
    const foreignTask = { ...task, id: "elsewhere", workspaceId: "other" };
    const archivedTask = { ...task, id: "archived", archivedAt: now };
    const fork: Session = { ...session, id: "fork", kind: "fork", parentId: session.id, updatedAt: "2026-12-03T00:01:00Z" };
    const visible = projectThreads("game", [task, foreignTask, archivedTask], [
      session, fork,
      { ...session, id: "same-task-other-project", workspaceId: "common" },
      { ...session, id: "belongs-to-other-project", taskId: foreignTask.id },
      { ...session, id: "topic-thread", taskId: null, topicId: "topic" },
      { ...session, id: "remote-copy", runtime: "remote" },
      { ...session, id: "archived-thread", archivedAt: now },
      { ...session, id: "under-archived-task", taskId: archivedTask.id },
    ]);
    expect(visible).toEqual([{ task, session: fork }, { task, session }]);
  });

  it("opens independently owned threads without manufacturing board tasks", () => {
    const owned = { ...session, id: "project-owned", taskId: null };
    expect(projectThreads("game", [], [owned, { ...owned, id: "outside", workspaceId: "other" }])).toEqual([{ task: null, session: owned }]);
  });
});
