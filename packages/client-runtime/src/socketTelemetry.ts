import type { WebSocketLike } from "effect/socket/Socket";

export type SocketKind = "rpc" | "device" | "preview" | "voice";

export type RecordSocketEvent = (
  event: "sent" | "received" | "open" | "close",
  bytes?: number,
  ack?: boolean,
) => void;

// Effect's whole-message JSON codec serializes the Ack tag first.
export const isRpcAckFrame = (data: string) => data.startsWith('{"_tag":"Ack",');

function payloadSize(data: unknown): number {
  if (typeof data === "string") return data.length;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return data.byteLength;
  return typeof Blob !== "undefined" && data instanceof Blob ? data.size : 0;
}

export function observeWebSocket(
  socket: WebSocketLike,
  record: RecordSocketEvent | undefined,
  isAck?: (data: string) => boolean,
): void {
  if (!record) return;

  const send = socket.send;
  socket.send = (data) => {
    const open = socket.readyState === 1;
    send.call(socket, data);
    if (open) record("sent", payloadSize(data), typeof data === "string" && isAck?.(data));
  };

  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    record("close");
  };
  const close = socket.close;
  socket.close = (code, reason) => {
    close.call(socket, code, reason);
    end();
  };
  if (socket.readyState === 1) record("open");
  else socket.addEventListener("open", () => record("open"), { once: true });
  socket.addEventListener("close", end, { once: true });
  socket.addEventListener("error", end, { once: true });
  socket.addEventListener("message", ({ data }) => record("received", payloadSize(data)));
}
