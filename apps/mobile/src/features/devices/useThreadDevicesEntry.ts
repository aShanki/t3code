import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { Keyboard } from "react-native";

import { useThreadDevicePreviewCount } from "../../state/device";
import { useOpenThreadInspector } from "../threads/thread-inspector-navigation";
import { DEVICE_LIST_KEY } from "./threadDevicePreviews";

/**
 * The thread's always-available Devices entry: shown whenever the environment has device
 * support or a Flarial Fleet source, even before the thread has a device.
 */
export function useThreadDevicesEntry(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** False for a draft, which has no thread to open devices for yet. */
  readonly hasThread: boolean;
  readonly settings:
    | Pick<ServerSettings, "enableDeviceSupport" | "flarialFleetDeviceHosts">
    | null
    | undefined;
}) {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  // Fleet leases stream through the server, not the hub, so a fleet source is its own opt-in.
  const enabled =
    input.hasThread &&
    (input.settings?.enableDeviceSupport === true ||
      (input.settings?.flarialFleetDeviceHosts.length ?? 0) > 0);
  const count = useThreadDevicePreviewCount({
    environmentId: input.environmentId,
    threadId: input.threadId,
    enabled,
  });
  if (!enabled) return null;
  const thread = { environmentId: input.environmentId, threadId: input.threadId };
  return {
    count,
    open: () => {
      Keyboard.dismiss();
      if (openInspector(thread, { type: "device", ...thread, deviceKey: DEVICE_LIST_KEY })) return;
      navigation.navigate("ThreadDevicePreview", { ...thread, deviceKey: DEVICE_LIST_KEY });
    },
  };
}
