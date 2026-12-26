import { SheetCloseButton } from "../../components/ui/SheetHeader";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import {
  deviceToolVersionLabels,
  deviceToolUpdateOwnership,
  deviceToolUpdatePolicy,
} from "@t3tools/client-runtime/state/device";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useMessages, msg, T, useGT } from "gt-react-native";
import { useEffect, useRef, useState, type RefObject } from "react";
import * as Haptics from "expo-haptics";
import { Accelerometer } from "expo-sensors";
import { Pressable, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { GlassSurface } from "../../components/ui/GlassSurface";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../components/ui/menuActionItems";
import { AppBar } from "../../components/ui/AppBar";

import { useBarOverlap } from "../../components/ui/useBarInset";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import { useAppForeground } from "../../lib/appState";
import { useHardwareBack } from "../../lib/backHandler";
import { deriveBottomControlInsets } from "../../lib/reserved-regions";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { uuidv4 } from "../../lib/uuid";
import { deviceEnvironment, useDeviceHubAccess } from "../../state/device";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { DeviceListView } from "./DeviceListView";
import { DeviceStreamWebView, type DeviceStreamRef } from "./DeviceStreamWebView";
import { FlarialFleetViewer } from "./FlarialFleetViewer";
import { fleetLeaseDetail, fleetControlLabel, useFleetClock } from "./flarialFleetLease";
import {
  DEVICE_LIST_KEY,
  hasFleetSource,
  selectedThreadDevicePreview,
  threadDevicePreviews,
  type ThreadDevicePreview,
} from "./threadDevicePreviews";
import { createShakeDetector } from "./shakeDetector";

/** Height of the floating top controls, which the stream otherwise sits under. */
const TOP_CONTROLS_HEIGHT = 60;

const OVERLAY_ENTERING = FadeIn.duration(160).reduceMotion(ReduceMotion.System);
const OVERLAY_EXITING = FadeOut.duration(120).reduceMotion(ReduceMotion.System);

type DevicePreviewRouteScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly deviceKey?: string;
}>;

export function DevicePreviewRouteScreen({ route }: DevicePreviewRouteScreenProps) {
  const navigation = useNavigation();
  const onClose = () => navigation.goBack();
  const { environmentId, threadId } = route.params;
  const isBlankLink = environmentId.trim().length === 0 || threadId.trim().length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops a deep-linked route with a blank environment or thread off the navigator
  useEffect(() => {
    if (isBlankLink) onClose();
  }, [isBlankLink, onClose]);
  if (isBlankLink) return null;
  return (
    <DevicePreviewScreen
      environmentId={EnvironmentId.make(environmentId)}
      threadId={ThreadId.make(threadId)}
      initialDeviceKey={route.params.deviceKey}
      onClose={onClose}
    />
  );
}

