import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Monitor } from "lucide-react";
import { T, useGT } from "gt-react";

import { Button } from "~/components/ui/button";
import { focusPanelTerminalAfterClose } from "~/lib/terminalFocus";
import {
  selectThreadRightPanelState,
  useRightPanelStore,
  type RightPanelSurface,
} from "~/rightPanelStore";
import { useFlarialFleetSources } from "~/state/device";
import { PreviewPanelShell, type PreviewPanelMode } from "../preview/PreviewPanelShell";
import { DeviceLoadingView } from "./DeviceLoadingView";
import { FlarialFleetLeaseSummary } from "./FlarialFleetLeases";
import { FlarialFleetViewer } from "./FlarialFleetViewer";
import { fleetLeaseName } from "./flarialFleetLease";

/** A Devices tab showing one Flarial Fleet lease. */
export function FlarialFleetPanel(props: {
  readonly mode: PreviewPanelMode;
  readonly threadRef: ScopedThreadRef;
  readonly surface: Extract<RightPanelSurface, { kind: "device" }>;
  readonly target: { readonly hostId: string; readonly deviceId: string; readonly name: string };
  readonly visible: boolean;
}) {
  const gt = useGT();
  const { environmentId } = props.threadRef;
  const sources = useFlarialFleetSources(props.visible ? environmentId : null);
  const source = sources.data?.find((entry) => entry.hostId === props.target.hostId);
  const lease = source?.devices.find((entry) => entry.id === props.target.deviceId);
  const icon = lease?.platform === "android" ? undefined : Monitor;
  const name = lease ? fleetLeaseName(lease) : props.target.name;

  const closeTab = () => {
    const store = useRightPanelStore.getState();
    const { activeSurfaceId } = selectThreadRightPanelState(store.byThreadKey, props.threadRef);
    store.closeSurface(props.threadRef, props.surface.id);
    focusPanelTerminalAfterClose(props.threadRef, activeSurfaceId);
  };

  const sourceError = source?.error ?? (source ? null : sources.error);
  return (
    <PreviewPanelShell mode={props.mode}>
      <div className="@container relative flex min-h-0 flex-1 flex-col">
        {lease ? (
          <div className="flex shrink-0 items-center gap-3 border-b px-3 py-2">
            <FlarialFleetLeaseSummary environmentId={environmentId} lease={lease} />
          </div>
        ) : null}
        {!props.visible ? null : lease?.state === "active" ? (
          <FlarialFleetViewer
            key={`${lease.hostId}\u0000${lease.id}`}
            environmentId={environmentId}
            lease={lease}
            name={name}
          />
        ) : lease ? (
          <DeviceLoadingView
            icon={icon}
            name={name}
            stage="opening"
            message={
              lease.error ??
              (lease.state === "releasing"
                ? gt`This lease is ending.`
                : lease.state === "starting"
                  ? gt`Starting the machine. The live screen opens when it is ready.`
                  : gt`Waiting for a free machine. The live screen opens when the lease starts.`)
            }
            error={lease.error !== null || lease.state === "releasing"}
          />
        ) : sources.data === null && sourceError === null ? (
          <DeviceLoadingView icon={icon} name={name} stage="opening" message={gt`Finding lease…`} />
        ) : (
          <DeviceLoadingView
            icon={icon}
            name={name}
            stage="opening"
            message={sourceError ?? gt`This lease has ended.`}
            error
          >
            <Button size="sm" variant="outline" onClick={closeTab}>
              <T>Close tab</T>
            </Button>
          </DeviceLoadingView>
        )}
      </div>
    </PreviewPanelShell>
  );
}
