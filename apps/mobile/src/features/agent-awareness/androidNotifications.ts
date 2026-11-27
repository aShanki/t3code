import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

interface AndroidAgentNotifications {
  configure(deviceId: string, userId: string, scheme: string, ongoingEnabled: boolean): void;
  clear(): void;
  setThreadOnScreen?(path: string | null): void;
  receiveLocal?(scheme: string, data: Record<string, string>): void;
  receiveLocalLater?(
    scheme: string,
    data: Record<string, string>,
    delayMs: number,
    key: string,
  ): void;
  cancelLocalLater?(key: string): void;
  cancelLocalPosted?(alertId: string): void;
  setBackgroundConnection?(enabled: boolean, text: string): void;
  setChatPush?(scheme: string | null): void;
  setChatOnScreen?(visible: boolean): void;
  cancelCard?(slot: string): void;
  openLiveUpdateSettings?(): boolean;
  showShowcaseActivity?(scheme: string, data: Record<string, string>): void;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("T3AgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return typeof native?.configure === "function" && typeof native?.clear === "function";
}

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
}

export function configureAndroidAgentNotifications(
  deviceId: string,
  userId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure?.(deviceId, userId, appScheme(), ongoingEnabled);
}

export function showAndroidShowcaseAgentActivity(data: Record<string, string>): boolean {
  if (!native?.showShowcaseActivity) return false;
  native.showShowcaseActivity(appScheme(), data);
  return true;
}

export function clearAndroidAgentNotifications(): void {
  native?.clear?.();
}

/** Renders a relay-shaped payload built on this device, through the same native path. */
export function receiveLocalAndroidAgentAlert(data: Record<string, string>): void {
  native?.receiveLocal?.(appScheme(), data);
}

/** Posts after `delayMs` unless cancelled; native timers keep running in the background. */
export function receiveLocalAndroidAgentAlertLater(
  data: Record<string, string>,
  delayMs: number,
  key: string,
): void {
  native?.receiveLocalLater?.(appScheme(), data, delayMs, key);
}

export function cancelLocalAndroidAgentAlert(key: string): void {
  native?.cancelLocalLater?.(key);
}

export function withdrawLocalAndroidAgentAlert(alertId: string): void {
  native?.cancelLocalPosted?.(alertId);
}

export function setAndroidBackgroundConnection(enabled: boolean, text: string): void {
  native?.setBackgroundConnection?.(enabled, text);
}

/** Whether a build's native side supports chat messages pushed by a personal fork's server. */
export function supportsAndroidChatPush(): boolean {
  return typeof native?.setChatPush === "function";
}

/** Pushed chat messages are shown only while this is on; it survives the app being closed. */
export function setAndroidChatPush(enabled: boolean): void {
  native?.setChatPush?.(enabled ? appScheme() : null);
}

/** While the chat is on screen in the open app, its pushed messages are not also notified. */
export function setAndroidChatOnScreen(visible: boolean): void {
  native?.setChatOnScreen?.(visible);
}

/** Removes the notification card in `slot`, such as a closed attention item's. */
export function cancelAndroidAgentCard(slot: string): void {
  native?.cancelCard?.(slot);
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen?.(path);
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return Platform.OS === "android" && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings?.()) {
    await Linking.openSettings();
  }
}
