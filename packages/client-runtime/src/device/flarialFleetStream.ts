// @effect-diagnostics globalFetch:off globalTimers:off - The device viewer runs without an Effect runtime.
// No contracts or Effect imports: the mobile app bundles this into its device WebView script.

const HEADER_END = [0x0d, 0x0a, 0x0d, 0x0a] as const;
const MAX_PART_HEADER_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

const indexOfBytes = (
  buffer: Uint8Array,
  length: number,
  pattern: ReadonlyArray<number>,
  from: number,
) => {
  outer: for (let index = from; index <= length - pattern.length; index++) {
    for (let offset = 0; offset < pattern.length; offset++) {
      if (buffer[index + offset] !== pattern[offset]) continue outer;
    }
    return index;
  }
  return -1;
};

/**
 * Splits a multipart/x-mixed-replace JPEG stream into frames. Parts with Content-Length are cut
 * by length; others from the JPEG start marker to its end marker.
 * @public
 */
export function createMjpegFrameParser(onFrame: (frame: Uint8Array) => void) {
  let buffer = new Uint8Array(256 * 1024);
  let length = 0;
  const decoder = new TextDecoder();
  const consume = (count: number) => {
    buffer.copyWithin(0, count, length);
    length -= count;
  };
  const parse = () => {
    for (;;) {
      if (length === 0) return;
      const headerEnd = indexOfBytes(buffer, length, HEADER_END, 0);
      if (headerEnd === -1) {
        if (length > MAX_PART_HEADER_BYTES) throw new Error("Invalid MJPEG part header.");
        return;
      }
      const headers = decoder.decode(
        buffer.subarray(0, Math.min(headerEnd, MAX_PART_HEADER_BYTES)),
      );
      const bodyStart = headerEnd + HEADER_END.length;
      const declared = /^content-length:\s*(\d+)\s*$/im.exec(headers)?.[1];
      if (declared !== undefined) {
        const size = Number(declared);
        if (size > MAX_FRAME_BYTES) throw new Error("MJPEG frame is too large.");
        if (length < bodyStart + size) return;
        onFrame(buffer.slice(bodyStart, bodyStart + size));
        consume(bodyStart + size);
        continue;
      }
      const start = indexOfBytes(buffer, length, [0xff, 0xd8], bodyStart);
      const end = start === -1 ? -1 : indexOfBytes(buffer, length, [0xff, 0xd9], start + 2);
      if (end === -1) {
        if (length > MAX_FRAME_BYTES) throw new Error("MJPEG frame is too large.");
        return;
      }
      onFrame(buffer.slice(start, end + 2));
      consume(end + 2);
    }
  };
  return {
    push(chunk: Uint8Array) {
      if (length + chunk.length > buffer.length) {
        const next = new Uint8Array(Math.max(buffer.length * 2, length + chunk.length));
        next.set(buffer.subarray(0, length));
        buffer = next;
      }
      buffer.set(chunk, length);
      length += chunk.length;
      parse();
    },
  };
}

export type FlarialFleetStreamState =
  | { readonly status: "connecting" }
  | { readonly status: "streaming" | "stalled"; readonly width: number; readonly height: number }
  | {
      readonly status: "error";
      readonly httpStatus: number | null;
      readonly reason: string | null;
    };

const STALL_AFTER_MS = 3_000;

/**
 * Reads the lease's MJPEG stream into a canvas, decoding only the newest waiting frame. The
 * open stream also registers this viewer, which taking control requires.
 * @public
 */
export function openFlarialFleetStream(options: {
  /** From `flarialFleetDeviceUrl(access, target, "stream")`. */
  readonly url: string;
  readonly credentials: boolean;
  readonly canvas: HTMLCanvasElement;
  readonly onState: (state: FlarialFleetStreamState) => void;
}) {
  const controller = new AbortController();
  const context = options.canvas.getContext("bitmaprenderer");
  let latest: Uint8Array | null = null;
  let decoding = false;
  let lastFrameAt = 0;
  let size: { width: number; height: number } | null = null;
  let stalled = false;
  let ended = false;
  const report = (state: FlarialFleetStreamState) => {
    if (!controller.signal.aborted) options.onState(state);
  };
  const stallTimer = setInterval(() => {
    if (!size || stalled || performance.now() - lastFrameAt < STALL_AFTER_MS) return;
    stalled = true;
    report({ status: "stalled", ...size });
  }, 1_000);
  const end = (state: Extract<FlarialFleetStreamState, { status: "error" }>) => {
    if (ended) return;
    ended = true;
    clearInterval(stallTimer);
    report(state);
    controller.abort();
  };
  const decode = async () => {
    if (decoding) return;
    decoding = true;
    while (latest && !controller.signal.aborted) {
      const frame = latest;
      latest = null;
      const bitmap = await createImageBitmap(
        new Blob([frame as BlobPart], { type: "image/jpeg" }),
      ).catch(() => null);
      if (!bitmap) continue;
      if (controller.signal.aborted) {
        bitmap.close();
        break;
      }
      const changed = size?.width !== bitmap.width || size.height !== bitmap.height;
      size = { width: bitmap.width, height: bitmap.height };
      context?.transferFromImageBitmap(bitmap);
      lastFrameAt = performance.now();
      if (changed || stalled) {
        stalled = false;
        report({ status: "streaming", ...size });
      }
    }
    decoding = false;
  };
  const parser = createMjpegFrameParser((frame) => {
    latest = frame;
    void decode();
  });
  report({ status: "connecting" });
  void (async () => {
    const response = await fetch(options.url, {
      credentials: options.credentials ? "include" : "omit",
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      const answer: { readonly error?: unknown } | null = await response.json().catch(() => null);
      end({
        status: "error",
        httpStatus: response.status,
        reason: typeof answer?.error === "string" ? answer.error : null,
      });
      return;
    }
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(value);
    }
    end({ status: "error", httpStatus: null, reason: null });
  })().catch(() => {
    if (!controller.signal.aborted) end({ status: "error", httpStatus: null, reason: null });
  });
  return () => {
    ended = true;
    clearInterval(stallTimer);
    controller.abort();
  };
}
