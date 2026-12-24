import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DeviceServiceState,
  FlarialFleetDevice,
  FlarialFleetSourceState,
} from "@t3tools/contracts/device";

import { fleetLeaseKey, fleetLeaseName, sortFleetLeases } from "./flarialFleetLease";

/** A `deviceKey` that opens the environment's device list instead of one device. */
export const DEVICE_LIST_KEY = "list";

/** Host identity is part of the selection because Android serials repeat across hosts. */
export function threadDevicePreviews(
  state: DeviceServiceState | null,
  threadId: ThreadId,
  fleetSources: ReadonlyArray<typeof FlarialFleetSourceState.Type> | null = null,
  /** A lease opened from the lease list stays selectable even when another thread owns it. */
  extraFleetKey: string | null = null,
) {
  const simulators = (state?.sessions ?? [])
    .filter((session) => session.threadId === threadId)
    .map((session) => {
      const device = state?.devices.find(
        (device) => device.hostId === session.hostId && device.id === session.deviceId,
      );
      const host = state?.hosts.find((host) => host.id === session.hostId);
      return {
        kind: "simulator" as const,
        key: JSON.stringify([session.hostId, session.deviceId]),
        session,
        name: device?.name ?? (session.platform === "ios" ? "iOS Simulator" : "Android Emulator"),
        description: [device?.version, host?.label].filter(Boolean).join(" · "),
        serveSimOnly: host?.kind === "simlock",
      };
    });
  const leases = sortFleetLeases(
    (fleetSources ?? []).flatMap((source) =>
      source.devices.filter(
        (lease) => lease.threadId === threadId || fleetLeaseKey(lease) === extraFleetKey,
      ),
    ),
  ).map((lease) => fleetDevicePreview(lease, state));
  return [...simulators, ...leases];
}

export function fleetDevicePreview(lease: FlarialFleetDevice, state: DeviceServiceState | null) {
  return {
    kind: "fleet" as const,
    key: fleetLeaseKey(lease),
    lease,
    name: fleetLeaseName(lease),
    description: [
      lease.purpose || null,
      state?.hosts.find((host) => host.id === lease.hostId)?.label ?? null,
    ]
      .filter(Boolean)
      .join(" · "),
  };
}

export type ThreadDevicePreview = ReturnType<typeof threadDevicePreviews>[number];

export function selectedThreadDevicePreview(
  previews: ReadonlyArray<ThreadDevicePreview>,
  selectedKey: string | null,
) {
  return previews.find((preview) => preview.key === selectedKey) ?? previews[0] ?? null;
}

export const hasFleetSource = (state: DeviceServiceState | null) =>
  state?.hosts.some((host) => host.kind === "flarial-fleet") ?? false;
