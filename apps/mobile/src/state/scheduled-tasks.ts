import {
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { localAgentAlertsAvailable } from "../lib/personalFork";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { refreshMutedScheduledTasks } from "./scheduled-task-alert-preferences";
import { serverEnvironment } from "./server";

const scheduledTasksWithMuteRefreshAtom = Atom.family((environmentId: EnvironmentId) =>
  createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "mobile:scheduled-tasks",
    tag: WS_METHODS.scheduledTasksSubscribe,
    transform: (stream) =>
      stream.pipe(
        Stream.tap(({ tasks }) =>
          AtomRegistry.getResult(appAtomRegistry, mobilePreferencesAtom).pipe(
            Effect.map(({ mutedScheduledTasks = [] }) => {
              if (
                refreshMutedScheduledTasks(mutedScheduledTasks, environmentId, tasks) ===
                mutedScheduledTasks
              )
                return;
              void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
                transform: (current) => ({
                  mutedScheduledTasks: refreshMutedScheduledTasks(
                    current.mutedScheduledTasks ?? [],
                    environmentId,
                    tasks,
                  ),
                }),
              });
            }),
            Effect.ignore,
          ),
        ),
      ),
  })({ environmentId, input: {} }),
);

export function scheduledTasksAtom(environmentId: EnvironmentId) {
  return localAgentAlertsAvailable
    ? scheduledTasksWithMuteRefreshAtom(environmentId)
    : serverEnvironment.scheduledTasksLive({ environmentId, input: {} });
}
