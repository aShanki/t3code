import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import { deviceStreamDocument, deviceStreamMessage } from "./device-stream-document";

describe("native device stream document", () => {
  it("keeps ticket and device values from terminating the embedded script", () => {
    const deviceId = '</script><script>alert("device")</script>';
    const configuration = JSON.stringify({ deviceId, ticket: "<ticket>" });
    const html = deviceStreamDocument(
      configuration,
      "var T3DeviceStream={start(input){return input}};",
    );
    const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(html.match(/<script>/g)).toHaveLength(1);
    const input: unknown = NodeVM.runInNewContext(script!, { window: { addEventListener() {} } });
    expect(input).toEqual({ deviceId, ticket: "<ticket>" });
  });

  it("passes valid Flarial Fleet stream states and drops malformed ones", () => {
    const fleet = (state: unknown) => deviceStreamMessage(JSON.stringify({ type: "fleet", state }));
    expect(fleet({ status: "streaming", width: 1280, height: 720 })).toEqual({
      type: "fleet",
      state: { status: "streaming", width: 1280, height: 720 },
    });
    expect(fleet({ status: "error", httpStatus: 409, reason: "Held by another viewer." })).toEqual({
      type: "fleet",
      state: { status: "error", httpStatus: 409, reason: "Held by another viewer." },
    });
    expect(fleet({ status: "streaming", width: 0, height: 720 })).toBeNull();
    expect(fleet({ status: "playing" })).toBeNull();
  });
});
