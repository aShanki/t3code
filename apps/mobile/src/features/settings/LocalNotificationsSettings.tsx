import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Notifications from "expo-notifications";
import { useState } from "react";
import { Linking } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { localAgentAlertsAvailable } from "../../lib/personalFork";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { MutedScheduledTasksSettings } from "./ScheduledTaskNotificationSwitch";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** A personal fork's notifications, raised on this device. */
export function LocalNotificationsSettings() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferences);
  const alertsEnabled = loaded && preferences.value.localAgentAlertsEnabled !== false;
  const [denied, setDenied] = useState(false);
  const askPermission = () =>
    void Notifications.getPermissionsAsync()
      .then((status) =>
        status.granted || !status.canAskAgain ? status : Notifications.requestPermissionsAsync(),
      )
      .then((status) => setDenied(!status.granted))
      .catch(() => setDenied(true));
  return (
    <SettingsScreen title="Notifications">
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
      >
        <SettingsSection title="Agent activity">
          <SettingsSwitchRow
            icon="bell.badge"
            label="Agent alerts"
            subtitle="Approvals, questions, and finished or failed threads, raised by this device. While on, a silent notification keeps this app connected in the background."
            value={loaded ? alertsEnabled : null}
            onValueChange={(value) => {
              void save({ localAgentAlertsEnabled: value });
              if (value) askPermission();
            }}
          />
        </SettingsSection>
        {localAgentAlertsAvailable && loaded && preferences.value.mutedScheduledTasks?.length ? (
          <MutedScheduledTasksSettings tasks={preferences.value.mutedScheduledTasks} />
        ) : null}
        {denied ? (
          <>
            <Text className="text-sm text-foreground-muted">
              Notifications are turned off for this app in Android settings.
            </Text>
            <Button label="Open settings" onPress={() => void Linking.openSettings()} />
          </>
        ) : null}
        <Text className="text-sm text-foreground-muted">
          Agent alerts come from the app's own connections, so they stop when Android closes the
          app.
        </Text>
      </ScrollView>
    </SettingsScreen>
  );
}
