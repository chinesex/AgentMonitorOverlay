import { expect, it } from "vitest";
import type { Session, Task } from "@amo-studio/protocol";
import { indexTaskSessions, needsPerson, taskSessions, taskStatus } from "./status.js";

it("indexes each session once while retaining card order, archived sessions and waiting subagents", () => {
  const tasks = [{ id: "alpha" }, { id: "beta" }, { id: "gamma" }, { id: "empty" }] as Task[];
  const sessions = [
    { id: "archived", taskId: "alpha", kind: "main", status: "awaiting-approval", archivedAt: "2026-12-01" },
    { id: "sub", taskId: "beta", kind: "sub", status: "awaiting-answer" },
    { id: "main", taskId: "alpha", kind: "main", status: "running" },
    { id: "branch", taskId: "beta", kind: "fork", status: "awaiting-review" },
    { id: "idle", taskId: "gamma", kind: "main", status: "idle" },
    { id: "outside", taskId: null, kind: "outside", status: "awaiting-approval" },
  ] as Session[];
  let visits = 0;
  const measured = sessions.map((session) => ({ ...session, get taskId() { visits++; return session.taskId; } }));
  const { byTask, waitingTaskIds } = indexTaskSessions(measured);
  expect(visits).toBe(sessions.length);
  for (const task of tasks) {
    const expected = taskSessions(task, sessions);
    expect(byTask.get(task.id)?.map((session) => session.id) ?? []).toEqual(expected.map((session) => session.id));
    expect(waitingTaskIds.has(task.id)).toBe(needsPerson(taskStatus(expected)));
  }
  expect([...waitingTaskIds]).toEqual(["beta"]);
});
