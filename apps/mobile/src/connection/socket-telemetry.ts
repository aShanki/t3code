import type { SocketKind } from "@t3tools/client-runtime/socket-telemetry";
import { requireOptionalNativeModule } from "expo";
import * as Application from "expo-application";
import { AppState, Platform, type AppStateStatus } from "react-native";

import {
  createSocketCounterBatcher,
  readSocketCounters,
  socketPhases,
  socketTelemetryKey,
  type SocketCounterBatch,
  type SocketPhase,
} from "./socket-telemetry-counters";

interface NativeTelemetry {
  recordSocketCounters(json: string): Promise<void>;
}

const native =
  Platform.OS === "android" && Application.applicationId === "tech.ashank.t3code.chat"
    ? requireOptionalNativeModule<NativeTelemetry>("T3DeviceKeys")
    : null;

async function persistSocketCounters(native: NativeTelemetry, batch: SocketCounterBatch) {
  try {
    await native.recordSocketCounters(JSON.stringify(batch));
  } catch {}
}

// Socket phases follow React Native AppState. The UID totals use ProcessLifecycleOwner.
const appPhase = (state: AppStateStatus): SocketPhase =>
  state === "active" || state === "inactive" ? "foreground" : "background";

const batcher =
  typeof native?.recordSocketCounters === "function"
    ? createSocketCounterBatcher(
        appPhase(AppState.currentState),
        (batch) => {
          void persistSocketCounters(native, batch);
        },
        () => performance.now(),
      )
    : undefined;

if (batcher) {
  const socketCounters = batcher;
  AppState.addEventListener("change", (state) => socketCounters.setPhase(appPhase(state)));
}

export const recordRpcSocket = batcher
  ? (environmentId: string) => batcher.recorder(socketTelemetryKey("rpc", environmentId))
  : undefined;

export const webViewSocketKey = (kind: SocketKind, environmentId: string) =>
  batcher && socketTelemetryKey(kind, environmentId);

export function mergeWebViewSocketCounters(key: string | undefined, value: unknown) {
  if (!batcher || !key || !value || typeof value !== "object") return;
  const batch = value as SocketCounterBatch;
  for (const phase of socketPhases) {
    const delta = readSocketCounters(batch[phase]?.[key]);
    if (delta) batcher.merge(phase, key, delta);
  }
}

interface ScriptView {
  injectJavaScript(script: string): void;
}

export function syncWebViewSocketPhase(view: ScriptView | null, state = AppState.currentState) {
  view?.injectJavaScript(
    `window.dispatchEvent(new CustomEvent("t3-socket-telemetry-phase", { detail: "${appPhase(state)}" })); true;`,
  );
}

export const trackWebViewSocketPhase = (view: ScriptView | null) =>
  AppState.addEventListener("change", (state) => syncWebViewSocketPhase(view, state));
