import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell } from "../../test-fixtures";
import {
  COMPLETION_CONFIRM_MS,
  createLocalCompletionTracker,
  DEFAULT_LOCAL_ALERT_PREFERENCES,
  localAgentRows,
  localAlertPayload,
  localAlertRows,
  mutedScheduledTaskKeys,
  type LocalAgentRow,
} from "./localAgentAlerts";

const environmentId = EnvironmentId.make("env");
const projects = [{ id: ProjectId.make("project-test"), title: "Website" }];
const now = Date.parse("2026-11-11T12:00:00.000Z");

const thread = (id: string, input: Partial<OrchestrationV2ThreadShell>) =>
  makeRawThreadShell({
    id: ThreadId.make(id),
    title: `Task ${id}`,
    updatedAt: DateTime.makeUnsafe(now - 1_000),
    ...input,
  });

const phases = (rows: ReadonlyArray<LocalAgentRow>) =>
  new Map(rows.map((row) => [row.key, row.phase] as const));

describe("local agent alerts", () => {
  it("alerts like the relay: attention on entry, completion once confirmed and fresh", () => {
    const running = localAgentRows({
      environmentId,
      projects,
      threads: [thread("a", { status: "running" }), thread("b", { status: "running" })],
    });
    const next = localAgentRows({
      environmentId,
      projects,
      threads: [
        thread("a", {
          status: "running",
          pendingRuntimeRequest: {
            kind: "command",
          } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
        }),
        thread("b", { status: "completed" }),
      ],
    });
    const decision = localAlertRows({
      previous: phases(running),
      next,
      preferences: DEFAULT_LOCAL_ALERT_PREFERENCES,
      nowMs: now,
    });
    expect(decision.rows.map((row) => [row.threadTitle, row.status])).toEqual([
      ["Task a", "Approval needed"],
    ]);
    // Completions wait COMPLETION_CONFIRM_MS natively, as the relay holds them.
    expect(decision.completions.map((row) => row.status)).toEqual(["Agent finished"]);
    expect(COMPLETION_CONFIRM_MS).toBe(5_000);
    // Each thread has its own card, which leads with the state.
    const payloads = [...decision.rows, ...decision.completions].map((row) =>
      localAlertPayload({ row, deviceId: "device", userId: "local", nowMs: now }),
    );
    expect(payloads).toMatchObject([
      {
        t3_kind: "agent_activity",
        device_id: "device",
        user_id: "local",
        alert_title: "Needs approval · Task a",
        alert_path: "/threads/env/a",
        alert_slot: "task:env/a",
        alert_state: "approval",
        alert_generic: "1",
      },
      { alert_title: "Done · Task b", alert_slot: "task:env/b", alert_state: "done" },
    ]);
  });

  it("stays quiet on a replay, an unobserved finish, a stale finish, and disabled kinds", () => {
    const done = localAgentRows({
      environmentId,
      projects,
      threads: [thread("c", { status: "completed" })],
    });
    const base = { next: done, preferences: DEFAULT_LOCAL_ALERT_PREFERENCES, nowMs: now };
    const alerted = (input: Parameters<typeof localAlertRows>[0]) => {
      const decision = localAlertRows(input);
      return [...decision.rows, ...decision.completions];
    };
    expect(alerted({ ...base, previous: null })).toEqual([]);
    expect(alerted({ ...base, previous: new Map() })).toEqual([]);
    const wasRunning = new Map([[done[0]!.key, "running" as const]]);
    expect(alerted({ ...base, previous: wasRunning })).toHaveLength(1);
    expect(alerted({ ...base, previous: wasRunning, nowMs: now + 10 * 60 * 1_000 })).toEqual([]);
    expect(
      alerted({
        ...base,
        previous: wasRunning,
        preferences: { ...DEFAULT_LOCAL_ALERT_PREFERENCES, notifyOnCompletion: false },
      }),
    ).toEqual([]);
  });

  it("mutes completions by bound thread or project and title within the same environment", () => {
    const otherProject = { id: ProjectId.make("other-project"), title: "Other project" };
    const threads = [
      thread("bound", { title: "Renamed bound thread", projectId: otherProject.id }),
      thread("generated", { title: "Nightly task" }),
      thread("other-project", { title: "Nightly task", projectId: otherProject.id }),
      thread("other-environment", { title: "Task muted elsewhere" }),
      thread("failure", { title: "Nightly task" }),
      thread("approval", { title: "Nightly task" }),
      thread("input", { title: "Nightly task" }),
    ];
    const input = {
      environmentId,
      projects: [...projects, otherProject],
      mutedTaskKeys: mutedScheduledTaskKeys([
        {
          environmentId,
          taskId: ScheduledTaskId.make("bound-task"),
          projectId: projects[0]!.id,
          title: "Bound task",
          threadId: ThreadId.make("bound"),
        },
        {
          environmentId,
          taskId: ScheduledTaskId.make("nightly"),
          projectId: projects[0]!.id,
          title: "Nightly task",
          threadId: null,
        },
        {
          environmentId: EnvironmentId.make("other"),
          taskId: ScheduledTaskId.make("other-task"),
          projectId: projects[0]!.id,
          title: "Task muted elsewhere",
          threadId: ThreadId.make("other-environment"),
        },
      ]),
    };
    const running = localAgentRows({
      ...input,
      threads: threads.map((row) => ({ ...row, status: "running" })),
    });
    const next = localAgentRows({
      ...input,
      threads: threads.map((row) => ({
        ...row,
        status: row.id === "failure" ? "failed" : "completed",
        pendingRuntimeRequest:
          row.id === "approval" || row.id === "input"
            ? ({
                kind: row.id === "approval" ? "command" : "user_input",
              } as OrchestrationV2ThreadShell["pendingRuntimeRequest"])
            : null,
      })),
    });
    const decision = localAlertRows({
      previous: phases(running),
      next,
      preferences: DEFAULT_LOCAL_ALERT_PREFERENCES,
      nowMs: now,
    });
    expect(decision.completions.map((row) => row.deepLink)).toEqual([
      "/threads/env/other-project",
      "/threads/env/other-environment",
    ]);
    expect(decision.rows.map((row) => row.phase)).toEqual([
      "waiting_for_approval",
      "waiting_for_input",
      "failed",
    ]);
  });

  it("withdraws a completion posted before its thread settles", () => {
    const tracker = createLocalCompletionTracker();
    const complete = thread("task", { status: "completed" });
    const unrelated = thread("unrelated", { status: "completed" });
    const observe = (threads: readonly OrchestrationV2ThreadShell[], nowMs: number) => {
      const rows = localAgentRows({ environmentId, projects, threads });
      return tracker.observe(
        new Map([[environmentId, new Map(rows.map((row) => [row.slot, row]))]]),
        nowMs,
      );
    };
    const [completion] = localAgentRows({ environmentId, projects, threads: [complete] });
    const postAtMs = now + COMPLETION_CONFIRM_MS;
    tracker.track(completion!.slot, { environmentId, alertId: "completion-alert", postAtMs });

    expect(observe([complete, unrelated], postAtMs)).toEqual([]);
    expect(tracker.observe(new Map(), postAtMs)).toEqual([]);
    expect(
      observe(
        [complete, unrelated].map((row) => ({ ...row, settledOverride: "settled" })),
        postAtMs + 1,
      ),
    ).toEqual([{ slot: completion!.slot, postedAlertId: "completion-alert" }]);
    expect(observe([], postAtMs + 2)).toEqual([]);
  });

  it("cancels a held completion when muted or when the thread needs attention", () => {
    const completionTracker = createLocalCompletionTracker();
    const [muted, attention] = localAgentRows({
      environmentId,
      projects,
      threads: [
        thread("muted", { status: "completed" }),
        thread("attention", { status: "completed" }),
      ],
    });
    const postAtMs = now + COMPLETION_CONFIRM_MS;
    completionTracker.track(muted!.slot, { environmentId, alertId: "muted", postAtMs });
    completionTracker.track(attention!.slot, { environmentId, alertId: "attention", postAtMs });
    const rows = new Map<string, LocalAgentRow>([
      [muted!.slot, { ...muted!, completionMuted: true }],
      [attention!.slot, { ...attention!, phase: "waiting_for_approval" }],
    ]);
    expect(completionTracker.observe(new Map([[environmentId, rows]]), postAtMs - 1)).toEqual([
      { slot: muted!.slot, postedAlertId: "muted" },
      { slot: attention!.slot, postedAlertId: null },
    ]);
  });

  it("skips subagents and archived threads, and lifts a child's approval to its parent", () => {
    const child = thread("child", {
      lineage: {
        rootThreadId: ThreadId.make("parent"),
        parentThreadId: ThreadId.make("parent"),
        relationshipToParent: "subagent",
      },
      status: "running",
    });
    const rows = localAgentRows({
      environmentId,
      projects,
      threads: [
        child,
        thread("parent", { status: "completed" }),
        thread("old", { status: "running", archivedAt: DateTime.makeUnsafe(now) }),
      ],
      childRequests: new Map([
        [
          ThreadId.make("parent"),
          { requestId: RuntimeRequestId.make("approval"), updatedAt: DateTime.makeUnsafe(now) },
        ],
      ]),
    });
    expect(rows.map((row) => [row.threadTitle, row.phase])).toEqual([
      ["Task parent", "waiting_for_approval"],
    ]);
  });
});
