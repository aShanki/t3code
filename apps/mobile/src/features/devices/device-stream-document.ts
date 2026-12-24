import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";
import { isMarked } from "@t3tools/client-runtime/errors";
import type { FlarialFleetStreamState } from "@t3tools/client-runtime/device/flarial-fleet-stream";
import type { DevicePlatform } from "@t3tools/contracts/device";
import type { PlatformOSType } from "react-native";

export interface DeviceStreamConfiguration {
  readonly socketTelemetryKey?: string;
  readonly access: DeviceHubAccess;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  /** See `DeviceStreamTarget.serveSimOnly`. */
  readonly serveSimOnly?: boolean;
  readonly colors: {
    readonly background: string;
    readonly foreground: string;
    readonly muted: string;
    readonly buttonBackground: string;
    readonly buttonForeground: string;
    readonly buttonBorder: string;
  };
  /** Translated in React Native: the WebView cannot load the catalogs. */
  readonly labels: {
    readonly screen: string;
    readonly reconnectingControls: string;
  };
}

export interface FleetStreamConfiguration {
  /** From `flarialFleetDeviceUrl(access, target, "stream")`. */
  readonly url: string;
  readonly credentials: boolean;
  readonly background: string;
}

export function deviceStreamBaseUrl(
  viewerPlatform: PlatformOSType,
  devicePlatform: DevicePlatform,
  httpBase: string,
) {
  if (viewerPlatform !== "android") return "file:///";
  // Android targets stream through WebCodecs, which needs a secure context. iOS targets
  // stream an MJPEG image from the environment, which a synthetic https document blocks as
  // mixed content on plain-http environments even with mixedContentMode="always".
  if (devicePlatform === "android") return "https://localhost/";
  return `${new URL(httpBase).origin}/`;
}

export function deviceStreamDocument(
  configuration: string,
  script: string,
  stoppedDetail = "Device viewer stopped unexpectedly.",
  entry: "start" | "startFleet" = "start",
) {
  const safeConfiguration = configuration.replace(/</g, "\\u003c");
  const safeScript = script.replace(/<\/script/gi, "<\\/script");
  const safeStoppedDetail = JSON.stringify(stoppedDetail).replace(/</g, "\\u003c");
  const failure = `window.ReactNativeWebView.postMessage(JSON.stringify({type:"status",status:"error",detail:${safeStoppedDetail}}));`;
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"></head><body><script>window.addEventListener("error",function(){${failure}});window.addEventListener("unhandledrejection",function(){${failure}});\n${safeScript}\ntry{T3DeviceStream.${entry}(${safeConfiguration});}catch{${failure}}</script></body></html>`;
}

export function deviceStreamMessage(data: string) {
  try {
    const message: unknown = JSON.parse(data);
    if (typeof message !== "object" || message === null || !("type" in message)) return null;
    if (message.type === "socketTelemetry" && "sockets" in message) {
      return { type: message.type, sockets: message.sockets } as const;
    }
    if (message.type === "unauthorized" || message.type === "retry") {
      return { type: message.type } as const;
    }
    if (
      message.type === "input" &&
      "connected" in message &&
      typeof message.connected === "boolean"
    ) {
      return { type: message.type, connected: message.connected } as const;
    }
    if (message.type === "fleet" && "state" in message) {
      const state = fleetStreamState(message.state);
      if (state) return { type: message.type, state } as const;
    }
    if (
      message.type === "status" &&
      "status" in message &&
      (message.status === "connecting" ||
        message.status === "streaming" ||
        message.status === "error") &&
      (!("detail" in message) || isMarked(message.detail))
    ) {
      return {
        type: message.type,
        status: message.status,
        detail: "detail" in message && isMarked(message.detail) ? message.detail : undefined,
      } as const;
    }
  } catch {}
  return null;
}

function fleetStreamState(value: unknown): FlarialFleetStreamState | null {
  if (typeof value !== "object" || value === null || !("status" in value)) return null;
  if (value.status === "connecting") return { status: "connecting" };
  if (
    (value.status === "streaming" || value.status === "stalled") &&
    "width" in value &&
    "height" in value &&
    typeof value.width === "number" &&
    typeof value.height === "number" &&
    value.width > 0 &&
    value.height > 0
  ) {
    return { status: value.status, width: value.width, height: value.height };
  }
  if (value.status === "error") {
    const httpStatus =
      "httpStatus" in value && typeof value.httpStatus === "number" ? value.httpStatus : null;
    const reason = "reason" in value && typeof value.reason === "string" ? value.reason : null;
    return { status: "error", httpStatus, reason };
  }
  return null;
}
