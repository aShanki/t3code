// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off abortControllerInEffect:off - The integration fixture uses real HTTP and aborts a live response after reading its first frame.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import { DeviceId } from "@t3tools/contracts/device";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import * as DeviceService from "./DeviceService.ts";

import { make } from "./FlarialFleetDeviceHost.ts";

const layers = Layer.mergeAll(
  FetchHttpClient.layer,
  NodeServices.layer,
  Layer.succeed(SecretResolver.SecretResolver, {
    read: () => Effect.succeed([]),
    invalidate: () => Effect.void,
    label: (provider) => Effect.succeed(provider),
  }),
);

const brokerLease = {
  id: "lease-1",
  owner: "build-agent",
  platform: "pc",
  client: "FlarialV3-dll",
  game_version: "26.52",
  purpose: "Verify the new DLL",
  state: "active",
  expires: 1_825_000_000,
  error: null,
  thread_id: "thread-1",
  control: null,
};
const deviceId = DeviceId.make(brokerLease.id);
const viewer = {
  sessionId: AuthSessionId.make("session-1"),
  viewerId: "bd980173-cf94-4589-814d-63bdf2aa6218",
};
const other = { ...viewer, sessionId: AuthSessionId.make("different-session") };
const key = { t: "key", code: "KeyW", down: true } as const;

