import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  bindFlarialFleetInput,
  createFlarialFleetInputSender,
  flarialFleetDeviceUrl,
  openFlarialFleetStream,
  type FlarialFleetInputActivity,
  type FlarialFleetStreamState,
} from "@t3tools/client-runtime/device/flarial-fleet";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FlarialFleetDevice } from "@t3tools/contracts/device";
import { ChevronLeft, Eye, Home, Lock, Monitor, MousePointer2, Square } from "lucide-react";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { observeResize } from "~/lib/observeResize";
import { cn, randomUUID } from "~/lib/utils";
import {
  deviceEnvironment,
  refreshDeviceHubAccess,
  renewDeviceHubAccess,
  useDeviceHubAccess,
} from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useStableCallback } from "~/hooks/useStableCallback";
import { RelativeTime } from "../RelativeTime";
import { DeviceRail, RailButton } from "./DeviceControlsRail";
import { fitDeviceFrame } from "./deviceFrameLayout";
import { DeviceLoadingView } from "./DeviceLoadingView";
import { DeviceNotice } from "./DeviceNotice";
import {
  fleetControlLabel,
  fleetLeaseKey,
  fleetLocalControlAtom,
  fleetTimeMs,
} from "./flarialFleetLease";

interface ControlSession {
  readonly sender: ReturnType<typeof createFlarialFleetInputSender>;
  readonly binding: ReturnType<typeof bindFlarialFleetInput>;
  readonly listeners: AbortController;
  readonly release: () => Promise<{ readonly _tag: string }>;
}

const IDLE_ACTIVITY: FlarialFleetInputActivity = { pending: false, roundTripMs: null };
const FRAME_PADDING = 24;
const RAIL_WIDTH = 56;

/** Held keys go up and queued input lands before the agent gets control back. */
async function handBack(session: ControlSession) {
  session.listeners.abort();
  session.binding.dispose();
  await session.sender.drain();
  session.sender.stop();
  return session.release();
}

