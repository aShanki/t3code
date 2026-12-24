import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { View } from "react-native";

import type { MutedScheduledTask } from "../../persistence/mobile-preferences";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  scheduledTaskAlertPreference,
  scheduledTaskMuteUpdate,
} from "../../state/scheduled-task-alert-preferences";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function ScheduledTaskNotificationSwitch({
  environmentId,
  task,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
}) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferences);
  const muted =
    loaded &&
    preferences.value.mutedScheduledTasks?.some(
      (entry) => entry.environmentId === environmentId && entry.taskId === task.id,
    );
  return (
    <SettingsSwitchRow
      label="Notify when done"
      disabled={!loaded}
      value={!muted}
      onValueChange={(value) =>
        void save(
          scheduledTaskMuteUpdate(scheduledTaskAlertPreference(environmentId, task), !value),
        )
      }
    />
  );
}

export function MutedScheduledTasksSettings({
  tasks,
}: {
  readonly tasks: readonly MutedScheduledTask[];
}) {
  const { environments } = useEnvironments();
  const save = useAtomCommand(saveMobilePreferences);
  const labels = new Map(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );
  return (
    <SettingsSection
      title={`Muted scheduled tasks (${tasks.length})`}
      footer="Turn on a task to get completion alerts again."
    >
      {tasks.map((task, index) => (
        <View
          key={JSON.stringify([task.environmentId, task.taskId])}
          className={index === 0 ? undefined : "border-t border-border-subtle"}
        >
          <SettingsSwitchRow
            label={task.title}
            subtitle={labels.get(task.environmentId) ?? task.environmentId}
            value={false}
            onValueChange={() => void save(scheduledTaskMuteUpdate(task, false))}
          />
        </View>
      ))}
    </SettingsSection>
  );
}
