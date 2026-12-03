import type { Id, Session, Task } from "@amo-studio/protocol";

export function projectThreads(workspaceId: Id, tasks: readonly Task[], sessions: readonly Session[]): Array<{ task: Task; session: Session }> {
  const localTasks = new Map(tasks.filter((task) => task.workspaceId === workspaceId && !task.remote && !task.archivedAt).map((task) => [task.id, task]));
  return sessions.flatMap((session) => {
    const task = session.taskId ? localTasks.get(session.taskId) : undefined;
    return task && session.workspaceId === workspaceId && !session.archivedAt && session.runtime !== "remote" ? [{ task, session }] : [];
  }).sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt) || a.session.id.localeCompare(b.session.id));
}