/** Live view of an active lease. Mount only while shown: the open stream registers this viewer. */
export function FlarialFleetViewer(props: {
  readonly environmentId: EnvironmentId;
  readonly lease: FlarialFleetDevice;
  readonly name: string;
}) {
  const { lease, environmentId } = props;
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const access = useDeviceHubAccess(environmentId, lease.hostId);
  const [viewerId] = useState(randomUUID);
  const [generation, setGeneration] = useState(0);
  const [stream, setStream] = useState<FlarialFleetStreamState>({ status: "connecting" });
  const [controlling, setControlling] = useState(false);
  const [busy, setBusy] = useState<"take" | "release" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [activity, setActivity] = useState(IDLE_ACTIVITY);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [frameFocused, setFrameFocused] = useState(false);
  const [focusTakeOnMount, setFocusTakeOnMount] = useState(false);
  const canControl = useAtomValue(deviceEnvironment.fleetControl.permissionAtom(environmentId));
  const runControl = useAtomCommand(deviceEnvironment.fleetControl, { reportFailure: false });
  const setLocal = useAtomSet(fleetLocalControlAtom(fleetLeaseKey(lease)));
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const releaseRef = useRef<HTMLButtonElement | null>(null);
  const sessionRef = useRef<ControlSession | null>(null);

  const controlInput = { hostId: lease.hostId, deviceId: lease.id, viewerId };
  const streamUrl = access
    ? flarialFleetDeviceUrl(access, { deviceId: lease.id, viewerId }, "stream")
    : null;
  const credentials = access?.credentials ?? false;

  const endLocalControl = () => {
    setControlling(false);
    setLocal(false);
    setPointerLocked(false);
    setActivity(IDLE_ACTIVITY);
  };

  const loseControl = useStableCallback((reason: string) => {
    const session = sessionRef.current;
    if (!session) return;
    sessionRef.current = null;
    const hadFocus = frameRef.current?.contains(frameRef.current.ownerDocument.activeElement);
    session.listeners.abort();
    session.binding.dispose();
    session.sender.stop();
    void session.release();
    endLocalControl();
    setFocusTakeOnMount(hadFocus === true);
    setNotice(gt`Control went back to the agent. ${{ reason }}`);
  });

  const onStreamState = useStableCallback((next: FlarialFleetStreamState) => {
    setStream(next);
    if (next.status !== "error") return;
    if (next.httpStatus === 401) refreshDeviceHubAccess(environmentId);
    loseControl(gt`The live video disconnected.`);
  });

  // The stream outlives a hand-back so its held keys reach the game before the viewer leaves.
  const mountCanvas = (canvas: HTMLCanvasElement | null) => {
    if (!canvas || !streamUrl) return;
    const close = openFlarialFleetStream({
      url: streamUrl,
      credentials,
      canvas,
      onState: onStreamState,
    });
    return () => {
      const session = sessionRef.current;
      if (!session) return close();
      sessionRef.current = null;
      endLocalControl();
      void handBack(session).finally(close);
    };
  };

  const take = async () => {
    if (!frameRef.current || !access || sessionRef.current || busy) return;
    setBusy("take");
    setNotice(null);
    const result = await runControl({
      environmentId,
      input: { ...controlInput, action: "take" },
    });
    setBusy(null);
    if (result._tag === "Failure") {
      setNotice(formatEnvironmentQueryError(result.cause, resolve));
      return;
    }
    const frame = frameRef.current;
    const releaseControl = () =>
      runControl({ environmentId, input: { ...controlInput, action: "release" } });
    if (!frame) {
      void releaseControl();
      return;
    }
    let current = access;
    const sender = createFlarialFleetInputSender({
      target: { deviceId: lease.id, viewerId },
      getAccess: () => current,
      renewAccess: async () => {
        const renewed = await renewDeviceHubAccess(environmentId, lease.hostId);
        if (renewed) current = renewed;
        return renewed;
      },
      onError: (error) =>
        loseControl(error instanceof Error ? error.message : gt`Input could not be sent.`),
      onActivity: setActivity,
    });
    const listeners = new AbortController();
    const document = frame.ownerDocument;
    document.addEventListener(
      "pointerlockchange",
      () => setPointerLocked(document.pointerLockElement === frame),
      { signal: listeners.signal },
    );
    sessionRef.current = {
      sender,
      binding: bindFlarialFleetInput(frame, lease.platform, sender.send),
      listeners,
      release: releaseControl,
    };
    setControlling(true);
    setLocal(true);
    frame.focus();
  };

  const release = async () => {
    const session = sessionRef.current;
    if (!session) return;
    sessionRef.current = null;
    const viewer = viewerRef.current;
    const focusInside = viewer?.contains(viewer.ownerDocument.activeElement);
    endLocalControl();
    setFocusTakeOnMount(focusInside === true);
    setBusy("release");
    const result = await handBack(session);
    setBusy(null);
    if (result._tag === "Failure")
      setNotice(gt`Could not confirm the hand-back. The server releases control when you leave.`);
  };

  const lockPointer = () => {
    const pending = sessionRef.current?.binding.lockPointer();
    void Promise.resolve(pending).catch(() =>
      setNotice(gt`The browser did not lock the mouse. Click the stream and try again.`),
    );
  };

  const pressAndroid = (name: "back" | "home" | "recents") =>
    sessionRef.current?.sender.send({ t: "button", name });

  const [host, setHost] = useState({ width: 0, height: 0 });
  const hostRef = (element: HTMLDivElement | null) => {
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setHost((previous) =>
        previous.width === rect.width && previous.height === rect.height
          ? previous
          : { width: rect.width, height: rect.height },
      );
    };
    update();
    return observeResize(element, update);
  };
  const hasFrame = stream.status === "streaming" || stream.status === "stalled";
  const aspect = hasFrame
    ? stream.width / stream.height
    : lease.platform === "pc"
      ? 16 / 9
      : 9 / 20;
  const android = lease.platform === "android";
  const frame = fitDeviceFrame(
    aspect,
    host.width - FRAME_PADDING,
    host.height - FRAME_PADDING,
    android ? RAIL_WIDTH : 0,
  );

  const otherHolder = !controlling && lease.control !== null;
  const latency =
    activity.roundTripMs === null
      ? null
      : new Intl.NumberFormat(locale, {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        }).format(activity.roundTripMs / 1000);
  const hint = pointerLocked
    ? gt`Mouse locked. Press Esc to unlock.`
    : frameFocused
      ? gt`Keys go to the game. Shift+Esc leaves the stream.`
      : gt`Click the stream to send input.`;

  return (
    <div ref={viewerRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {notice ? <DeviceNotice onDismiss={() => setNotice(null)}>{notice}</DeviceNotice> : null}
      <div
        ref={hostRef}
        className={cn(
          "relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/90 p-3",
          android && "pr-17",
        )}
      >
        <div
          ref={frameRef}
          role="application"
          aria-label={gt`Live screen of ${{ name: props.name }}`}
          aria-describedby={controlling ? `${viewerId}-hint` : undefined}
          tabIndex={controlling ? 0 : -1}
          className={cn(
            "relative shrink-0 overflow-hidden bg-black outline-none ring-1 ring-white/10",
            android ? "rounded-3xl" : "rounded-md",
            controlling && "touch-none select-none ring-2 ring-primary",
            controlling && frameFocused && "ring-offset-2 ring-offset-black",
          )}
          style={{ width: frame.width, height: frame.height }}
          onFocus={() => setFrameFocused(true)}
          onBlur={() => setFrameFocused(false)}
          onKeyDownCapture={(event) => {
            // Escape alone belongs to the game; this chord leaves the stream without releasing.
            if (!controlling || event.key !== "Escape" || !event.shiftKey) return;
            event.preventDefault();
            event.stopPropagation();
            releaseRef.current?.focus();
          }}
        >
          <canvas key={generation} ref={mountCanvas} className="block size-full" />
        </div>
        {android ? (
          <DeviceRail label={gt`Android buttons`}>
            <RailButton
              tooltipSide="left"
              label={gt({ context: "device back button" })`Back`}
              disabled={!controlling}
              onClick={() => pressAndroid("back")}
            >
              <ChevronLeft />
            </RailButton>
            <RailButton
              tooltipSide="left"
              label={gt({ context: "device home button" })`Home`}
              disabled={!controlling}
              onClick={() => pressAndroid("home")}
            >
              <Home />
            </RailButton>
            <RailButton
              tooltipSide="left"
              label={gt({ context: "Android recent apps button" })`Recents`}
              disabled={!controlling}
              onClick={() => pressAndroid("recents")}
            >
              <Square />
            </RailButton>
          </DeviceRail>
        ) : null}
        {stream.status === "stalled" ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center p-4">
            <span className="rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground">
              <T>Video stalled. Waiting for new frames…</T>
            </span>
          </div>
        ) : null}
        {!hasFrame ? (
          <div className="absolute inset-0">
            <DeviceLoadingView
              icon={lease.platform === "pc" ? Monitor : undefined}
              name={props.name}
              stage="stream"
              message={
                stream.status === "error"
                  ? (stream.reason ?? gt`The live video stopped.`)
                  : gt`Connecting video…`
              }
              error={stream.status === "error"}
            >
              {stream.status === "error" ? (
                <Button size="sm" variant="outline" onClick={() => setGeneration(generation + 1)}>
                  <T>Reconnect</T>
                </Button>
              ) : null}
            </DeviceLoadingView>
          </div>
        ) : null}
      </div>
      <div
        role="group"
        aria-label={gt`Lease control`}
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-3 py-2 text-xs",
          controlling ? "border-primary/40 bg-primary/8" : "text-muted-foreground",
        )}
      >
        {controlling ? (
          <>
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-primary" />
              <span className="font-medium text-foreground">{gt`You have control`}</span>
            </span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground" />
                }
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 rounded-full",
                    activity.pending ? "bg-primary" : "bg-muted-foreground/40",
                  )}
                />
                {latency === null ? gt`No input sent yet` : gt`Input lag ${{ seconds: latency }} s`}
              </TooltipTrigger>
              <TooltipPopup>
                {gt`The dot lights while input is on its way. Lag is how long the last batch took to reach the game.`}
              </TooltipPopup>
            </Tooltip>
            <span id={`${viewerId}-hint`} className="min-w-0 flex-1 basis-48 text-muted-foreground">
              {hint}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {lease.platform === "pc" && !pointerLocked ? (
                <Button size="sm" variant="outline" onClick={lockPointer}>
                  <MousePointer2 />
                  <T>Lock mouse</T>
                </Button>
              ) : null}
              <Button ref={releaseRef} size="sm" onClick={() => void release()}>
                <T>Release to agent</T>
              </Button>
            </span>
          </>
        ) : (
          <>
            <span className="flex min-w-0 flex-1 basis-48 items-center gap-2">
              {otherHolder ? (
                <Lock className="size-3.5 shrink-0" />
              ) : (
                <Eye className="size-3.5 shrink-0" />
              )}
              <span className="min-w-0">
                {otherHolder ? (
                  <>
                    {fleetControlLabel(lease, false, resolve)}{" "}
                    {lease.control ? (
                      <span className="whitespace-nowrap">
                        {"· "}
                        <RelativeTime
                          timestamp={new Date(fleetTimeMs(lease.control.since)).toISOString()}
                        />
                      </span>
                    ) : null}
                  </>
                ) : canControl ? (
                  gt`Watching only. The agent keeps control.`
                ) : (
                  gt`Watching only. You can't control devices on this environment.`
                )}
              </span>
            </span>
            {canControl ? (
              <Button
                className="ml-auto"
                size="sm"
                variant={otherHolder ? "outline" : "default"}
                autoFocus={focusTakeOnMount}
                disabled={!hasFrame || busy !== null}
                onClick={() => void take()}
              >
                {busy !== null ? <Spinner size="xs" /> : null}
                {busy === "release" ? gt`Releasing…` : gt`Take over`}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
