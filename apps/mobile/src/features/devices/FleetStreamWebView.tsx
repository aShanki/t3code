import deviceStreamScript from "@t3tools/mobile-device-stream";
import type { FlarialFleetStreamState } from "@t3tools/client-runtime/device/flarial-fleet-stream";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { useGT } from "gt-react-native";
import { WebView } from "react-native-webview";

import {
  deviceStreamDocument,
  deviceStreamMessage,
  type FleetStreamConfiguration,
} from "./device-stream-document";

const BOOTSTRAP_TIMEOUT_MS = 15_000;

/**
 * Draws a lease's MJPEG stream and reports its state. It never takes input: React Native lays
 * the WebView over exactly the video frame and sends input itself.
 */
export function FleetStreamWebView(props: {
  readonly url: string;
  readonly credentials: boolean;
  readonly background: string;
  readonly onState: (state: FlarialFleetStreamState) => void;
}) {
  const gt = useGT();
  const webView = useRef<WebView<object>>(null);
  const settled = useRef(false);
  const bootstrapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearBootstrapTimer = () => {
    if (bootstrapTimer.current !== null) clearTimeout(bootstrapTimer.current);
    bootstrapTimer.current = null;
  };
  const fail = (reason: string | null) => {
    if (settled.current) return;
    settled.current = true;
    clearBootstrapTimer();
    webView.current?.injectJavaScript("window.T3DeviceStream?.stop(); true;");
    props.onState({ status: "error", httpStatus: null, reason });
  };
  const timedOut = useEffectEvent(() => fail(gt`The live video did not start.`));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times out a WebView that never reports, and stops its stream on unmount
  useLayoutEffect(() => {
    settled.current = false;
    const view = webView.current;
    bootstrapTimer.current = setTimeout(timedOut, BOOTSTRAP_TIMEOUT_MS);
    return () => {
      if (bootstrapTimer.current !== null) clearTimeout(bootstrapTimer.current);
      bootstrapTimer.current = null;
      settled.current = true;
      view?.injectJavaScript("window.T3DeviceStream?.stop(); true;");
    };
  }, []);
  // Same origin as the environment, so the stream fetch needs no CORS and no mixed content.
  const baseUrl = `${new URL(props.url).origin}/`;
  const source = {
    html: deviceStreamDocument(
      JSON.stringify({
        url: props.url,
        credentials: props.credentials,
        background: props.background,
      } satisfies FleetStreamConfiguration),
      deviceStreamScript,
      gt`The live video stopped unexpectedly.`,
      "startFleet",
    ),
    baseUrl,
  };
  return (
    <WebView<object>
      ref={webView}
      source={source}
      originWhitelist={["*"]}
      scrollEnabled={false}
      bounces={false}
      mixedContentMode="always"
      contentInsetAdjustmentBehavior="never"
      setSupportMultipleWindows={false}
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      style={{ flex: 1, backgroundColor: props.background }}
      onError={() => fail(null)}
      onHttpError={() => fail(null)}
      onContentProcessDidTerminate={() => fail(null)}
      onRenderProcessGone={() => fail(null)}
      onShouldStartLoadWithRequest={(request) =>
        request.url === "about:blank" || request.url === baseUrl
      }
      onMessage={(event) => {
        if (settled.current) return;
        const message = deviceStreamMessage(event.nativeEvent.data);
        if (message?.type === "fleet") {
          clearBootstrapTimer();
          if (message.state.status === "error") settled.current = true;
          props.onState(message.state);
        } else if (message?.type === "status" && message.status === "error") {
          fail(typeof message.detail === "string" ? message.detail : null);
        }
      }}
    />
  );
}
