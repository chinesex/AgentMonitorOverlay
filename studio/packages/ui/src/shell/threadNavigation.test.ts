import { expect, it } from "vitest";
import type { Session, Task, Workspace } from "@amo-studio/protocol";
import { projectThreadRoute, viewIsOpen } from "./threadNavigation.js";

const project = { id: "game" } as Workspace;
const task = { id: "quests", workspaceId: project.id } as Task;
const native = { id: "native", workspaceId: project.id, runtime: "codex", taskId: null, topicId: null } as Session;
const branch = { ...native, id: "branch", taskId: task.id, kind: "fork" } as Session;
const state = {
  workspaces: [project],
  tasks: [task],
  sessions: [native, branch, { ...native, id: "topic", topicId: "canvas" }, { ...native, id: "remote", runtime: "remote" }] as Session[],
};

it("opens native and task-owned project conversations by their stable session id", () => {
  expect(projectThreadRoute(state, "native")).toEqual({ kind: "thread", workspaceId: "game", sessionId: "native" });
  expect(projectThreadRoute(state, "branch", "quests")).toEqual({ kind: "thread", workspaceId: "game", sessionId: "branch" });
});

it("leaves topic and remote sessions on their existing surfaces and rejects mismatched owners", () => {
  expect(projectThreadRoute(state, "topic")).toBeUndefined();
  expect(projectThreadRoute(state, "remote")).toBeUndefined();
  expect(projectThreadRoute(state, "branch", "unrelated-task")).toBeUndefined();
  expect(viewIsOpen(state, { kind: "thread", workspaceId: "other", sessionId: "native" })).toBe(false);
});
