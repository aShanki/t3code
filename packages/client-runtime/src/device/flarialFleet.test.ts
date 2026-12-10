import { expect, it, vi } from "vite-plus/test";

import { createFlarialFleetInputSender, createMjpegFrameParser } from "./flarialFleet.ts";

it("keeps one batch in flight and coalesces motion without moving it past a key transition", async () => {
  const firstResponse = Promise.withResolvers<Response>();
  const firstRequest = Promise.withResolvers<void>();
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(() => {
      firstRequest.resolve();
      return firstResponse.promise;
    })
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const onError = vi.fn();
    const sender = createFlarialFleetInputSender({
      target: { deviceId: "lease-1", viewerId: "view-1" },
      getAccess: () => ({
        httpBase: "https://environment.example/api/device-hub",
        wsBase: "wss://environment.example/api/device-hub",
        credentials: false,
        query: { hostId: "fleet", wsTicket: "media-ticket" },
      }),
      onError,
    });
    sender.send({ t: "key", code: "KeyW", down: true });
    await firstRequest.promise;
    sender.send({ t: "rel", dx: 2, dy: 4 });
    sender.send({ t: "rel", dx: -9, dy: 2 });
    sender.send({ t: "key", code: "KeyW", down: false });
    sender.send({ t: "move", x: 0.1, y: 0.2 });
    sender.send({ t: "move", x: 0.2, y: 0.3 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    firstResponse.resolve(Response.json({ ok: true }));
    await sender.drain();
    expect(onError).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://environment.example/api/device-hub/flarial-fleet/input?device=lease-1&viewer=view-1&hostId=fleet&wsTicket=media-ticket",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      events: [
        { t: "rel", dx: -7, dy: 6 },
        { t: "key", code: "KeyW", down: false },
        { t: "move", x: 0.2, y: 0.3 },
      ],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("splits MJPEG parts by Content-Length or JPEG markers across chunk boundaries", () => {
  const frames: number[][] = [];
  const parser = createMjpegFrameParser((frame) => frames.push([...frame]));
  const encoder = new TextEncoder();
  const bytes = (...parts: Array<string | number[]>) =>
    Uint8Array.from(
      parts.flatMap((part) => (typeof part === "string" ? [...encoder.encode(part)] : part)),
    );
  // The first body contains an end marker, which only Content-Length can step over.
  const stream = bytes(
    "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 6\r\n\r\n",
    [0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02],
    "\r\n--frame\r\nContent-Type: image/jpeg\r\n\r\n",
    [0xff, 0xd8, 0x03, 0xff, 0xd9],
    "\r\n",
  );
  for (let index = 0; index < stream.length; index += 7) {
    parser.push(stream.subarray(index, index + 7));
  }
  expect(frames).toEqual([
    [0xff, 0xd8, 0xff, 0xd9, 0x01, 0x02],
    [0xff, 0xd8, 0x03, 0xff, 0xd9],
  ]);
});
