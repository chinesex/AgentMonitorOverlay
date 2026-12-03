import { isCommon, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import type { ThreadView, View } from "./views.js";

type WorkspaceState = { workspaces: readonly Workspace[]; tasks: readonly Task[]; sessions: readonly Session[] };

export function projectIsOpen(state: WorkspaceState, workspaceId: string): boolean {
  return state.workspaces.some((workspace) => workspace.id === workspaceId && !workspace.archivedAt && !isCommon(workspace));
}

/** A stable project route for a local session. Topic-owned and remote sessions still use their existing surfaces. */
export function projectThreadRoute(state: WorkspaceState, sessionId: string, expectedTaskId?: string): ThreadView | undefined {
  const session = state.sessions.find((item) => item.id === sessionId);
  if (!session || session.runtime === "remote" || session.topicId || !projectIsOpen(state, session.workspaceId)) return undefined;
  if (expectedTaskId && session.taskId !== expectedTaskId) return undefined;
  if (session.taskId && (session.archivedAt || !state.tasks.some((task) => task.id === session.taskId && task.workspaceId === session.workspaceId && !task.archivedAt && !task.remote))) return undefined;
  return { kind: "thread", workspaceId: session.workspaceId, sessionId };
}

export function viewIsOpen(state: WorkspaceState, view: View): boolean {
  if (view.kind === "task") return state.tasks.some((task) => task.id === view.taskId);
  if (view.kind === "thread") return projectThreadRoute(state, view.sessionId)?.workspaceId === view.workspaceId;
  if (view.kind === "project") return projectIsOpen(state, view.workspaceId);
  if (view.kind === "home" && view.workspaceId) return projectIsOpen(state, view.workspaceId);
  return true;
}