export function DevicePreviewScreen({
  environmentId,
  threadId,
  onClose,
  onMaximize,
  initialDeviceKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onClose: () => void;
  readonly onMaximize?: (deviceKey: string | null) => void;
  readonly initialDeviceKey?: string;
}) {
  const m = useMessages();
  const embedded = onMaximize !== undefined;
  const insets = useSafeAreaInsets();
  // In a pane the stream sits below the pane's bar, which content otherwise slides under.
  const barOverlap = useBarOverlap();
  // NativeColumnContent already insets the sides, so only a book fold moves the hidden-controls pill.
  const handleBounds = deriveBottomControlInsets(useNativeColumnLayoutMetrics());
  const { themeVariables } = useAppearancePreferences();
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const startsWithList = initialDeviceKey === DEVICE_LIST_KEY;
  const now = useFleetClock();
  const [selectedKey, setSelectedKey] = useState<string | null>(
    startsWithList ? null : (initialDeviceKey ?? null),
  );
  const [listChosen, setListChosen] = useState(startsWithList);
  // Once the list has been shown, leaving a device goes back to it instead of closing.
  const [listVisited, setListVisited] = useState(startsWithList);
  const [inputConnected, setInputConnected] = useState(false);
  const gt = useGT();
  const [streamAttempt, setStreamAttempt] = useState(0);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const retryHost = useAtomCommand(deviceEnvironment.list);
  const shutdown = useAtomCommand(deviceEnvironment.shutdown, { reportFailure: false });
  const streamRef = useRef<DeviceStreamRef>(null);
  const state = useEnvironmentQuery(deviceEnvironment.state({ environmentId, input: {} }));
  // The fleet list polls its broker, so it is read only while this screen is on screen.
  const hasFleet = hasFleetSource(state.data);
  const fleet = useEnvironmentQuery(
    hasFleet && focused && foreground
      ? deviceEnvironment.fleetSources({ environmentId, input: {} })
      : null,
  );
  // Paused in the background, the lease list is unknown rather than empty.
  const fleetReady = !hasFleet || fleet.data !== null || fleet.error !== null;
  const loaded = state.data !== null && fleetReady;
  const devicePreviews = threadDevicePreviews(state.data, threadId, fleet.data, selectedKey);
  const showingList = listChosen || (listVisited && loaded && devicePreviews.length === 0);
  const previews = showingList
    ? threadDevicePreviews(state.data, threadId, fleet.data)
    : devicePreviews;
  const preview = showingList ? null : selectedThreadDevicePreview(previews, selectedKey);
  const fleetPreview = preview?.kind === "fleet" ? preview : null;
  const simulatorPreview = preview?.kind === "simulator" ? preview : null;
  const showList = () => {
    setListChosen(true);
    setListVisited(true);
    setInputConnected(false);
    setControlsVisible(true);
  };
  const selectDevice = (key: string) => {
    setSelectedKey(key);
    setListChosen(false);
  };
  const topInset = embedded ? 0 : Math.max(insets.top, 12) + TOP_CONTROLS_HEIGHT;
  const onInputConnected = async (connected: boolean) => {
    setInputConnected(connected);
    if (!connected) setControlsVisible(true);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the focused route through the navigator once the thread has no device previews
  useEffect(() => {
    if (focused && !listVisited && loaded && previews.length === 0) onClose();
  }, [focused, listVisited, loaded, previews.length, onClose]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the Accelerometer while focused to toggle controls on a shake
  useEffect(() => {
    if (!focused || !foreground || embedded) return;
    const shaken = createShakeDetector();
    Accelerometer.setUpdateInterval(50);
    const subscription = Accelerometer.addListener((sample) => {
      if (!shaken({ ...sample, timestamp: sample.timestamp * 1000 })) return;
      void Haptics.selectionAsync();
      setControlsVisible((visible) => !visible);
    });
    return () => subscription.remove();
  }, [focused, foreground, embedded]);
  useHardwareBack(!controlsVisible, () => {
    setControlsVisible(true);
    return true;
  });
  useHardwareBack(controlsVisible && !showingList && listVisited, () => {
    showList();
    return true;
  });

  const shutDownDevice = async () => {
    if (!simulatorPreview || shuttingDown) return;
    setShuttingDown(true);
    const result = await shutdown({
      environmentId,
      input: {
        hostId: simulatorPreview.session.hostId,
        deviceId: simulatorPreview.session.deviceId,
        platform: simulatorPreview.session.platform,
      },
    }).finally(() => setShuttingDown(false));
    if (result._tag === "Failure") {
      Dialog.alert(m(msg("Could not shut down device")), atomCommandFailureMessage(result, m));
    }
  };

  const listItem: AppBarMenuItem = {
    id: "all-devices",
    title: gt`All devices`,
    icon: "square.grid.2x2",
    onPress: showList,
  };
  const fleetControls: AppBarMenuItem[] = fleetPreview
    ? [
        {
          id: "reload",
          title: gt`Reload stream`,
          icon: "arrow.clockwise" as const,
          onPress: () => setStreamAttempt((attempt) => attempt + 1),
        },
        {
          id: "lease-info",
          title: gt`About this lease`,
          icon: "info.circle",
          onPress: () =>
            Dialog.alert(
              fleetPreview.name,
              [
                fleetLeaseDetail(fleetPreview.lease, now, m),
                fleetControlLabel(fleetPreview.lease, false, m),
                fleetPreview.lease.error,
                m(
                  msg(
                    "Watching does not affect the agent. Agents drive this lease with the flarial-fleet CLI.",
                  ),
                ),
              ]
                .filter(Boolean)
                .join("\n\n"),
            ),
        },
      ]
    : [];
  const hostControls: AppBarMenuItem[] =
    state.data?.hosts
      .filter(
        (host) =>
          state.data?.supportsHostRetry && state.data.hostStatuses[host.id]?.status === "failed",
      )
      .map((host) => ({
        id: `retry-${host.id}`,
        title: gt`Retry ${{ host: host.label }}`,
        icon: "arrow.clockwise" as const,
        onPress: () => {
          void retryHost({ environmentId, input: { retryHostId: host.id } });
        },
      })) ?? [];
  const hasMenu = !showingList || hostControls.length > 0;
  const simulatorControls: AppBarMenuItem[] = [
    ...hostControls,
    ...(state.data?.supportsToolInspection
      ? [
          {
            id: "check-device-tools",
            title: gt`Check device tool versions`,
            icon: "arrow.clockwise" as const,
            onPress: () => {
              void retryHost({ environmentId, input: { inspectOnly: true } });
            },
          },
        ]
      : []),
    {
      id: "device-tools",
      title: gt`Device tool versions`,
      icon: "info.circle",
      onPress: () =>
        Dialog.alert(
          m(msg("Device tool versions")),
          m(deviceToolUpdateOwnership) +
            "\n\n" +
            deviceToolUpdatePolicy(
              state.data?.hosts.find((host) => host.id === simulatorPreview?.session.hostId)?.tools,
              m,
            ) +
            "\n\n" +
            deviceToolVersionLabels(
              state.data?.hosts.find((host) => host.id === simulatorPreview?.session.hostId)?.tools,
              m,
            ).join("\n") +
            "\n" +
            (state.data?.hosts.find((host) => host.id === simulatorPreview?.session.hostId)
              ?.toolInspectionError ??
              state.data?.hostStatuses[simulatorPreview?.session.hostId ?? ""]?.detail ??
              ""),
        ),
    },
    {
      id: "reload",
      title: gt`Reload stream`,
      icon: "arrow.clockwise" as const,
      disabled: !simulatorPreview || shuttingDown,
      onPress: () => {
        setInputConnected(false);
        setStreamAttempt((attempt) => attempt + 1);
      },
    },
    ...(simulatorPreview?.session.platform === "android"
      ? [
          {
            id: "back",
            title: gt({ context: "Android back button" })`Back`,
            icon: "arrow.left",
            disabled: !inputConnected,
            onPress: () => streamRef.current?.back(),
          },
        ]
      : []),
    {
      id: "app-switcher",
      title: gt`App switcher`,
      icon: "square.on.square",
      disabled: !inputConnected,
      onPress: () => streamRef.current?.appSwitcher(),
    },
    ...(simulatorPreview?.session.platform === "ios"
      ? [
          {
            id: "rotate",
            title: gt`Rotate device`,
            icon: "arrow.clockwise" as const,
            disabled: !inputConnected,
            onPress: () => streamRef.current?.rotate(),
          },
        ]
      : []),
    {
      id: "shutdown",
      title: shuttingDown ? gt`Shutting down…` : gt`Shut down device`,
      icon: "power",
      disabled: !simulatorPreview || shuttingDown,
      onPress: () => void shutDownDevice(),
    },
  ];
  const controls = showingList
    ? hostControls
    : [listItem, ...(fleetPreview ? fleetControls : simulatorControls)];
  const pressHome = () => streamRef.current?.home();
  const menuItems: AppBarMenuItem[] = [
    ...(previews.length > 1 && !showingList
      ? [
          {
            id: "devices",
            title: gt({ context: "device list heading" })`Devices`,
            inline: true,
            items: previews.map((device) => ({
              id: device.key,
              title: device.name,
              subtitle: device.description,
              selected: device.key === preview?.key,
              onPress: () => selectDevice(device.key),
            })),
          },
        ]
      : []),
    ...controls,
  ];
  return (
    <View className="flex-1" style={{ backgroundColor: themeVariables["--color-sheet-solid"] }}>
      {embedded ? (
        <>
          <AppBar
            title={preview?.name ?? gt({ context: "screen title" })`Devices`}
            actions={[
              ...(simulatorPreview
                ? [
                    {
                      accessibilityLabel: gt({ context: "device home button" })`Home`,
                      icon: "house" as const,
                      disabled: !inputConnected,
                      onPress: pressHome,
                    },
                  ]
                : []),
              {
                accessibilityLabel: gt`Maximize device`,
                icon: "arrow.up.left.and.arrow.down.right",
                onPress: () => onMaximize(showingList ? DEVICE_LIST_KEY : (preview?.key ?? null)),
              },
            ]}
            menus={
              hasMenu ? [{ title: gt`Device options`, icon: "ellipsis", items: menuItems }] : []
            }
          />
          <View style={{ height: barOverlap }} />
        </>
      ) : null}
      {showingList ? (
        <DeviceListView
          environmentId={environmentId}
          threadId={threadId}
          state={state.data}
          stateError={state.error}
          fleetSources={fleet.data}
          fleetError={fleet.error}
          previews={previews}
          topInset={topInset}
          bottomInset={embedded ? 0 : insets.bottom}
          onSelect={selectDevice}
        />
      ) : fleetPreview && focused && foreground ? (
        fleetPreview.lease.state === "active" ? (
          <FlarialFleetViewer
            key={`${fleetPreview.key}:${streamAttempt}`}
            environmentId={environmentId}
            lease={fleetPreview.lease}
            name={fleetPreview.name}
            topInset={topInset}
          />
        ) : (
          <View className="flex-1 items-center justify-center gap-4 px-6">
            {fleetPreview.lease.error === null && fleetPreview.lease.state !== "releasing" ? (
              <AppActivityIndicator color={themeVariables["--color-icon"]} />
            ) : null}
            <AppText selectable className="text-center text-sm text-foreground-muted">
              {fleetPreview.lease.error ??
                (fleetPreview.lease.state === "releasing"
                  ? gt`This lease is ending.`
                  : fleetPreview.lease.state === "starting"
                    ? gt`Starting the machine. The live screen opens when it is ready.`
                    : gt`Waiting for a free machine. The live screen opens when the lease starts.`)}
            </AppText>
          </View>
        )
      ) : simulatorPreview && focused && foreground ? (
        <OpenDevicePreview
          key={`${simulatorPreview.key}:${streamAttempt}`}
          environmentId={environmentId}
          preview={simulatorPreview}
          streamRef={streamRef}
          onInputConnected={onInputConnected}
        />
      ) : (
        <View className="flex-1 items-center justify-center gap-4 px-6">
          {state.error ? (
            <>
              <AppText selectable className="text-center text-sm text-foreground-muted">
                {state.error}
              </AppText>
              <View className="items-center">
                <Button label={gt`Retry`} tone="secondary" onPress={state.refresh} />
              </View>
            </>
          ) : focused && foreground ? (
            <AppActivityIndicator color={themeVariables["--color-icon"]} />
          ) : null}
        </View>
      )}
      {embedded ? null : controlsVisible ? (
        <Animated.View
          entering={OVERLAY_ENTERING}
          exiting={OVERLAY_EXITING}
          pointerEvents="box-none"
          className="absolute inset-0"
        >
          {inputConnected ? (
            <Pressable
              accessibilityLabel={gt`Hide device controls`}
              className="absolute inset-0 bg-black/30"
              onPress={() => setControlsVisible(false)}
            />
          ) : null}
          <View className="px-3" style={{ paddingTop: Math.max(insets.top, 12) }}>
            <GlassSurface className="flex-row items-center gap-1 p-1">
              {listVisited && !showingList ? (
                <ControlPill
                  accessibilityLabel={gt`All devices`}
                  icon="chevron.left"
                  onPress={showList}
                />
              ) : (
                <SheetCloseButton accessibilityLabel={gt`Close device preview`} onClose={onClose} />
              )}
              <AppText numberOfLines={1} className="flex-1 text-center font-t3-medium text-base">
                {preview?.name ?? gt({ context: "screen title" })`Devices`}
              </AppText>
              {simulatorPreview ? (
                <ControlPill
                  accessibilityLabel={gt({ context: "device home button" })`Home`}
                  icon="house"
                  disabled={!inputConnected}
                  onPress={pressHome}
                />
              ) : null}
              {hasMenu ? <DeviceOptionsMenu items={menuItems} /> : <View className="size-11" />}
            </GlassSurface>
          </View>
        </Animated.View>
      ) : (
        <View
          pointerEvents="box-none"
          className="absolute self-center"
          style={{
            top: Math.max(insets.top, 12),
            transform: [{ translateX: (handleBounds.left - handleBounds.right) / 2 }],
          }}
        >
          <GlassSurface className="flex-row items-center gap-1 p-1">
            <SheetCloseButton accessibilityLabel={gt`Close device preview`} onClose={onClose} />
            <ControlPill
              accessibilityLabel={gt`Show device controls`}
              icon="chevron.down"
              onPress={() => setControlsVisible(true)}
            />
          </GlassSurface>
        </View>
      )}
    </View>
  );
}

function DeviceOptionsMenu({ items }: { readonly items: ReadonlyArray<AppBarMenuItem> }) {
  const gt = useGT();
  return (
    <Menu
      actions={menuActionsFromAppBarItems(items)}
      isAnchoredToRight
      title={gt`Device options`}
      onPressAction={({ nativeEvent }) => {
        const action = findAppBarMenuItem(items, nativeEvent.event);
        if (action && !action.disabled) action.onPress();
      }}
    >
      <ControlPill icon="ellipsis" accessibilityLabel={gt`Device options`} />
    </Menu>
  );
}

function OpenDevicePreview({
  environmentId,
  preview,
  streamRef,
  onInputConnected,
}: {
  readonly environmentId: EnvironmentId;
  readonly preview: Extract<ThreadDevicePreview, { kind: "simulator" }>;
  readonly streamRef: RefObject<DeviceStreamRef | null>;
  readonly onInputConnected: (connected: boolean) => Promise<void>;
}) {
  const { session } = preview;
  const { themeVariables } = useAppearancePreferences();
  const gt = useGT();
  const [viewer] = useState(uuidv4);
  const { access, error, refresh } = useDeviceHubAccess(environmentId, session.hostId, viewer);
  const onUnauthorized = async () => refresh();
  return access ? (
    <DeviceStreamWebView
      ref={streamRef}
      environmentId={environmentId}
      access={access}
      platform={session.platform}
      deviceId={session.deviceId}
      serveSimOnly={preview.serveSimOnly}
      colors={{
        background: themeVariables["--color-sheet-solid"],
        foreground: themeVariables["--color-foreground"],
        muted: themeVariables["--color-foreground-muted"],
        buttonBackground: themeVariables["--color-secondary"],
        buttonForeground: themeVariables["--color-secondary-foreground"],
        buttonBorder: themeVariables["--color-secondary-border"],
      }}
      onUnauthorized={onUnauthorized}
      onInputConnected={onInputConnected}
    />
  ) : (
    <View className="flex-1 items-center justify-center gap-4 px-6">
      {error ? (
        <>
          <AppText selectable className="text-center text-sm text-foreground-muted">
            {error}
          </AppText>
          <View className="items-center">
            <Button label={gt`Retry`} tone="secondary" onPress={refresh} />
          </View>
        </>
      ) : (
        <>
          <AppActivityIndicator color={themeVariables["--color-icon"]} />
          <AppText className="text-sm text-foreground-muted">
            <T>Connecting to device...</T>
          </AppText>
        </>
      )}
    </View>
  );
}