describe("Flarial Fleet host", () => {
  it.live("maps leases and checks ownership across broker conflicts and view closure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: string[] = [];
        const controlActions: unknown[] = [];
        let controlConflict = true;
        let inputConflict = true;
        const jpegPart = "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 3\r\n\r\nabc\r\n";
        const released = Promise.withResolvers<void>();

        const broker = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = NodeHttp.createServer(async (request, response) => {
              requests.push(`${request.method} ${request.url}`);
              const reply = (status: number, body: unknown) => {
                response.writeHead(status, { "content-type": "application/json" });
                response.end(JSON.stringify(body));
              };
              if (request.headers.authorization !== "Bearer observer-token")
                return reply(401, { error: "Wrong observer token" });
              switch (request.url) {
                case "/v1/leases":
                  return reply(200, {
                    leases: [
                      brokerLease,
                      {
                        ...brokerLease,
                        id: "lease-2",
                        platform: "android",
                        client: "android",
                        state: "queued",
                        expires: null,
                      },
                    ],
                  });
                case "/v1/leases/lease-1/stream?fps=24&width=1280":
                  response.writeHead(200, {
                    "content-type": "multipart/x-mixed-replace; boundary=frame",
                  });
                  response.write(jpegPart);
                  return;
                case "/v1/leases/lease-1/control": {
                  const chunks: Uint8Array[] = [];
                  for await (const chunk of request) chunks.push(chunk);
                  const body: { readonly action: string } = JSON.parse(
                    Buffer.concat(chunks).toString(),
                  );
                  controlActions.push(body.action);
                  if (body.action === "release") released.resolve();
                  if (controlConflict) {
                    controlConflict = false;
                    return reply(409, { error: "The lease is starting" });
                  }
                  return reply(200, {
                    control: body.action === "take" ? { holder: "t3-devices", since: 123 } : null,
                  });
                }
                case "/v1/leases/lease-1/input":
                  if (inputConflict) {
                    inputConflict = false;
                    return reply(423, { error: "Lease controlled by another user" });
                  }
                  return reply(200, { ok: true });
                default:
                  return reply(404, { error: "Unexpected request" });
              }
            });
            const listening = Promise.withResolvers<void>();
            server.listen(0, "127.0.0.1", listening.resolve);
            await listening.promise;
            const address = server.address();
            if (!address || typeof address === "string") throw new Error("Mock broker has no port");
            return { server, url: `http://127.0.0.1:${address.port}` };
          }),
          ({ server }) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.close(() => resolve());
                  server.closeAllConnections();
                }),
            ),
        );
        const { fleet, ensureAgentReady } = yield* make({
          kind: "flarial-fleet",
          id: "test-fleet",
          label: "Fleet",
          brokerUrl: broker.url,
          token: "observer-token",
        });
        const agentError = yield* ensureAgentReady().pipe(Effect.flip);
        expect(agentError.message).toContain("flarial-fleet CLI");
        expect(requests).toEqual([]);
        const leases = yield* fleet.list;
        expect(leases).toMatchObject([
          {
            hostId: "test-fleet",
            id: "lease-1",
            platform: "pc",
            client: "FlarialV3-dll",
            gameVersion: "26.52",
            owner: "build-agent",
            purpose: "Verify the new DLL",
            state: "active",
            expires: 1_825_000_000,
            threadId: "thread-1",
            control: null,
          },
          { id: "lease-2", platform: "android", state: "queued", expires: null },
        ]);
        yield* fleet.list;
        expect(requests).toEqual(["GET /v1/leases"]);

        const proxy = yield* Layer.build(
          HttpRouter.serve(DeviceHubProxy.layer, {
            disableListenLog: true,
            disableLogger: true,
          }).pipe(
            Layer.provide(Layer.fresh(FetchHttpClient.layer)),
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provide(
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                authenticateWebSocketUpgrade: () =>
                  Effect.succeed({
                    sessionId: viewer.sessionId,
                    subject: "test",
                    method: "bearer-access-token",
                    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                  }),
              }),
            ),
            Layer.provide(
              Layer.mock(SessionStore.SessionStore, {
                cookieName: "test",
                legacyCookieName: undefined,
                awaitInvalidation: () => Effect.never,
              }),
            ),
            Layer.provide(
              Layer.mock(DeviceService.DeviceService)({
                fleetHost: () => Effect.succeed(fleet),
              }),
            ),
          ),
        );
        const origin = HttpServer.formatAddress(Context.get(proxy, HttpServer.HttpServer).address);
        const query = `?hostId=test-fleet&device=lease-1&viewer=${viewer.viewerId}&wsTicket=media`;
        const streamUrl = `${origin}/api/device-hub/flarial-fleet/stream${query}`;
        const abort = new AbortController();
        yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()));
        const response = yield* Effect.promise(() => fetch(streamUrl, { signal: abort.signal }));
        expect(
          response.status,
          response.ok ? undefined : yield* Effect.promise(() => response.text()),
        ).toBe(200);
        expect(response.headers.get("content-type")).toBe(
          "multipart/x-mixed-replace; boundary=frame",
        );
        const reader = response.body!.getReader();
        const frame = yield* Effect.promise(() => reader.read());
        expect(new TextDecoder().decode(frame.value)).toBe(jpegPart);

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* fleet.acquireViewer(deviceId, other).pipe(Effect.asVoid);
            const conflict = yield* fleet.control(deviceId, viewer, "take").pipe(Effect.flip);
            expect(conflict).toMatchObject({
              status: 409,
              reason: "Flarial Fleet: The lease is starting",
            });
            expect(yield* fleet.control(deviceId, viewer, "take")).toEqual({
              holder: "t3-devices",
              since: 123,
            });
            const blocked = yield* fleet
              .input(deviceId, other, { events: [key] })
              .pipe(Effect.flip);
            expect(blocked.status).toBe(423);
            expect(requests.filter((path) => path.endsWith("/input"))).toHaveLength(0);
            const locked = yield* fleet
              .input(deviceId, viewer, { events: [key] })
              .pipe(Effect.flip);
            expect(locked).toMatchObject({
              status: 423,
              reason: "Flarial Fleet: Lease controlled by another user",
            });
            yield* fleet.control(deviceId, viewer, "take");
            const forwarded = yield* Effect.promise(() =>
              fetch(`${origin}/api/device-hub/flarial-fleet/input${query}`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ events: [key] }),
              }),
            );
            expect(forwarded.status).toBe(200);
            expect(yield* Effect.promise(() => forwarded.json())).toEqual({ ok: true });
          }),
        );
        abort.abort();
        yield* Effect.promise(() => released.promise);
        expect(controlActions).toEqual(["take", "take", "take", "release"]);
        expect(requests.every((path) => !path.startsWith("DELETE"))).toBe(true);
      }),
    ).pipe(Effect.provide(layers)),
  );
});
