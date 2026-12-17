import { expect, it } from "@effect/vitest";

import {
  createSocketCounterBatcher,
  socketTelemetryKey,
  type SocketCounterBatch,
} from "./socket-telemetry-counters";

const rpc = socketTelemetryKey("rpc", "environment-one");
const otherRpc = socketTelemetryKey("rpc", "environment-two");
const preview = socketTelemetryKey("preview", "environment-one");

it("aggregates frames, ACKs, and socket generations per environment and kind", () => {
  let now = 0;
  const batches: SocketCounterBatch[] = [];
  const batcher = createSocketCounterBatcher(
    "background",
    (batch) => batches.push(batch),
    () => now,
  );
  const first = batcher.recorder(rpc);
  const second = batcher.recorder(otherRpc);
  const previewSocket = batcher.recorder(preview);

  first("open");
  first("sent", 12);
  first("sent", 21, true);
  first("received", 100);
  first("close");
  first("open");
  second("sent", 9);
  previewSocket("received", 500);
  now = 59_999;
  first("received", 80);
  expect(batches).toEqual([]);

  now = 60_000;
  first("sent", 4, true);
  expect(batches).toEqual([
    {
      background: {
        [rpc]: {
          framesSent: 3,
          bytesSent: 37,
          framesReceived: 2,
          bytesReceived: 180,
          acksSent: 2,
          opens: 2,
          closes: 1,
        },
        [otherRpc]: {
          framesSent: 1,
          bytesSent: 9,
          framesReceived: 0,
          bytesReceived: 0,
          acksSent: 0,
          opens: 0,
          closes: 0,
        },
        [preview]: {
          framesSent: 0,
          bytesSent: 0,
          framesReceived: 1,
          bytesReceived: 500,
          acksSent: 0,
          opens: 0,
          closes: 0,
        },
      },
    },
  ]);
});

it("flushes on a phase change and keeps delayed WebView counters in their original phase", () => {
  const batches: SocketCounterBatch[] = [];
  const batcher = createSocketCounterBatcher(
    "foreground",
    (batch) => batches.push(batch),
    () => 0,
  );
  const record = batcher.recorder(rpc);
  record("sent", 25);
  batcher.setPhase("background");
  record("sent", 80);
  batcher.merge("foreground", preview, {
    framesSent: 2,
    bytesSent: 13,
    framesReceived: 1,
    bytesReceived: 200,
    acksSent: 2,
    opens: 1,
    closes: 0,
  });
  batcher.setPhase("background");
  batcher.setPhase("foreground");
  batcher.flush();

  expect(batches).toMatchObject([
    { foreground: { [rpc]: { bytesSent: 25 } } },
    {
      foreground: { [preview]: { bytesSent: 13, acksSent: 2 } },
      background: { [rpc]: { bytesSent: 80 } },
    },
  ]);
  expect(batches[0]?.background).toBeUndefined();
});
