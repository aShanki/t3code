import { RegistryContext } from "@effect/atom-react";
import "~/index.css";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { FlarialFleetDevice } from "@t3tools/contracts/device";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";

const mocks = vi.hoisted(() => ({ log: [] as unknown[] }));
vi.mock(import("~/state/device"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useDeviceHubAccess: () => ({
      httpBase: "http://test",
      wsBase: "ws://test",
      query: { hostId: "fleet" },
      credentials: false,
    }),
    deviceEnvironment: {
      ...actual.deviceEnvironment,
      fleetControl: Object.assign(Object.create(actual.deviceEnvironment.fleetControl), {
        permissionAtom: () => Atom.make(true),
      }),
    },
  };
});
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => (value: { input: { action: string } }) => {
    mocks.log.push(value.input.action);
    return Promise.resolve({ _tag: "Success", value: null });
  }) as never,
}));
import { FlarialFleetViewer } from "./FlarialFleetViewer";

const lease: FlarialFleetDevice = {
  hostId: "fleet",
  id: "lease-1",
  platform: "pc",
  client: "dll-css",
  gameVersion: "1.26.70",
  purpose: "Check the click GUI",
  owner: "agent",
  state: "active",
  expires: null,
  error: null,
  control: null,
  threadId: null,
};

async function setup() {
  mocks.log.length = 0;
  const canvas = new OffscreenCanvas(16, 9);
  canvas.getContext("2d")!.fillRect(0, 0, 16, 9);
  const jpeg = new Uint8Array(
    await (await canvas.convertToBlob({ type: "image/jpeg" })).arrayBuffer(),
  );
  const header = new TextEncoder().encode(
    `--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
  );
  const fetch = stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (url.includes("/flarial-fleet/input")) {
      const { events } = JSON.parse(String(init?.body)) as { events: unknown[] };
      mocks.log.push(...events);
      return Promise.resolve(Response.json({ ok: true }));
    }
    // One frame, then the stream stays open like a live lease.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header);
        controller.enqueue(jpeg);
      },
    });
    return Promise.resolve(
      new Response(body, { headers: { "content-type": "multipart/x-mixed-replace" } }),
    );
  });
  const registry = AtomRegistry.make();
  return {
    view: (
      <RegistryContext.Provider value={registry}>
        <div style={{ width: 640, height: 480, display: "flex" }}>
          <FlarialFleetViewer
            environmentId={EnvironmentId.make("test")}
            lease={lease}
            name="dll-css · 1.26.70"
          />
        </div>
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]() {
      registry.dispose();
      fetch[Symbol.dispose]();
    },
  };
}

it("sends held keys up before handing control back to the agent", async () => {
  using fixture = await setup();
  // router: false because the viewer renders no links.
  await using screen = await render(fixture.view, { router: false });
  const takeOver = screen.getByRole("button", { name: "Take over" });
  await expect.element(takeOver).toBeEnabled();
  await userEvent.click(takeOver);
  await expect.element(screen.getByRole("application")).toHaveFocus();
  await userEvent.keyboard("{w>}");
  await vi.waitFor(() => expect(mocks.log).toContainEqual({ t: "key", code: "KeyW", down: true }));
  await userEvent.click(screen.getByRole("button", { name: "Release to agent" }));
  await vi.waitFor(() => expect(mocks.log.at(-1)).toBe("release"));
  const keys = mocks.log.filter(
    (entry) => typeof entry === "string" || (entry as { t: string }).t === "key",
  );
  expect(keys).toEqual([
    "take",
    { t: "key", code: "KeyW", down: true },
    { t: "key", code: "KeyW", down: false },
    "release",
  ]);
  await expect.element(screen.getByRole("button", { name: "Take over" })).toBeVisible();
});
