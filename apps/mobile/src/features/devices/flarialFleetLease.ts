import type { FlarialFleetDevice } from "@t3tools/contracts";
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { m, type MessageResolver } from "../../i18n/messages";

/** Every T3 Code viewer takes control under the broker token's holder name. */
const T3_FLEET_HOLDER = "t3-devices";

export const fleetLeaseKey = (lease: Pick<FlarialFleetDevice, "hostId" | "id">) =>
  JSON.stringify(["flarial-fleet", lease.hostId, lease.id]);

export const fleetLeaseName = ({
  client: build,
  gameVersion,
}: Pick<FlarialFleetDevice, "client" | "gameVersion">) =>
  gameVersion ? `${build} · ${gameVersion}` : build;

/** The broker sends Unix seconds; tolerate milliseconds. */
const fleetTimeMs = (value: number) => (value < 1e11 ? value * 1000 : value);

const STATE_ORDER: Record<FlarialFleetDevice["state"], number> = {
  active: 0,
  starting: 1,
  queued: 2,
  releasing: 3,
};

export const sortFleetLeases = (leases: ReadonlyArray<FlarialFleetDevice>) =>
  [...leases].sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      (a.expires ?? Infinity) - (b.expires ?? Infinity) ||
      a.id.localeCompare(b.id),
  );

export function fleetLeaseStateLabel(
  state: FlarialFleetDevice["state"],
  resolve: MessageResolver = m,
) {
  switch (state) {
    case "queued":
      return resolve(msg({ context: "a test machine lease waiting for a machine" })`Queued`);
    case "starting":
      return resolve(msg({ context: "a test machine lease that is booting" })`Starting`);
    case "active":
      return resolve(msg({ context: "a test machine lease that is running" })`Active`);
    case "releasing":
      return resolve(msg({ context: "a test machine lease that is shutting down" })`Ending`);
  }
}

export function fleetTimeLeftLabel(
  expires: number | null,
  nowMs: number,
  resolve: MessageResolver = m,
) {
  if (expires === null) return null;
  const minutes = Math.floor((fleetTimeMs(expires) - nowMs) / 60_000);
  if (minutes < 0) return resolve(msg("Expired"));
  if (minutes < 1) return resolve(msg("Under 1m left"));
  if (minutes < 60) return resolve(msg`${{ count: minutes }}m left`);
  return resolve(msg`${{ hours: Math.floor(minutes / 60) }}h ${{ minutes: minutes % 60 }}m left`);
}

const CLOCK_TICK_MS = 15_000;
const subscribeClock = (onChange: () => void) => {
  const timer = setInterval(onChange, CLOCK_TICK_MS);
  return () => clearInterval(timer);
};
const readClock = () => Math.floor(Date.now() / CLOCK_TICK_MS) * CLOCK_TICK_MS;

/** A coarse clock for lease countdowns that shows whole minutes. */
export function useFleetClock() {
  return useSyncExternalStore(subscribeClock, readClock, readClock);
}

export function fleetControlLabel(
  lease: Pick<FlarialFleetDevice, "control">,
  local: boolean,
  resolve: MessageResolver = m,
) {
  if (lease.control === null) return resolve(msg("Agent has control"));
  if (local) return resolve(msg("You have control"));
  if (lease.control.holder === T3_FLEET_HOLDER)
    return resolve(msg("Another T3 Code viewer has control"));
  return resolve(msg`${{ holder: lease.control.holder }} has control`);
}

/** The lease's purpose, owner, thread, state and time left, as one line for lists and menus. */
export function fleetLeaseDetail(
  lease: FlarialFleetDevice,
  nowMs: number,
  resolve: MessageResolver = m,
) {
  const platform = lease.platform === "pc" ? resolve(msg("PC")) : resolve(msg("Android"));
  return [
    platform,
    lease.purpose || null,
    lease.owner || null,
    fleetLeaseStateLabel(lease.state, resolve),
    fleetTimeLeftLabel(lease.expires, nowMs, resolve),
  ]
    .filter(Boolean)
    .join(" · ");
}
