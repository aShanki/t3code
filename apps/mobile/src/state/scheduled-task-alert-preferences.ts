import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";

import type { MutedScheduledTask, Preferences } from "../persistence/mobile-preferences";

type TaskIdentity = Pick<ScheduledTask, "id" | "projectId" | "title" | "threadId">;

export function scheduledTaskAlertPreference(
  environmentId: EnvironmentId,
  { id, projectId, title, threadId }: TaskIdentity,
): MutedScheduledTask {
  return { environmentId, taskId: id, projectId, title, threadId };
}

export function scheduledTaskMuteUpdate(task: MutedScheduledTask, muted: boolean) {
  return {
    transform: (current: Preferences) => {
      const remaining = (current.mutedScheduledTasks ?? []).filter(
        (entry) => entry.environmentId !== task.environmentId || entry.taskId !== task.taskId,
      );
      return { mutedScheduledTasks: muted ? [...remaining, task] : remaining };
    },
  };
}

export function refreshMutedScheduledTasks(
  entries: readonly MutedScheduledTask[],
  environmentId: EnvironmentId,
  tasks: readonly TaskIdentity[],
): readonly MutedScheduledTask[] {
  if (!entries.some((entry) => entry.environmentId === environmentId)) return entries;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  let changed = false;
  const refreshed: MutedScheduledTask[] = [];
  for (const entry of entries) {
    if (entry.environmentId !== environmentId) {
      refreshed.push(entry);
      continue;
    }
    const task = byId.get(entry.taskId);
    if (!task) {
      changed = true;
      continue;
    }
    if (
      entry.title === task.title &&
      entry.projectId === task.projectId &&
      entry.threadId === task.threadId
    ) {
      refreshed.push(entry);
    } else {
      refreshed.push(scheduledTaskAlertPreference(environmentId, task));
      changed = true;
    }
  }
  return changed ? refreshed : entries;
}
