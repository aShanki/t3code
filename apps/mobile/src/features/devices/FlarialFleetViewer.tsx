import { useAtomValue } from "@effect/atom-react";
import {
  createFlarialFleetInputSender,
  flarialFleetDeviceUrl,
  type FlarialFleetInputActivity,
  type FlarialFleetStreamState,
} from "@t3tools/client-runtime/device/flarial-fleet";
import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FlarialFleetDevice, FlarialFleetInputEvent } from "@t3tools/contracts/device";
import * as Haptics from "expo-haptics";
import { T, useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { type GestureResponderEvent, Platform, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { Notice } from "../../components/ui/Notice";
import { uuidv4 } from "../../lib/uuid";
import { deviceEnvironment, renewDeviceHubAccess, useDeviceHubAccess } from "../../state/device";
import { formatEnvironmentQueryError } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { FleetStreamWebView } from "./FleetStreamWebView";
import { fleetControlLabel } from "./flarialFleetLease";

type Sender = ReturnType<typeof createFlarialFleetInputSender>;
type PointerMode = "pointer" | "look";

const IDLE_ACTIVITY: FlarialFleetInputActivity = { pending: false, roundTripMs: null };
const FRAME_PADDING = 12;
const TAP_SLOP = 8;
const LONG_PRESS_MS = 450;

const fraction = (value: number) => Math.max(0, Math.min(1, value));
const clampDelta = (value: number) => Math.max(-32767, Math.min(32767, Math.round(value)));

function fitFrame(aspect: number, width: number, height: number) {
  const availableWidth = Math.max(0, width - FRAME_PADDING * 2);
  const availableHeight = Math.max(0, height - FRAME_PADDING * 2);
  if (availableWidth / Math.max(availableHeight, 1) > aspect)
    return { width: availableHeight * aspect, height: availableHeight };
  return { width: availableWidth, height: availableWidth / aspect };
}

/** Live view of an active lease. Mount only while shown: the open stream registers this viewer. */
export function FlarialFleetViewer(props: {
  readonly environmentId: EnvironmentId;
  readonly lease: FlarialFleetDevice;
  readonly name: string;
  /** Space the screen's own controls cover at the top. */
  readonly topInset: number;
}) {
  const { environmentId, lease } = props;
  const gt = useGT();
  const resolve = useMessages();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const [viewerId] = useState(uuidv4);
  const { access, refresh } = useDeviceHubAccess(environmentId, lease.hostId, viewerId);
  const [generation, setGeneration] = useState(0);
  const [stream, setStream] = useState<FlarialFleetStreamState>({ status: "connecting" });
  const [controlling, setControlling] = useState(false);
  const [busy, setBusy] = useState<"take" | "release" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [activity, setActivity] = useState(IDLE_ACTIVITY);
  const [pointerMode, setPointerMode] = useState<PointerMode>("pointer");
  const [typing, setTyping] = useState(false);
  const [host, setHost] = useState({ width: 0, height: 0 });
  const canControl = useAtomValue(deviceEnvironment.fleetControl.permissionAtom(environmentId));
  const runControl = useAtomCommand(deviceEnvironment.fleetControl, { reportFailure: false });
  const senderRef = useRef<Sender | null>(null);
  const gestureRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    longPressed: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  const controlInput = { hostId: lease.hostId, deviceId: lease.id, viewerId };
  const releaseControl = () =>
    runControl({ environmentId, input: { ...controlInput, action: "release" } });
  const streamUrl = access
    ? flarialFleetDeviceUrl(access, { deviceId: lease.id, viewerId }, "stream")
    : null;

  const endLocalControl = () => {
    if (gestureRef.current?.timer) clearTimeout(gestureRef.current.timer);
    gestureRef.current = null;
    setControlling(false);
    setTyping(false);
    setActivity(IDLE_ACTIVITY);
  };

  const loseControl = (reason: string) => {
    const sender = senderRef.current;
    if (!sender) return;
    senderRef.current = null;
    sender.stop();
    void releaseControl();
    endLocalControl();
    setNotice(gt`Control went back to the agent. ${{ reason }}`);
  };

  // Leaving the screen hands control back after queued input lands, as web does on close.
  const handBackOnLeave = useEffectEvent(() => {
    const sender = senderRef.current;
    if (!sender) return;
    senderRef.current = null;
    void sender
      .drain()
      .catch(() => undefined)
      .finally(() => {
        sender.stop();
        void releaseControl();
      });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases fleet control on the server when the viewer unmounts
  useEffect(() => handBackOnLeave, []);

  const onStreamState = (next: FlarialFleetStreamState) => {
    setStream(next);
    if (next.status !== "error") return;
    if (next.httpStatus === 401) refresh();
    loseControl(gt`The live video disconnected.`);
  };

  const take = async () => {
    if (!access || senderRef.current || busy) return;
    setBusy("take");
    setNotice(null);
    const result = await runControl({ environmentId, input: { ...controlInput, action: "take" } });
    setBusy(null);
    if (result._tag === "Failure") {
      setNotice(formatEnvironmentQueryError(result.cause, resolve));
      return;
    }
    let current: DeviceHubAccess = access;
    senderRef.current = createFlarialFleetInputSender({
      target: { deviceId: lease.id, viewerId },
      getAccess: () => current,
      renewAccess: async () => {
        // A separate viewer key, so renewing input access leaves the open stream alone.
        const renewed = await renewDeviceHubAccess(
          environmentId,
          lease.hostId,
          `${viewerId}:input`,
        );
        if (renewed) current = renewed;
        return renewed;
      },
      onError: (error) =>
        loseControl(error instanceof Error ? error.message : gt`Input could not be sent.`),
      onActivity: setActivity,
    });
    void Haptics.selectionAsync();
    setControlling(true);
  };

  const release = async () => {
    const sender = senderRef.current;
    if (!sender) return;
    senderRef.current = null;
    endLocalControl();
    setBusy("release");
    await sender.drain().catch(() => undefined);
    sender.stop();
    const result = await releaseControl();
    setBusy(null);
    if (result._tag === "Failure")
      setNotice(gt`Could not confirm the hand-back. The server releases control when you leave.`);
  };

  const send = (event: FlarialFleetInputEvent) => senderRef.current?.send(event);
  const pressKey = (code: string) => {
    send({ t: "key", code, down: true });
    send({ t: "key", code, down: false });
  };
  const click = (b: 1 | 3, point: { x: number; y: number } | null) => {
    if (point) send({ t: "move", ...point });
    send({ t: "button", b, down: true });
    send({ t: "button", b, down: false });
  };

  const hasFrame = stream.status === "streaming" || stream.status === "stalled";
  const android = lease.platform === "android";
  const aspect = hasFrame ? stream.width / stream.height : android ? 9 / 20 : 16 / 9;
  const frame = fitFrame(aspect, host.width, host.height);
  const point = (event: GestureResponderEvent) => ({
    x: fraction(event.nativeEvent.locationX / Math.max(frame.width, 1)),
    y: fraction(event.nativeEvent.locationY / Math.max(frame.height, 1)),
  });

  const onGrant = (event: GestureResponderEvent) => {
    const { locationX, locationY } = event.nativeEvent;
    if (android) {
      send({ t: "touch", action: "down", ...point(event) });
      return;
    }
    const gesture = {
      startX: locationX,
      startY: locationY,
      lastX: locationX,
      lastY: locationY,
      moved: false,
      longPressed: false,
      timer: null as ReturnType<typeof setTimeout> | null,
    };
    const at = point(event);
    gesture.timer = setTimeout(() => {
      if (gestureRef.current !== gesture || gesture.moved) return;
      gesture.longPressed = true;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      click(3, pointerMode === "pointer" ? at : null);
    }, LONG_PRESS_MS);
    gestureRef.current = gesture;
  };
  const onMove = (event: GestureResponderEvent) => {
    if (android) {
      send({ t: "touch", action: "move", ...point(event) });
      return;
    }
    const gesture = gestureRef.current;
    if (!gesture || gesture.longPressed) return;
    const { locationX, locationY } = event.nativeEvent;
    if (
      !gesture.moved &&
      Math.hypot(locationX - gesture.startX, locationY - gesture.startY) < TAP_SLOP
    )
      return;
    gesture.moved = true;
    if (gesture.timer) clearTimeout(gesture.timer);
    if (pointerMode === "pointer") {
      send({ t: "move", ...point(event) });
    } else {
      // Finger travel maps to the same share of the game's screen.
      const scale = hasFrame ? stream.width / Math.max(frame.width, 1) : 1;
      const dx = clampDelta((locationX - gesture.lastX) * scale);
      const dy = clampDelta((locationY - gesture.lastY) * scale);
      if (dx !== 0 || dy !== 0) send({ t: "rel", dx, dy });
    }
    gesture.lastX = locationX;
    gesture.lastY = locationY;
  };
  const onEnd = (event: GestureResponderEvent, cancelled: boolean) => {
    if (android) {
      send({ t: "touch", action: "up", ...point(event) });
      return;
    }
    const gesture = gestureRef.current;
    gestureRef.current = null;
    if (!gesture) return;
    if (gesture.timer) clearTimeout(gesture.timer);
    if (!cancelled && !gesture.moved && !gesture.longPressed)
      click(1, pointerMode === "pointer" ? point(event) : null);
  };

  const otherHolder = !controlling && lease.control !== null;
  const latency =
    activity.roundTripMs === null
      ? null
      : new Intl.NumberFormat(locale, {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        }).format(activity.roundTripMs / 1000);
  const hint = android
    ? gt`Touches go to the device.`
    : pointerMode === "pointer"
      ? gt`Tap to click, hold to right-click, drag to move the pointer.`
      : gt`Drag to look around. Tap to click, hold to right-click.`;
  const background = themeVariables["--color-sheet-solid"];

  return (
    <View className="flex-1" style={{ paddingTop: props.topInset }}>
      {notice ? (
        <View className="px-3 pb-2">
          <Notice
            tone="danger"
            message={notice}
            onDismiss={() => setNotice(null)}
            dismissLabel={gt`Dismiss device error`}
          />
        </View>
      ) : null}
      <View
        className="flex-1 items-center justify-center"
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          setHost((previous) =>
            previous.width === width && previous.height === height ? previous : { width, height },
          );
        }}
      >
        {frame.width > 0 && frame.height > 0 ? (
          <View
            accessible
            accessibilityRole="image"
            accessibilityLabel={gt`Live screen of ${{ name: props.name }}`}
            className={
              controlling
                ? "overflow-hidden border-2 border-primary bg-black"
                : "overflow-hidden border border-border bg-black"
            }
            style={{
              width: frame.width,
              height: frame.height,
              borderRadius: android ? 24 : 8,
            }}
          >
            {streamUrl ? (
              <FleetStreamWebView
                key={`${generation}:${streamUrl}`}
                url={streamUrl}
                credentials={access?.credentials ?? false}
                background="#000"
                onState={onStreamState}
              />
            ) : null}
            {controlling ? (
              <View
                className="absolute inset-0"
                onStartShouldSetResponder={() => true}
                onMoveShouldSetResponder={() => true}
                onResponderTerminationRequest={() => false}
                onResponderGrant={onGrant}
                onResponderMove={onMove}
                onResponderRelease={(event) => onEnd(event, false)}
                onResponderTerminate={(event) => onEnd(event, true)}
              />
            ) : null}
          </View>
        ) : null}
        {stream.status === "stalled" ? (
          <View pointerEvents="none" className="absolute inset-x-0 bottom-3 items-center">
            <View className="rounded-full bg-card px-3 py-1">
              <AppText className="text-xs text-foreground-muted">
                <T>Video stalled. Waiting for new frames…</T>
              </AppText>
            </View>
          </View>
        ) : null}
        {!hasFrame ? (
          <View
            className="absolute inset-0 items-center justify-center gap-4 px-6"
            style={{ backgroundColor: background }}
          >
            {stream.status === "error" ? null : (
              <AppActivityIndicator color={themeVariables["--color-icon"]} />
            )}
            <AppText
              accessibilityLiveRegion="polite"
              selectable={stream.status === "error"}
              className="text-center text-sm text-foreground-muted"
            >
              {stream.status === "error"
                ? (stream.reason ?? gt`The live video stopped.`)
                : gt`Connecting video…`}
            </AppText>
            {stream.status === "error" ? (
              <View className="items-center">
                <Button
                  label={gt`Reconnect`}
                  tone="secondary"
                  onPress={() => {
                    setStream({ status: "connecting" });
                    setGeneration(generation + 1);
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
      <KeyboardStickyView offset={{ closed: 0, opened: insets.bottom }}>
        <View
          className={
            controlling
              ? "gap-3 border-t border-primary bg-sheet px-4 pt-3"
              : "gap-3 bg-sheet px-4 pt-3"
          }
          style={{ paddingBottom: Math.max(insets.bottom, 12) }}
        >
          {controlling ? (
            <>
              <View className="flex-row items-center gap-2">
                <View className="size-2 rounded-full bg-primary" />
                <AppText className="font-t3-medium text-sm text-foreground">
                  <T>You have control</T>
                </AppText>
                <View
                  className={
                    activity.pending
                      ? "ml-2 size-1.5 rounded-full bg-primary"
                      : "ml-2 size-1.5 rounded-full bg-subtle-strong"
                  }
                />
                <AppText className="flex-1 text-xs text-foreground-muted" numberOfLines={1}>
                  {latency === null
                    ? gt`No input sent yet`
                    : gt`Input lag ${{ seconds: latency }} s`}
                </AppText>
              </View>
              <AppText className="text-xs text-foreground-muted">{hint}</AppText>
              {typing ? (
                <AppTextInput
                  autoFocus
                  value=""
                  placeholder={gt`Type to send keys to the game`}
                  accessibilityLabel={gt`Keyboard input for ${{ name: props.name }}`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="off"
                  spellCheck={false}
                  // Android keyboards otherwise hold characters back for suggestions.
                  keyboardType={Platform.OS === "android" ? "visible-password" : "default"}
                  submitBehavior="submit"
                  returnKeyType="send"
                  onChangeText={(text) => {
                    if (text.length > 0) send({ t: "text", text });
                  }}
                  onKeyPress={(event) => {
                    if (event.nativeEvent.key === "Backspace") pressKey("Backspace");
                  }}
                  onSubmitEditing={() => pressKey("Enter")}
                  onBlur={() => setTyping(false)}
                  className="h-11 rounded-full bg-subtle px-4 text-base text-foreground"
                />
              ) : null}
              <View className="flex-row flex-wrap items-center gap-2">
                {android ? (
                  <>
                    <ControlPill
                      icon="arrow.left"
                      accessibilityLabel={gt({ context: "device back button" })`Back`}
                      onPress={() => send({ t: "button", name: "back" })}
                    />
                    <ControlPill
                      icon="house"
                      accessibilityLabel={gt({ context: "device home button" })`Home`}
                      onPress={() => send({ t: "button", name: "home" })}
                    />
                    <ControlPill
                      icon="square.on.square"
                      accessibilityLabel={gt({ context: "Android recent apps button" })`Recents`}
                      onPress={() => send({ t: "button", name: "recents" })}
                    />
                  </>
                ) : (
                  <>
                    <ControlPill
                      variant="pill"
                      label={
                        pointerMode === "look"
                          ? gt({ context: "touch moves the game camera" })`Look`
                          : gt({ context: "touch moves the mouse pointer" })`Pointer`
                      }
                      accessibilityLabel={
                        pointerMode === "look"
                          ? gt`Drag looks around. Switch to moving the pointer`
                          : gt`Drag moves the pointer. Switch to looking around`
                      }
                      onPress={() => setPointerMode(pointerMode === "look" ? "pointer" : "look")}
                    />
                    <ControlPill
                      variant="pill"
                      label={gt({ context: "the Escape key" })`Esc`}
                      accessibilityLabel={gt`Press Escape`}
                      onPress={() => pressKey("Escape")}
                    />
                    <ControlPill
                      variant="pill"
                      label={gt({ context: "the Tab key" })`Tab`}
                      accessibilityLabel={gt`Press Tab`}
                      onPress={() => pressKey("Tab")}
                    />
                  </>
                )}
                <ControlPill
                  icon="keyboard"
                  accessibilityLabel={typing ? gt`Hide keyboard` : gt`Type on the device`}
                  onPress={() => setTyping(!typing)}
                />
                <View className="ml-auto">
                  <Button
                    label={gt`Release to agent`}
                    tone="primary"
                    size="compact"
                    onPress={() => void release()}
                  />
                </View>
              </View>
            </>
          ) : (
            <View className="flex-row items-center gap-3">
              <SymbolView
                name={otherHolder ? { ios: "lock", android: "lock" } : "eye"}
                size={16}
                tintColorClassName="accent-icon-muted"
              />
              <AppText className="min-w-0 flex-1 text-sm text-foreground-muted">
                {otherHolder
                  ? fleetControlLabel(lease, false, resolve)
                  : canControl
                    ? gt`Watching only. The agent keeps control.`
                    : gt`Watching only. You can't control devices on this environment.`}
              </AppText>
              {canControl ? (
                <Button
                  label={busy === "release" ? gt`Releasing…` : gt`Take over`}
                  tone={otherHolder ? "secondary" : "primary"}
                  size="compact"
                  loading={busy !== null}
                  disabled={!hasFrame}
                  onPress={() => void take()}
                />
              ) : null}
            </View>
          )}
        </View>
      </KeyboardStickyView>
    </View>
  );
}
