import { setBackgroundUse } from "@t3tools/client-runtime/connection";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import type { AgentAwarenessPhase } from "@t3tools/shared/agentAwareness";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Notifications from "expo-notifications";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { localAgentAlertsAvailable } from "../../lib/personalFork";
import type { MutedScheduledTask } from "../../persistence/mobile-preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { threadEnvironment } from "../../state/threads";
import {
  cancelLocalAndroidAgentAlert,
  receiveLocalAndroidAgentAlert,
  receiveLocalAndroidAgentAlertLater,
  setAndroidBackgroundConnection,
  withdrawLocalAndroidAgentAlert,
} from "./androidNotifications";
import {
  COMPLETION_CONFIRM_MS,
  createLocalAgentRowProjector,
  createLocalCompletionTracker,
  DEFAULT_LOCAL_ALERT_PREFERENCES,
  localAlertPayload,
  localAlertRows,
  type LocalAgentRow,
} from "./localAgentAlerts";

const LOCAL_DEVICE_ID = "local-alerts";
const LOCAL_USER_ID = "local";
const NO_MUTED_TASKS: readonly MutedScheduledTask[] = [];

interface LocalAlertInputs {
  readonly enabled: boolean;
  readonly mutedScheduledTasks: readonly MutedScheduledTask[];
  readonly snapshots: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: OrchestrationV2ShellSnapshot | null;
  }>;
}

const localAlertInputsAtom = Atom.make((get): LocalAlertInputs => {
  const preferences = get(mobilePreferencesAtom);
  const enabled =
    AsyncResult.isSuccess(preferences) && preferences.value.localAgentAlertsEnabled !== false;
  const catalog = get(environmentCatalog.catalogValueAtom);
  return {
    enabled,
    mutedScheduledTasks: AsyncResult.isSuccess(preferences)
      ? (preferences.value.mutedScheduledTasks ?? NO_MUTED_TASKS)
      : NO_MUTED_TASKS,
    snapshots: Array.from(enabledEnvironmentIds(catalog), (environmentId) => ({
      environmentId,
      snapshot: get(threadEnvironment.snapshotAtom(environmentId)),
    })),
  };
}).pipe(Atom.withLabel("mobile:local-agent-alerts:inputs"));

/**
 * Personal forks cannot receive T3's relay pushes, so they raise the same alerts from the
 * environment streams this app already holds. A foreground service keeps those connections
 * open while the app is in the background; it is started only while the app is in front,
 * as Android requires.
 */
export function installLocalAgentAlerts(): () => void {
  if (!localAgentAlertsAvailable) return () => {};

  // Per environment: absent until its first snapshot, which is a replay and never alerts.
  const previous = new Map<EnvironmentId, ReadonlyMap<string, LocalAgentRow>>();
  const projectRows = createLocalAgentRowProjector();
  const held = new Map<string, AgentAwarenessPhase>();
  const completions = createLocalCompletionTracker();
  const backgroundWork = Symbol("local-agent-alerts");
  let backgroundEnvironmentIds: ReadonlySet<EnvironmentId> | undefined;
  let enabled = true;
  let environmentCount = 0;
  let permissionRequested = false;

  const observe = (
    observations: ReadonlyMap<EnvironmentId, ReadonlyMap<string, LocalAgentRow>>,
  ) => {
    const nowMs = Date.now();
    for (const [slot, phase] of held) {
      let observedPhase: AgentAwarenessPhase | undefined;
      for (const rows of observations.values()) {
        observedPhase = rows.get(slot)?.phase ?? observedPhase;
      }
      if (observedPhase !== phase) {
        held.delete(slot);
        cancelLocalAndroidAgentAlert(slot);
      }
    }
    for (const { slot, postedAlertId } of completions.observe(observations, nowMs)) {
      cancelLocalAndroidAgentAlert(slot);
      if (postedAlertId !== null) withdrawLocalAndroidAgentAlert(postedAlertId);
    }

    const alert = (environmentId: EnvironmentId, row: LocalAgentRow, delayMs: number) => {
      const postAtMs = nowMs + delayMs;
      const payload = localAlertPayload({
        row,
        deviceId: LOCAL_DEVICE_ID,
        userId: LOCAL_USER_ID,
        nowMs: postAtMs,
      });
      if (!payload?.alert_id) return;
      if (delayMs === 0) {
        receiveLocalAndroidAgentAlert(payload);
        return;
      }
      if (row.phase === "completed") {
        completions.track(row.slot, { environmentId, alertId: payload.alert_id, postAtMs });
      } else {
        held.set(row.slot, row.phase);
      }
      receiveLocalAndroidAgentAlertLater(payload, delayMs, row.slot);
    };

    for (const [environmentId, rows] of observations) {
      const before = previous.get(environmentId) ?? null;
      if (rows === before) continue;
      previous.set(environmentId, rows);
      if (!enabled) continue;
      const decision = localAlertRows({
        previous: before,
        next: rows.values(),
        preferences: DEFAULT_LOCAL_ALERT_PREFERENCES,
        nowMs,
      });
      for (const row of decision.rows) {
        alert(environmentId, row, 0);
      }
      for (const row of decision.completions) {
        alert(environmentId, row, COMPLETION_CONFIRM_MS);
      }
    }
  };

  const syncBackgroundConnection = () => {
    if (!enabled || environmentCount === 0) {
      setAndroidBackgroundConnection(false, "");
      return;
    }
    // Android refuses to start a foreground service from the background.
    if (AppState.currentState !== "active") return;
    if (!permissionRequested) {
      permissionRequested = true;
      void Notifications.getPermissionsAsync()
        .then((status) =>
          status.granted || !status.canAskAgain ? status : Notifications.requestPermissionsAsync(),
        )
        .catch(() => undefined);
    }
    setAndroidBackgroundConnection(
      true,
      `Connected to ${environmentCount} environment${environmentCount === 1 ? "" : "s"}`,
    );
  };

  const stopInputs = appAtomRegistry.subscribe(
    localAlertInputsAtom,
    (inputs) => {
      const enabledChanged = enabled !== inputs.enabled;
      enabled = inputs.enabled;
      environmentCount = inputs.snapshots.length;
      const registeredIds = backgroundEnvironmentIds;
      if (
        enabledChanged ||
        registeredIds === undefined ||
        registeredIds.size !== (enabled ? environmentCount : 0) ||
        (enabled &&
          inputs.snapshots.some(({ environmentId }) => !registeredIds.has(environmentId)))
      ) {
        const environmentIds = enabled
          ? inputs.snapshots.map(({ environmentId }) => environmentId)
          : [];
        backgroundEnvironmentIds = new Set(environmentIds);
        setBackgroundUse(backgroundWork, environmentIds);
      }
      for (const environmentId of previous.keys()) {
        if (!inputs.snapshots.some((entry) => entry.environmentId === environmentId)) {
          previous.delete(environmentId);
        }
      }
      observe(projectRows(inputs.snapshots, inputs.mutedScheduledTasks));
      syncBackgroundConnection();
    },
    { immediate: true },
  );
  const appState = AppState.addEventListener("change", syncBackgroundConnection);

  return () => {
    stopInputs();
    appState.remove();
    setBackgroundUse(backgroundWork, []);
    for (const slot of held.keys()) cancelLocalAndroidAgentAlert(slot);
    for (const slot of completions.slots()) cancelLocalAndroidAgentAlert(slot);
    setAndroidBackgroundConnection(false, "");
  };
}
