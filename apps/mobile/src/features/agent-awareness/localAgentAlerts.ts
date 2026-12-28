import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  projectThreadAwarenessV2,
  subagentUserWait,
  type AgentAwarenessPhase,
  type SubagentRequestAwareness,
} from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";

import type { MutedScheduledTask } from "../../persistence/mobile-preferences";

/**
 * Local alerts for builds that cannot receive relay pushes. They apply the relay's own rules
 * (infra/relay/src/agentActivity/agentActivityAlerts.ts) for when to alert to the shells this
 * client already streams. Each thread has one card (`slot`) that its alerts replace.
 */
export interface LocalAgentRow {
  readonly key: string;
  /** The card of this thread, the same one the fork's server names in its pushes. */
  readonly slot: string;
  readonly phase: AgentAwarenessPhase;
  readonly completionMuted: boolean;
  readonly status: string;
  readonly threadTitle: string;
  readonly projectTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

export interface LocalAgentAlertPreferences {
  readonly notifyOnApproval: boolean;
  readonly notifyOnInput: boolean;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnFailure: boolean;
}

export const DEFAULT_LOCAL_ALERT_PREFERENCES: LocalAgentAlertPreferences = {
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

/** The relay holds a completion this long: a run can end moments before its continuation. */
export const COMPLETION_CONFIRM_MS = 5_000;
const TERMINAL_FRESHNESS_MS = 2 * 60 * 1_000;

interface MutedTasks {
  readonly threads: ReadonlySet<ThreadId>;
  readonly titlesByProject: ReadonlyMap<ProjectId, ReadonlySet<string>>;
}

function indexMutedScheduledTasks(tasks: readonly MutedScheduledTask[]) {
  const byEnvironment = new Map<
    EnvironmentId,
    { threads: Set<ThreadId>; titlesByProject: Map<ProjectId, Set<string>> }
  >();
  for (const { environmentId, threadId, projectId, title } of tasks) {
    let mutes = byEnvironment.get(environmentId);
    if (mutes === undefined) {
      mutes = { threads: new Set(), titlesByProject: new Map() };
      byEnvironment.set(environmentId, mutes);
    }
    if (threadId !== null) mutes.threads.add(threadId);
    let titles = mutes.titlesByProject.get(projectId);
    if (titles === undefined) {
      titles = new Set();
      mutes.titlesByProject.set(projectId, titles);
    }
    titles.add(title);
  }
  return byEnvironment;
}

function sameSet<T>(before: ReadonlySet<T>, after: ReadonlySet<T>) {
  if (before.size !== after.size) return false;
  for (const item of before) {
    if (!after.has(item)) return false;
  }
  return true;
}

function sameMutes(before: MutedTasks | undefined, after: MutedTasks | undefined) {
  if (before === after) return true;
  if (before === undefined || after === undefined) return false;
  if (
    !sameSet(before.threads, after.threads) ||
    before.titlesByProject.size !== after.titlesByProject.size
  ) {
    return false;
  }
  for (const [projectId, titles] of before.titlesByProject) {
    const nextTitles = after.titlesByProject.get(projectId);
    if (nextTitles === undefined || !sameSet(titles, nextTitles)) return false;
  }
  return true;
}

function isMuted(thread: OrchestrationV2ThreadShell, mutes: MutedTasks | undefined) {
  return (
    mutes?.threads.has(thread.id) === true ||
    mutes?.titlesByProject.get(thread.projectId)?.has(thread.title) === true
  );
}

type LocalAgentProject = Pick<OrchestrationProjectShell, "id" | "title">;
interface LocalAgentSnapshot {
  readonly threads: readonly OrchestrationV2ThreadShell[];
  readonly projects: readonly LocalAgentProject[];
}

function readChildRequest(thread: OrchestrationV2ThreadShell): SubagentRequestAwareness | null {
  const wait = thread.archivedAt === null ? subagentUserWait(thread) : null;
  return wait === null
    ? null
    : { requestId: wait.id, updatedAt: thread.updatedAt, waitsForInput: wait.waitsForInput };
}

function childRequests(threads: LocalAgentSnapshot["threads"], readRequest = readChildRequest) {
  const requests = new Map<ThreadId, SubagentRequestAwareness>();
  for (const thread of threads) {
    if (thread.lineage.relationshipToParent !== "subagent" && thread.lineage.sideChat !== true) {
      continue;
    }
    const request = readRequest(thread);
    if (request === null) continue;
    const root = thread.lineage.rootThreadId;
    const current = requests.get(root);
    if (current === undefined || DateTime.isGreaterThan(request.updatedAt, current.updatedAt)) {
      requests.set(root, request);
    }
  }
  return requests;
}

function sameChildRequest(
  before: SubagentRequestAwareness | undefined,
  after: SubagentRequestAwareness | undefined,
) {
  return (
    before === after ||
    (before !== undefined &&
      after !== undefined &&
      before.requestId === after.requestId &&
      before.waitsForInput === after.waitsForInput &&
      DateTime.toEpochMillis(before.updatedAt) === DateTime.toEpochMillis(after.updatedAt))
  );
}

function projectLocalAgentRow(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
  project: LocalAgentProject | undefined,
  request: SubagentRequestAwareness | undefined,
  mutes: MutedTasks | undefined,
) {
  if (thread.archivedAt !== null || project === undefined) return undefined;
  const state = projectThreadAwarenessV2({
    environmentId,
    project,
    thread,
    pendingSubagentRequest: request ?? null,
  });
  if (state === null || state.phase === "stale") return undefined;
  return {
    key: JSON.stringify([environmentId, thread.id]),
    slot: `task:${environmentId}/${thread.id}`,
    phase: state.phase,
    completionMuted: state.phase === "completed" && isMuted(thread, mutes),
    status: state.headline,
    threadTitle: state.threadTitle,
    projectTitle: state.projectTitle,
    updatedAt: state.updatedAt,
    deepLink: state.deepLink,
  } satisfies LocalAgentRow;
}

export function localAgentRows(
  input: LocalAgentSnapshot & {
    readonly environmentId: EnvironmentId;
    readonly mutedScheduledTasks?: readonly MutedScheduledTask[];
  },
): ReadonlyArray<LocalAgentRow> {
  const projects = new Map(input.projects.map((project) => [project.id, project]));
  const requests = childRequests(input.threads);
  const mutes = indexMutedScheduledTasks(input.mutedScheduledTasks ?? []).get(input.environmentId);
  const rows: LocalAgentRow[] = [];
  for (const thread of input.threads) {
    const row = projectLocalAgentRow(
      input.environmentId,
      thread,
      projects.get(thread.projectId),
      requests.get(thread.id),
      mutes,
    );
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

function sameRow(before: LocalAgentRow | undefined, after: LocalAgentRow | undefined) {
  return (
    before === after ||
    (before !== undefined &&
      after !== undefined &&
      before.phase === after.phase &&
      before.completionMuted === after.completionMuted &&
      before.status === after.status &&
      before.threadTitle === after.threadTitle &&
      before.projectTitle === after.projectTitle &&
      before.updatedAt === after.updatedAt)
  );
}

interface CachedRow {
  readonly thread: OrchestrationV2ThreadShell;
  readonly projectTitle: string | undefined;
  readonly request: SubagentRequestAwareness | undefined;
  row: LocalAgentRow | undefined;
}

type LocalAgentRowsBySlot = ReadonlyMap<string, LocalAgentRow>;

function createEnvironmentRows(environmentId: EnvironmentId) {
  let previous: LocalAgentSnapshot | undefined;
  let previousMutes: MutedTasks | undefined;
  let projects = new Map<ProjectId, LocalAgentProject>();
  let requests = new Map<ThreadId, SubagentRequestAwareness>();
  let rows: LocalAgentRowsBySlot = new Map();
  const entries = new Map<ThreadId, CachedRow>();
  const childWaits = new WeakMap<OrchestrationV2ThreadShell, SubagentRequestAwareness | null>();
  const readRequest = (thread: OrchestrationV2ThreadShell) => {
    const cached = childWaits.get(thread);
    if (cached !== undefined) return cached;
    const request = readChildRequest(thread);
    childWaits.set(thread, request);
    return request;
  };

  return (snapshot: LocalAgentSnapshot, mutes: MutedTasks | undefined) => {
    const threadsChanged = previous?.threads !== snapshot.threads;
    const projectsChanged = previous?.projects !== snapshot.projects;
    const mutesChanged = !sameMutes(previousMutes, mutes);
    previous = snapshot;
    previousMutes = mutes;
    if (!threadsChanged && !projectsChanged && !mutesChanged) return rows;
    if (projectsChanged) {
      projects = new Map(snapshot.projects.map((project) => [project.id, project]));
    }
    if (threadsChanged) requests = childRequests(snapshot.threads, readRequest);

    let rowsChanged = false;
    let rowCount = 0;
    for (const thread of snapshot.threads) {
      const entry = entries.get(thread.id);
      const project = projects.get(thread.projectId);
      const request = requests.get(thread.id);
      const before = entry?.row;
      let row = before;
      if (
        entry?.thread !== thread ||
        entry.projectTitle !== project?.title ||
        !sameChildRequest(entry.request, request)
      ) {
        const next = projectLocalAgentRow(environmentId, thread, project, request, mutes);
        if (!sameRow(before, next)) row = next;
        entries.set(thread.id, { thread, projectTitle: project?.title, request, row });
      } else if (mutesChanged && before?.phase === "completed") {
        const completionMuted = isMuted(thread, mutes);
        if (before.completionMuted !== completionMuted) {
          row = { ...before, completionMuted };
          entry.row = row;
        }
      }
      rowsChanged ||= row !== before;
      if (row !== undefined) rowCount += 1;
    }
    if (entries.size > snapshot.threads.length) {
      const threadIds = new Set(snapshot.threads.map((thread) => thread.id));
      for (const id of entries.keys()) {
        if (!threadIds.has(id)) entries.delete(id);
      }
    }
    if (rowsChanged || rowCount !== rows.size) {
      // Keep simultaneous alerts in the order of the current shell.
      const nextRows = new Map<string, LocalAgentRow>();
      for (const thread of snapshot.threads) {
        const row = entries.get(thread.id)?.row;
        if (row !== undefined) nextRows.set(row.slot, row);
      }
      rows = nextRows;
    }
    return rows;
  };
}

export function createLocalAgentRowProjector() {
  const environments = new Map<EnvironmentId, ReturnType<typeof createEnvironmentRows>>();
  let previousMutedTasks: readonly MutedScheduledTask[] | undefined;
  let mutesByEnvironment = indexMutedScheduledTasks([]);
  return (
    snapshots: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly snapshot: LocalAgentSnapshot | null;
    }>,
    mutedScheduledTasks: readonly MutedScheduledTask[],
  ) => {
    if (previousMutedTasks !== mutedScheduledTasks) {
      previousMutedTasks = mutedScheduledTasks;
      mutesByEnvironment = indexMutedScheduledTasks(mutedScheduledTasks);
    }
    const observations = new Map<EnvironmentId, LocalAgentRowsBySlot>();
    for (const { environmentId, snapshot } of snapshots) {
      if (snapshot === null) continue;
      let project = environments.get(environmentId);
      if (project === undefined) {
        project = createEnvironmentRows(environmentId);
        environments.set(environmentId, project);
      }
      observations.set(environmentId, project(snapshot, mutesByEnvironment.get(environmentId)));
    }
    for (const environmentId of environments.keys()) {
      if (!observations.has(environmentId)) environments.delete(environmentId);
    }
    return observations;
  };
}

const isAttention = (phase: AgentAwarenessPhase) =>
  phase === "waiting_for_approval" || phase === "waiting_for_input";
const isTerminal = (phase: AgentAwarenessPhase) => phase === "completed" || phase === "failed";

function allowed(preferences: LocalAgentAlertPreferences, phase: AgentAwarenessPhase) {
  switch (phase) {
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
    default:
      return false;
  }
}

export interface LocalAlertDecision {
  /** Alert now: approvals, questions and failures. */
  readonly rows: ReadonlyArray<LocalAgentRow>;
  /** Alert after COMPLETION_CONFIRM_MS unless the thread moves on first. */
  readonly completions: ReadonlyArray<LocalAgentRow>;
}

/** Rows to alert for between two observations. A missing baseline is a replay, so it never alerts. */
export function localAlertRows(input: {
  readonly previous: LocalAgentRowsBySlot | null;
  readonly next: Iterable<LocalAgentRow>;
  readonly preferences: LocalAgentAlertPreferences;
  readonly nowMs: number;
}): LocalAlertDecision {
  if (input.previous === null) return { rows: [], completions: [] };
  const rows: LocalAgentRow[] = [];
  const completions: LocalAgentRow[] = [];
  for (const row of input.next) {
    const previous = input.previous.get(row.slot);
    if (
      row === previous ||
      !allowed(input.preferences, row.phase) ||
      (row.phase === "completed" && row.completionMuted)
    )
      continue;
    const before = previous?.phase;
    if (isAttention(row.phase)) {
      if (before === undefined || !isAttention(before)) rows.push(row);
      continue;
    }
    if (!isTerminal(row.phase) || before === undefined || isTerminal(before)) continue;
    const updatedAt = Date.parse(row.updatedAt);
    if (Number.isNaN(updatedAt) || input.nowMs - updatedAt > TERMINAL_FRESHNESS_MS) continue;
    (row.phase === "completed" ? completions : rows).push(row);
  }
  // Attention first, like the relay's alert ordering.
  rows.sort((a, b) => Number(isAttention(b.phase)) - Number(isAttention(a.phase)));
  return { rows, completions };
}

/** What a thread's card says: its state first, since a notification shade cuts a title's end. */
const CARD_TEXT: Partial<
  Record<
    AgentAwarenessPhase,
    { readonly state: string; readonly label: string; readonly body: string }
  >
> = {
  waiting_for_approval: {
    state: "approval",
    label: "Needs approval",
    body: "Waiting for you to approve a step.",
  },
  waiting_for_input: { state: "answer", label: "Needs answer", body: "Waiting for your answer." },
  completed: { state: "done", label: "Done", body: "The run finished." },
  failed: { state: "failed", label: "Failed", body: "The run failed." },
};

interface TrackedCompletion {
  readonly environmentId: EnvironmentId;
  readonly alertId: string;
  readonly postAtMs: number;
}

type LocalAlertObservations = ReadonlyMap<EnvironmentId, LocalAgentRowsBySlot>;
const MAX_TRACKED_POSTED_COMPLETIONS = 64;

export function createLocalCompletionTracker() {
  const tracked = new Map<string, TrackedCompletion>();
  return {
    track(slot: string, completion: TrackedCompletion) {
      tracked.delete(slot);
      tracked.set(slot, completion);
    },
    slots: () => tracked.keys(),
    observe(observations: LocalAlertObservations, nowMs: number) {
      const cancellations: Array<{ slot: string; postedAlertId: string | null }> = [];
      const postedSlots: string[] = [];
      for (const [slot, completion] of tracked) {
        const rows = observations.get(completion.environmentId);
        const row = rows?.get(slot);
        const held = nowMs < completion.postAtMs;
        if ((!rows && !held) || (row?.phase === "completed" && !row.completionMuted)) {
          if (!held) postedSlots.push(slot);
          continue;
        }
        tracked.delete(slot);
        cancellations.push({
          slot,
          postedAlertId:
            rows && (row === undefined || !isAttention(row.phase)) ? completion.alertId : null,
        });
      }
      for (const slot of postedSlots.slice(0, -MAX_TRACKED_POSTED_COMPLETIONS)) {
        tracked.delete(slot);
      }
      return cancellations;
    },
  };
}

/** A relay-shaped FCM data payload for the native renderer, which dedupes by `alert_id`. */
export function localAlertPayload(input: {
  readonly row: LocalAgentRow;
  readonly deviceId: string;
  readonly userId: string;
  readonly nowMs: number;
}): Record<string, string> | null {
  const { row } = input;
  const text = CARD_TEXT[row.phase];
  if (text === undefined) return null;
  return {
    t3_kind: "agent_activity",
    device_id: input.deviceId,
    user_id: input.userId,
    updated_at: String(input.nowMs),
    alert_id: `${row.key}|${row.phase}|${row.updatedAt}`,
    alert_title: `${text.label} · ${row.threadTitle}`,
    alert_body: text.body,
    alert_path: row.deepLink,
    alert_slot: row.slot,
    alert_state: text.state,
    alert_task: row.threadTitle,
    // This device knows the state but not what the agent said; a server's account outranks it.
    alert_generic: "1",
  };
}
