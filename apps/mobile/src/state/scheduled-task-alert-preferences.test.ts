import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { Preferences } from "../persistence/mobile-preferences";
import {
  refreshMutedScheduledTasks,
  scheduledTaskAlertPreference,
  scheduledTaskMuteUpdate,
} from "./scheduled-task-alert-preferences";

const home = EnvironmentId.make("home");
const work = EnvironmentId.make("work");
const task = {
  id: ScheduledTaskId.make("nightly"),
  projectId: ProjectId.make("website"),
  title: "Nightly task",
  threadId: null,
};

describe("scheduled task alert preferences", () => {
  it("keeps the mute through renames and moves, and prunes only the loaded environment", () => {
    const removed = scheduledTaskAlertPreference(home, {
      ...task,
      id: ScheduledTaskId.make("removed"),
    });
    const other = scheduledTaskAlertPreference(work, task);
    const entries = [removed, other, scheduledTaskAlertPreference(home, task)];
    const renamed = {
      ...task,
      projectId: ProjectId.make("new-project"),
      title: "Renamed task",
      threadId: ThreadId.make("bound"),
    };
    const refreshed = refreshMutedScheduledTasks(entries, home, [renamed]);
    expect(refreshed).toEqual([
      other,
      {
        environmentId: home,
        taskId: task.id,
        projectId: renamed.projectId,
        title: "Renamed task",
        threadId: renamed.threadId,
      },
    ]);
    expect(refreshMutedScheduledTasks(refreshed, home, [renamed])).toBe(refreshed);
    expect(refreshMutedScheduledTasks(refreshed, home, [])).toEqual([other]);
  });

  it("restores notifications for only the selected task and environment", () => {
    const homeMute = scheduledTaskAlertPreference(home, task);
    const otherMute = scheduledTaskAlertPreference(work, task);
    const apply = (current: Preferences, muted: boolean) => ({
      ...current,
      ...scheduledTaskMuteUpdate(homeMute, muted).transform(current),
    });
    const muted = apply({ mutedScheduledTasks: [otherMute] }, true);
    expect(muted.mutedScheduledTasks).toEqual([otherMute, homeMute]);
    expect(apply(muted, false).mutedScheduledTasks).toEqual([otherMute]);
  });
});
