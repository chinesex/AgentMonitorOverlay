import type { Id, Session, Task } from "@amo-studio/protocol";

export function projectThreads(workspaceId: Id, tasks: readonly Task[], sessions: readonly Session[]): Array<{ task: Task | null; session: Session }> {
  const localTasks = new Map(tasks.filter((task) => task.workspaceId === workspaceId && !task.remote && !task.archivedAt).map((task) => [task.id, task]));
  return sessions.flatMap((session) => {
    if (session.workspaceId !== workspaceId || session.archivedAt || session.topicId || session.runtime === "remote") return [];
    const task = session.taskId ? localTasks.get(session.taskId) : null;
    return task === undefined ? [] : [{ task, session }];
  }).sort((a, b) => b.session.updatedAt.localeCompare(a.session.updatedAt) || a.session.id.localeCompare(b.session.id));
}
