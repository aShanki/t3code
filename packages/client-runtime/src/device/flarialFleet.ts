// @effect-diagnostics globalFetch:off globalTimers:off - The device viewer runs without an Effect runtime.
import {
  FLARIAL_FLEET_INPUT_BATCH_SIZE,
  FlarialFleetError,
  type FlarialFleetDevice,
  type FlarialFleetInputEvent,
} from "@t3tools/contracts/device";

import { withDeviceHubQuery, type DeviceHubAccess } from "./hubAccess.ts";

interface FleetViewTarget {
  readonly deviceId: string;
  readonly viewerId: string;
}

/** @public */
export const flarialFleetDeviceUrl = (
  access: DeviceHubAccess,
  target: FleetViewTarget,
  route: "stream" | "input" | "screenshot",
  streamOptions?: { readonly fps?: number; readonly width?: number },
) => {
  const query = new URLSearchParams({ device: target.deviceId, viewer: target.viewerId });
  if (streamOptions?.fps !== undefined) query.set("fps", String(streamOptions.fps));
  if (streamOptions?.width !== undefined) query.set("width", String(streamOptions.width));
  return withDeviceHubQuery(`${access.httpBase}/flarial-fleet/${route}?${query}`, access);
};

const MAX_PENDING_EVENTS = FLARIAL_FLEET_INPUT_BATCH_SIZE * 4;
const MAX_DELTA = 32767;

const mergeMotion = (
  previous: FlarialFleetInputEvent | undefined,
  next: FlarialFleetInputEvent,
) => {
  if (previous?.t === "move" && next.t === "move") return next;
  if (previous?.t === "rel" && next.t === "rel") {
    const dx = previous.dx + next.dx;
    const dy = previous.dy + next.dy;
    if (Math.abs(dx) <= MAX_DELTA && Math.abs(dy) <= MAX_DELTA)
      return { t: "rel", dx, dy } as const;
  }
  if (
    previous?.t === "touch" &&
    previous.action === "move" &&
    next.t === "touch" &&
    next.action === "move"
  )
    return next;
  return undefined;
};

export interface FlarialFleetInputActivity {
  readonly pending: boolean;
  readonly roundTripMs: number | null;
}

/** A batch waits for the previous acknowledgement. Only adjacent motion can be replaced.
 * @public
 */
export function createFlarialFleetInputSender(options: {
  readonly target: FleetViewTarget;
  readonly getAccess: () => DeviceHubAccess;
  readonly renewAccess?: () => Promise<DeviceHubAccess | null>;
  readonly onError: (error: unknown) => void;
  /** Reports whether a batch is in flight and how long the last acknowledgement took. */
  readonly onActivity?: (activity: FlarialFleetInputActivity) => void;
}) {
  let pending: FlarialFleetInputEvent[] = [];
  let flushing: Promise<void> | null = null;
  let stopped = false;
  let roundTripMs: number | null = null;

  const send = (access: DeviceHubAccess, events: ReadonlyArray<FlarialFleetInputEvent>) =>
    fetch(flarialFleetDeviceUrl(access, options.target, "input"), {
      method: "POST",
      credentials: access.credentials ? "include" : "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events }),
    });

  const flush = async () => {
    // Let the current DOM event finish before choosing the next batch.
    await Promise.resolve();
    while (pending.length > 0) {
      if (stopped) return;
      const events = pending.splice(0, FLARIAL_FLEET_INPUT_BATCH_SIZE);
      const sentAt = performance.now();
      let response = await send(options.getAccess(), events);
      if (response.status === 401 && !stopped && options.renewAccess) {
        const renewed = await options.renewAccess();
        if (renewed && !stopped) response = await send(renewed, events);
      }
      if (!response.ok) {
        const answer: { readonly error?: unknown } | null = await response.json().catch(() => null);
        throw new FlarialFleetError({
          status: response.status,
          reason:
            typeof answer?.error === "string"
              ? answer.error
              : `Input failed (HTTP ${response.status}).`,
        });
      }
      roundTripMs = performance.now() - sentAt;
    }
  };

  const stop = () => {
    stopped = true;
    pending = [];
  };
  const fail = (error: unknown) => {
    stop();
    options.onError(error);
  };

  const schedule = () => {
    if (flushing) return;
    options.onActivity?.({ pending: true, roundTripMs });
    flushing = flush()
      .catch(fail)
      .finally(() => {
        flushing = null;
        if (!stopped && pending.length > 0) schedule();
        else options.onActivity?.({ pending: false, roundTripMs });
      });
  };

  return {
    send(event: FlarialFleetInputEvent) {
      if (stopped) return;
      const merged = mergeMotion(pending.at(-1), event);
      if (merged) {
        pending[pending.length - 1] = merged;
      } else if (pending.length < MAX_PENDING_EVENTS) {
        pending.push(event);
      } else {
        fail(
          new FlarialFleetError({
            status: 409,
            reason: "Too much device input is waiting to be sent.",
          }),
        );
        return;
      }
      schedule();
    },
    /** Await after releasing held keys and before giving control back. */
    drain: () => flushing ?? Promise.resolve(),
    stop,
  };
}

