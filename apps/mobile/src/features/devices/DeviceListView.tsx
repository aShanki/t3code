import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DeviceServiceState,
  DeviceSummary,
  FlarialFleetDevice,
  FlarialFleetSourceState,
} from "@t3tools/contracts/device";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { deviceEnvironment } from "../../state/device";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  fleetControlLabel,
  fleetLeaseDetail,
  fleetLeaseKey,
  fleetLeaseName,
  sortFleetLeases,
  useFleetClock,
} from "./flarialFleetLease";
import type { ThreadDevicePreview } from "./threadDevicePreviews";

const PHONE_ICON = { ios: "iphone", android: "smartphone" } as const;

const deviceKey = (device: Pick<DeviceSummary, "hostId" | "id">) =>
  JSON.stringify([device.hostId, device.id]);

/**
 * Everything on the environment a thread can watch: its own devices first, then the rest.
 * Opening another simulator or emulator starts a session for this thread.
 */
export function DeviceListView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly state: DeviceServiceState | null;
  readonly stateError: string | null;
  readonly fleetSources: ReadonlyArray<typeof FlarialFleetSourceState.Type> | null;
  readonly fleetError: string | null;
  readonly previews: ReadonlyArray<ThreadDevicePreview>;
  readonly topInset: number;
  readonly bottomInset: number;
  readonly onSelect: (key: string) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const now = useFleetClock();
  const open = useAtomCommand(deviceEnvironment.open, { reportFailure: false });
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { state, previews } = props;
  const threadKeys = new Set(previews.map((preview) => preview.key));
  const otherDevices = (state?.devices ?? []).filter(
    (device) => !threadKeys.has(deviceKey(device)),
  );
  const fleetHosts = state?.hosts.filter((host) => host.kind === "flarial-fleet") ?? [];
  const otherLeases = sortFleetLeases(
    (props.fleetSources ?? []).flatMap((source) =>
      source.devices.filter((lease) => !threadKeys.has(fleetLeaseKey(lease))),
    ),
  );
  const fleetErrors = [
    ...(props.fleetSources ?? []).flatMap((source) =>
      source.error
        ? [
            `${fleetHosts.find((host) => host.id === source.hostId)?.label ?? source.hostId}: ${source.error}`,
          ]
        : [],
    ),
    ...(props.fleetError ? [props.fleetError] : []),
  ];
  const hostLabel = (hostId: string) => state?.hosts.find((host) => host.id === hostId)?.label;

  const openDevice = async (device: DeviceSummary) => {
    if (opening) return;
    setOpening(deviceKey(device));
    setError(null);
    const result = await open({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        hostId: device.hostId,
        deviceId: device.id,
        platform: device.platform,
      },
    });
    setOpening(null);
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, resolve));
    else props.onSelect(deviceKey({ hostId: result.value.hostId, id: result.value.deviceId }));
  };

  const loading = state === null && props.stateError === null;
  const empty =
    !loading && previews.length === 0 && otherDevices.length === 0 && otherLeases.length === 0;
  const leaseRow = (lease: FlarialFleetDevice) => (
    <ListRow
      key={fleetLeaseKey(lease)}
      icon={lease.platform === "pc" ? "desktopcomputer" : PHONE_ICON}
      label={fleetLeaseName(lease)}
      description={fleetLeaseDetail(lease, now, resolve)}
      meta={
        lease.error ? (
          <AppText textRole="footnote" className="text-danger-foreground">
            {lease.error}
          </AppText>
        ) : lease.state === "active" ? (
          <AppText textRole="footnote" className="text-foreground-muted">
            {[
              lease.threadId === props.threadId
                ? null
                : (lease.threadTitle ??
                  (lease.threadId
                    ? null
                    : gt({ context: "a test machine lease with no T3 Code thread" })`Unlinked`)),
              fleetControlLabel(lease, false, resolve),
            ]
              .filter(Boolean)
              .join(" · ")}
          </AppText>
        ) : undefined
      }
      disabled={lease.state !== "active"}
      onPress={() => props.onSelect(fleetLeaseKey(lease))}
    />
  );

  return (
    <ScrollView
      className="flex-1"
      contentContainerClassName="gap-6 px-4"
      contentContainerStyle={{
        paddingTop: props.topInset + 8,
        paddingBottom: props.bottomInset + 16,
      }}
    >
      {error ? (
        <Notice
          tone="danger"
          message={error}
          onDismiss={() => setError(null)}
          dismissLabel={gt`Dismiss device error`}
        />
      ) : null}
      {props.stateError ? <Notice tone="danger" message={props.stateError} /> : null}
      {fleetErrors.map((message) => (
        <Notice key={message} tone="danger" message={message} />
      ))}
      {loading ? (
        <View className="items-center py-10">
          <AppActivityIndicator colorClassName="accent-icon" />
        </View>
      ) : null}
      {empty ? (
        <EmptyState
          variant="plain"
          title={gt`No devices yet`}
          detail={
            fleetHosts.length > 0
              ? gt`Simulators, emulators and Flarial Fleet leases on this environment show up here. Ask an agent to open one, or request a lease with the flarial-fleet CLI.`
              : gt`Simulators and emulators on this environment show up here. Create one on the host, or ask an agent to open one.`
          }
        />
      ) : null}
      {previews.length > 0 ? (
        <ListSection title={gt`This thread`}>
          {previews.map((preview) =>
            preview.kind === "fleet" ? (
              leaseRow(preview.lease)
            ) : (
              <ListRow
                key={preview.key}
                icon={PHONE_ICON}
                label={preview.name}
                description={preview.description || undefined}
                onPress={() => props.onSelect(preview.key)}
              />
            ),
          )}
        </ListSection>
      ) : null}
      {otherDevices.length > 0 ? (
        <ListSection
          title={gt`Simulators and emulators`}
          footer={gt`Opening one starts it for this thread.`}
        >
          {otherDevices.map((device) => (
            <ListRow
              key={deviceKey(device)}
              icon={PHONE_ICON}
              label={device.name}
              description={[device.version, hostLabel(device.hostId)].filter(Boolean).join(" · ")}
              detail={
                opening === deviceKey(device)
                  ? gt`Opening…`
                  : device.booted
                    ? gt({ context: "verb, opens a running device" })`Open`
                    : gt({ context: "verb, boots a device" })`Start`
              }
              disabled={opening !== null}
              onPress={() => void openDevice(device)}
            />
          ))}
        </ListSection>
      ) : null}
      {otherLeases.length > 0 ? (
        <ListSection
          title={gt`Flarial Fleet leases`}
          footer={gt`Watching does not affect the agent. Agents drive leases with the flarial-fleet CLI.`}
        >
          {otherLeases.map(leaseRow)}
        </ListSection>
      ) : null}
    </ScrollView>
  );
}
