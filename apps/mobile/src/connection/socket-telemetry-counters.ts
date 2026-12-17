import type { RecordSocketEvent, SocketKind } from "@t3tools/client-runtime/socket-telemetry";

export const socketPhases = ["foreground", "background"] as const;
export type SocketPhase = (typeof socketPhases)[number];

function emptyCounters() {
  return {
    framesSent: 0,
    bytesSent: 0,
    framesReceived: 0,
    bytesReceived: 0,
    acksSent: 0,
    opens: 0,
    closes: 0,
  };
}

export type SocketCounters = ReturnType<typeof emptyCounters>;
export type SocketCounterBatch = Partial<Record<SocketPhase, Record<string, SocketCounters>>>;

export function socketTelemetryKey(kind: SocketKind, environmentId: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < environmentId.length; index++) {
    hash = Math.imul(hash ^ environmentId.charCodeAt(index), 0x01000193);
  }
  return `${kind}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function createSocketCounterBatcher(
  phase: SocketPhase,
  write: (batch: SocketCounterBatch) => void,
  now: () => number,
  flushIntervalMs = 60_000,
) {
  let pending: SocketCounterBatch = {};
  let lastFlush = now();

  const counters = (phase: SocketPhase, key: string) =>
    ((pending[phase] ??= {})[key] ??= emptyCounters());

  const flush = () => {
    if (!pending.foreground && !pending.background) return;
    const batch = pending;
    pending = {};
    lastFlush = now();
    write(batch);
  };

  // Check the deadline only on traffic, so an idle or suspended app has no telemetry timer.
  const flushIfDue = () => {
    if (now() - lastFlush >= flushIntervalMs) flush();
  };

  return {
    recorder: (key: string): RecordSocketEvent => (event, bytes = 0, ack = false) => {
      const row = counters(phase, key);
      switch (event) {
        case "sent":
          row.framesSent++;
          row.bytesSent += bytes;
          if (ack) row.acksSent++;
          break;
        case "received":
          row.framesReceived++;
          row.bytesReceived += bytes;
          break;
        case "open":
          row.opens++;
          break;
        case "close":
          row.closes++;
          break;
      }
      flushIfDue();
    },
    merge: (phase: SocketPhase, key: string, delta: SocketCounters) => {
      const row = counters(phase, key);
      row.framesSent += delta.framesSent;
      row.bytesSent += delta.bytesSent;
      row.framesReceived += delta.framesReceived;
      row.bytesReceived += delta.bytesReceived;
      row.acksSent += delta.acksSent;
      row.opens += delta.opens;
      row.closes += delta.closes;
      flushIfDue();
    },
    setPhase: (next: SocketPhase) => {
      if (next === phase) return;
      phase = next;
      flush();
    },
    flush,
  };
}

const counterFields = Object.keys(emptyCounters());

export function readSocketCounters(value: unknown): SocketCounters | undefined {
  if (!value || typeof value !== "object") return undefined;
  for (const field of counterFields) {
    const count: unknown = Reflect.get(value, field);
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined;
  }
  return value as SocketCounters;
}
