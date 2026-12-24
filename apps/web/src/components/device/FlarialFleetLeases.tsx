import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceHostSummary, FlarialFleetDevice } from "@t3tools/contracts/device";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, CircleAlert, Monitor, Smartphone } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { DiscoveryList } from "~/components/ui/discovery-list";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useFlarialFleetSources } from "~/state/device";
import { buildThreadRouteParams } from "~/threadRoutes";
import {
  fleetControlLabel,
  fleetLeaseKey,
  fleetLeaseName,
  fleetLeaseStateLabel,
  fleetLocalControlAtom,
  fleetTimeLeftLabel,
  sortFleetLeases,
  useFleetClock,
} from "./flarialFleetLease";

/** One group per Flarial Fleet source, listing its live leases. Mount only while shown. */
export function FlarialFleetLeaseGroups(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly hosts: ReadonlyArray<DeviceHostSummary>;
}) {
  const gt = useGT();
  const sources = useFlarialFleetSources(props.environmentId);
  return (
    <>
      {props.hosts.map((host) => {
        const source = sources.data?.find((entry) => entry.hostId === host.id);
        const leases = source ? sortFleetLeases(source.devices) : [];
        return (
          <section key={host.id} className="space-y-3">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Monitor className="size-4 shrink-0" />
              <h3 className="font-medium">{host.label}</h3>
            </div>
            {source?.error || (!source && sources.error) ? (
              <p role="alert" className="flex items-start gap-2 text-xs text-destructive">
                <CircleAlert className="mt-px size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{source?.error ?? sources.error}</span>
              </p>
            ) : null}
            {leases.length > 0 ? (
              <DiscoveryList>
                {leases.map((lease) => (
                  <FlarialFleetLeaseRow
                    key={fleetLeaseKey(lease)}
                    environmentId={props.environmentId}
                    threadRef={props.threadRef}
                    lease={lease}
                  />
                ))}
              </DiscoveryList>
            ) : source ? (
              <p className="text-xs">
                <T>No fleet leases are running.</T>
              </p>
            ) : !sources.error ? (
              <p className="text-xs">{gt`Finding fleet leases…`}</p>
            ) : null}
          </section>
        );
      })}
    </>
  );
}

function FlarialFleetLeaseRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly lease: FlarialFleetDevice;
}) {
  const { lease } = props;
  const gt = useGT();
  const resolve = useMessages();
  const local = useAtomValue(fleetLocalControlAtom(fleetLeaseKey(lease)));
  const name = fleetLeaseName(lease);
  const openable = lease.state === "active";
  const open = () =>
    useRightPanelStore.getState().openDevice(props.threadRef, {
      hostId: lease.hostId,
      deviceId: lease.id,
      platform: lease.platform,
      name,
      source: "flarial-fleet",
    });
  return (
    <div className="flex items-center gap-3 px-3 py-3">
      <FlarialFleetLeaseSummary environmentId={props.environmentId} lease={lease}>
        {lease.state === "active" ? (
          <span
            className={cn(
              "truncate text-xs",
              local ? "font-medium text-primary" : "text-muted-foreground",
            )}
          >
            {fleetControlLabel(lease, local, resolve)}
          </span>
        ) : null}
        {lease.error ? (
          <TruncatedText className="truncate text-xs text-destructive" text={lease.error} />
        ) : null}
      </FlarialFleetLeaseSummary>
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="inline-flex shrink-0" tabIndex={openable ? undefined : 0}>
              <Button
                variant="outline"
                size="sm"
                disabled={!openable}
                aria-label={gt`Open ${{ name }}`}
                onClick={open}
              >
                <ArrowUpRight />
                {gt({ context: "verb, opens a running device" })`Open`}
              </Button>
            </span>
          }
        />
        <TooltipPopup>
          {openable
            ? gt`Watch the live screen. The agent keeps control until you take over.`
            : gt`Opens once the lease is active.`}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

/** The platform icon, name, purpose, owning thread, state and time left of a lease. */
export function FlarialFleetLeaseSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly lease: FlarialFleetDevice;
  readonly children?: ReactNode;
}) {
  const { lease } = props;
  const gt = useGT();
  const resolve = useMessages();
  const now = useFleetClock();
  const timeLeft = fleetTimeLeftLabel(lease.expires, now, resolve);
  const PlatformIcon = lease.platform === "pc" ? Monitor : Smartphone;
  return (
    <>
      <span
        className="grid size-8 shrink-0 place-items-center rounded-md border border-border/60"
        role="img"
        aria-label={lease.platform === "pc" ? gt`PC` : gt`Android`}
      >
        <PlatformIcon className="size-4" />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="max-w-full shrink-0 truncate text-sm font-medium text-foreground">
            {fleetLeaseName(lease)}
          </span>
          {lease.purpose ? (
            <TruncatedText
              className="min-w-0 truncate text-xs text-muted-foreground"
              text={lease.purpose}
            />
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {lease.threadId ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(
                      scopeThreadRef(props.environmentId, lease.threadId),
                    )}
                    className="min-w-0 truncate underline-offset-2 hover:text-foreground hover:underline"
                  />
                }
              >
                {lease.threadTitle || gt`Open thread`}
              </TooltipTrigger>
              <TooltipPopup>
                {lease.projectTitle && lease.threadTitle
                  ? `${lease.projectTitle} · ${lease.threadTitle}`
                  : gt`Open the thread that requested this lease`}
              </TooltipPopup>
            </Tooltip>
          ) : (
            <span className="shrink-0 italic">
              {gt({ context: "a test machine lease with no T3 Code thread" })`Unlinked`}
            </span>
          )}
          <span className="shrink-0">
            {`· ${fleetLeaseStateLabel(lease.state, resolve)}${timeLeft ? ` · ${timeLeft}` : ""}`}
          </span>
        </span>
        {props.children}
      </div>
    </>
  );
}

function TruncatedText(props: { readonly text: string; readonly className: string }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={props.className} />}>{props.text}</TooltipTrigger>
      <TooltipPopup>{props.text}</TooltipPopup>
    </Tooltip>
  );
}