const fraction = (value: number) => Math.max(0, Math.min(1, value));
const delta = (value: number) => Math.max(-MAX_DELTA, Math.min(MAX_DELTA, Math.round(value)));
const mouseButtons = [1, 2, 3] as const;

/** Bind after taking control. The element must cover the image, excluding any letterbox.
 * @public
 */
export function bindFlarialFleetInput(
  element: HTMLElement,
  platform: FlarialFleetDevice["platform"],
  send: (event: FlarialFleetInputEvent) => void,
) {
  const document = element.ownerDocument;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const keys = new Set<string>();
  const buttons = new Set<1 | 2 | 3>();
  let touch: { pointerId: number; x: number; y: number } | null = null;
  const point = (event: MouseEvent) => {
    const rect = element.getBoundingClientRect();
    return {
      x: fraction((event.clientX - rect.left) / Math.max(rect.width, 1)),
      y: fraction((event.clientY - rect.top) / Math.max(rect.height, 1)),
    };
  };
  const release = () => {
    for (const code of keys) send({ t: "key", code, down: false });
    keys.clear();
    for (const b of buttons) send({ t: "button", b, down: false });
    buttons.clear();
    if (touch) {
      send({ t: "touch", action: "up", x: touch.x, y: touch.y });
      touch = null;
    }
  };
  if (platform === "pc") {
    element.addEventListener(
      "mousedown",
      (event) => {
        const b = mouseButtons[event.button];
        if (b === undefined) return;
        event.preventDefault();
        element.focus();
        if (document.pointerLockElement !== element) send({ t: "move", ...point(event) });
        buttons.add(b);
        send({ t: "button", b, down: true });
      },
      options,
    );
    document.addEventListener(
      "mouseup",
      (event) => {
        const b = mouseButtons[event.button];
        if (b !== undefined && buttons.delete(b)) send({ t: "button", b, down: false });
      },
      options,
    );
  } else {
    element.addEventListener(
      "pointerdown",
      (event) => {
        if (touch) return;
        element.focus();
        event.preventDefault();
        element.setPointerCapture(event.pointerId);
        const location = point(event);
        touch = { pointerId: event.pointerId, ...location };
        send({ t: "touch", action: "down", ...location });
      },
      options,
    );
    element.addEventListener(
      "pointerup",
      (event) => {
        if (touch?.pointerId !== event.pointerId) return;
        touch = null;
        send({ t: "touch", action: "up", ...point(event) });
      },
      options,
    );
  }
  element.addEventListener(
    "pointermove",
    (event) => {
      if (platform === "android") {
        if (touch?.pointerId !== event.pointerId) return;
        const location = point(event);
        touch = { pointerId: event.pointerId, ...location };
        send({ t: "touch", action: "move", ...location });
      } else if (document.pointerLockElement === element) {
        const dx = delta(event.movementX);
        const dy = delta(event.movementY);
        if (dx !== 0 || dy !== 0) send({ t: "rel", dx, dy });
      } else {
        send({ t: "move", ...point(event) });
      }
    },
    options,
  );
  element.addEventListener("pointercancel", release, options);
  element.addEventListener("lostpointercapture", release, options);
  element.addEventListener(
    "keydown",
    (event) => {
      if (!event.code || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (keys.has(event.code)) return;
      keys.add(event.code);
      send({ t: "key", code: event.code, down: true });
    },
    options,
  );
  element.addEventListener(
    "keyup",
    (event) => {
      if (!keys.delete(event.code)) return;
      event.preventDefault();
      event.stopPropagation();
      send({ t: "key", code: event.code, down: false });
    },
    options,
  );
  element.addEventListener("contextmenu", (event) => event.preventDefault(), options);
  if (platform === "pc") {
    element.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        const dy = delta(
          event.deltaY *
            (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1),
        );
        if (dy !== 0) send({ t: "wheel", dy });
      },
      { ...options, passive: false },
    );
    document.addEventListener(
      "pointerlockchange",
      () => {
        if (document.pointerLockElement !== element) release();
      },
      options,
    );
  }
  element.addEventListener("blur", release, options);
  document.defaultView?.addEventListener("blur", release, options);

  return {
    lockPointer() {
      if (platform !== "pc") return;
      element.focus();
      return element.requestPointerLock();
    },
    dispose() {
      listeners.abort();
      release();
      if (document.pointerLockElement === element) document.exitPointerLock();
    },
  };
}

export {
  createMjpegFrameParser,
  openFlarialFleetStream,
  type FlarialFleetStreamState,
} from "./flarialFleetStream.ts";
