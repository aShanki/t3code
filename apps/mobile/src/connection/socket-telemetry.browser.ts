import { createSocketCounterBatcher, type SocketCounterBatch } from "./socket-telemetry-counters";

export function createWebViewSocketTelemetry(
  key: string | undefined,
  post: (message: { type: "socketTelemetry"; sockets: SocketCounterBatch }) => void,
) {
  if (!key) return undefined;
  const batcher = createSocketCounterBatcher(
    document.hidden ? "background" : "foreground",
    (sockets) => {
      try {
        post({ type: "socketTelemetry", sockets });
      } catch {}
    },
    () => performance.now(),
    // A WebView can be destroyed before its last batch reaches React Native.
    5_000,
  );
  const syncPhase = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    if (event.detail === "foreground" || event.detail === "background") {
      batcher.setPhase(event.detail);
    }
  };
  window.addEventListener("t3-socket-telemetry-phase", syncPhase);
  return {
    record: batcher.recorder(key),
    stop: () => {
      window.removeEventListener("t3-socket-telemetry-phase", syncPhase);
      batcher.flush();
    },
  };
}
