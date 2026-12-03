import type { Task } from "@amo-studio/protocol";

export function summarizeNavTasks(tasks: readonly Task[], waitingTaskIds: ReadonlySet<string>) {
  const projectCounts = new Map<string, number>();
  const topicCounts = new Map<string, number>();
  const waitingProjects = new Set<string>();
  const waitingTopics = new Set<string>();
  let total = 0;
  for (const task of tasks) {
    if (task.archivedAt) continue;
    total++;
    const { id, workspaceId, topicId } = task;
    const waiting = waitingTaskIds.has(id);
    projectCounts.set(workspaceId, (projectCounts.get(workspaceId) ?? 0) + 1);
    if (waiting) waitingProjects.add(workspaceId);
    if (topicId !== null) {
      topicCounts.set(topicId, (topicCounts.get(topicId) ?? 0) + 1);
      if (waiting) waitingTopics.add(topicId);
    }
  }
  return { total, projectCounts, topicCounts, waitingProjects, waitingTopics };
}
