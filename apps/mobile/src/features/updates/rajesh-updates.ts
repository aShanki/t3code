import * as Application from "expo-application";
import { requireOptionalNativeModule } from "expo";
import { getMessages, mSource, msg, type M } from "gt-react-native";
import { AppState, Platform, ToastAndroid } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { parseRajeshRelease } from "./rajesh-release";

interface NativeUpdater {
  installedVersion(): Promise<number>;
  installRelease(sha256: string, versionCode: number): Promise<"submitted" | "permission-required">;
  clearDownload(): Promise<void>;
  openInstallSettings(): Promise<void>;
}

const native = requireOptionalNativeModule<NativeUpdater>("T3DeviceKeys");
export const isRajeshUpdater =
  Platform.OS === "android" && Application.applicationId === "tech.ashank.t3code.chat";
let checking = false;
let promptedForPermission = false;
let recheckAfterSettings = false;

function notice(message: string): void {
  ToastAndroid.show(message, ToastAndroid.LONG);
}

export async function checkRajeshUpdate(manual = false): Promise<void> {
  if (!isRajeshUpdater || checking) return;
  checking = true;
  let m: M = mSource;
  try {
    m = await getMessages().catch(() => mSource);
    if (!native) throw new Error(m(msg("The update service is unavailable in this build.")));
    const currentVersion = await native.installedVersion();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let latest: unknown;
    try {
      const response = await fetch("https://api.github.com/repos/aShanki/t3code/releases/latest", {
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal,
      });
      if (response.status === 404) {
        void native.clearDownload().catch(() => undefined);
        if (manual) notice(m(msg("No release is available yet.")));
        return;
      }
      if (!response.ok) {
        throw new Error(m(msg`Update check failed (${{ status: response.status }}).`));
      }
      latest = await response.json();
    } finally {
      clearTimeout(timeout);
    }
    const release = parseRajeshRelease(latest, currentVersion);
    if (!release) {
      void native.clearDownload().catch(() => undefined);
      if (manual) notice(m(msg("No compatible newer release is available.")));
      return;
    }
    try {
      const result = await native.installRelease(release.sha256, release.versionCode);
      if (result === "permission-required" && (manual || !promptedForPermission)) {
        promptedForPermission = true;
        const confirmation = Dialog.confirm({
          title: m(msg("Allow app installs")),
          message: m(msg("Allow Rajesh chat to install apps in Android settings.")),
          confirmText: m(msg("Open settings")),
          onConfirm: () => {
            recheckAfterSettings = true;
            void native.openInstallSettings().catch((error: unknown) => {
              recheckAfterSettings = false;
              notice(error instanceof Error ? error.message : m(msg("Try again.")));
            });
          },
        });
        void Promise.resolve(confirmation).catch(() => undefined);
      }
    } catch (error) {
      notice(error instanceof Error ? error.message : m(msg("Could not install the update.")));
    }
  } catch (error) {
    if (manual)
      notice(error instanceof Error ? error.message : m(msg("Could not check for updates.")));
  } finally {
    checking = false;
  }
}

export function installRajeshUpdateChecks(): () => void {
  if (!isRajeshUpdater || __DEV__) return () => undefined;
  void checkRajeshUpdate();
  let backgroundedAt: number | undefined;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") backgroundedAt = Date.now();
    if (state === "active") {
      const shouldCheck =
        recheckAfterSettings ||
        (backgroundedAt !== undefined && Date.now() - backgroundedAt >= 15 * 60 * 1000);
      recheckAfterSettings = false;
      backgroundedAt = undefined;
      if (shouldCheck) void checkRajeshUpdate();
    }
  });
  return () => subscription.remove();
}
