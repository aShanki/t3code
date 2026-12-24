import * as NodeOS from "node:os";
import { ThreadId, type AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_FLARIAL_FLEET_URL,
  DeviceId,
  FlarialFleetClient,
  FlarialFleetControl,
  FlarialFleetError,
  FlarialFleetLeaseState,
  FlarialFleetPlatform,
  type FlarialFleetConnectionInput,
  type FlarialFleetControlInput,
  type FlarialFleetDevice,
  type FlarialFleetDeviceHostConfig,
  type FlarialFleetInputBatch,
} from "@t3tools/contracts/device";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { DeviceHostError, type DeviceHost, type HubUpstream } from "./DeviceHost.ts";

export const fleetCliMessage = "Use the flarial-fleet CLI to drive this lease as an agent.";
const tokenFile = `${NodeOS.homedir()}/.config/flarial-fleet/t3-devices-token`;
const requestTimeout = "5 seconds";

const brokerLease = Schema.Struct({
  id: DeviceId,
  platform: FlarialFleetPlatform,
  client: FlarialFleetClient,
  game_version: Schema.NullOr(Schema.String),
  purpose: Schema.String,
  owner: Schema.String,
  state: FlarialFleetLeaseState,
  expires: Schema.NullOr(Schema.Finite),
  error: Schema.NullOr(Schema.String),
  thread_id: Schema.NullOr(ThreadId),
  control: FlarialFleetControl,
});
const decodeLeases = Schema.decodeUnknownEffect(
  Schema.Struct({ leases: Schema.Array(brokerLease) }),
);
const decodeControl = Schema.decodeUnknownEffect(Schema.Struct({ control: FlarialFleetControl }));
const decodeScreenshot = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.String }));
const decodeInputResult = Schema.decodeUnknownEffect(Schema.Struct({ ok: Schema.Literal(true) }));
const decodeError = Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }));

const isFleetError = Schema.is(FlarialFleetError);
const error = (status: number, reason: string) => new FlarialFleetError({ status, reason });

const readSecret = (
  secrets: SecretResolver.SecretResolver["Service"],
  value: SettingsSecretValue,
) =>
  requireSettingsSecret(secrets, value).pipe(
    Effect.mapError(() => error(401, "Could not read the Flarial Fleet token.")),
  );

const resolveToken = Effect.fn("FlarialFleetDeviceHost.resolveToken")(function* (
  input: FlarialFleetConnectionInput,
  saved?: FlarialFleetDeviceHostConfig,
) {
  const secrets = yield* SecretResolver.SecretResolver;
  const fs = yield* FileSystem.FileSystem;
  const origin = new URL(input.brokerUrl).origin;
  if (input.token && input.token !== SECRET_REDACTED) {
    return { token: yield* readSecret(secrets, input.token), tokenSource: "entered" as const };
  }
  if (saved?.token && new URL(saved.brokerUrl).origin === origin) {
    return { token: yield* readSecret(secrets, saved.token), tokenSource: "settings" as const };
  }
  // A URL entered in the editor can use the machine's token only at the known broker.
  const defaultOrigin = new URL(DEFAULT_FLARIAL_FLEET_URL);
  const nextOrigin = new URL(origin);
  if (
    nextOrigin.protocol === defaultOrigin.protocol &&
    nextOrigin.hostname === defaultOrigin.hostname &&
    (nextOrigin.port === defaultOrigin.port || nextOrigin.port === "8764")
  ) {
    const token = (yield* fs.readFileString(tokenFile).pipe(Effect.orElseSucceed(() => ""))).trim();
    if (token) return { token, tokenSource: "file" as const };
  }
  return yield* error(401, "Enter a Flarial Fleet observer token to connect to this broker.");
});

const requestJson = Effect.fnUntraced(function* <A, E>(
  client: HttpClient.HttpClient,
  token: string,
  request: HttpClientRequest.HttpClientRequest,
  decode: (value: unknown) => Effect.Effect<A, E>,
) {
  return yield* Effect.gen(function* () {
    const response = yield* client.execute(request.pipe(HttpClientRequest.bearerToken(token)));
    if (response.status < 200 || response.status >= 300) {
      const answer = yield* response.json.pipe(Effect.flatMap(decodeError), Effect.option);
      const detail =
        answer._tag === "Some"
          ? answer.value.error.replaceAll(token, "[redacted]").slice(0, 300)
          : "";
      const status = response.status;
      return yield* error(
        status === 401 || status === 403 ? 502 : status,
        detail ? `Flarial Fleet: ${detail}` : `Flarial Fleet answered HTTP ${status}.`,
      );
    }
    return yield* response.json.pipe(
      Effect.flatMap(decode),
      Effect.mapError(() => error(502, "Flarial Fleet returned an invalid response.")),
    );
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeoutOrElse({
      duration: requestTimeout,
      orElse: () => Effect.fail(error(504, "Flarial Fleet did not respond in time.")),
    }),
    Effect.mapError((cause) =>
      isFleetError(cause) ? cause : error(502, "Could not reach the Flarial Fleet broker."),
    ),
  );
});

export const testConnection = Effect.fn("FlarialFleetDeviceHost.testConnection")(function* (
  input: FlarialFleetConnectionInput,
  saved?: FlarialFleetDeviceHostConfig,
) {
  const client = yield* HttpClient.HttpClient;
  const { token, tokenSource } = yield* resolveToken(input, saved);
  const { leases } = yield* requestJson(
    client,
    token,
    HttpClientRequest.get(new URL("/v1/leases", input.brokerUrl)),
    decodeLeases,
  );
  return { leaseCount: leases.length, tokenSource };
});

export interface FleetViewer {
  readonly sessionId: AuthSessionId;
  readonly viewerId: string;
}

interface LeaseViews {
  readonly lock: Semaphore.Semaphore;
  readonly viewers: Map<string, number>;
  controller: string | null;
  holdsControl: boolean;
  sendingInput: boolean;
}

const viewerKey = ({ sessionId, viewerId }: FleetViewer) => JSON.stringify([sessionId, viewerId]);

const leaseUrl = (origin: string, id: DeviceId, operation: string) =>
  `${origin}/v1/leases/${encodeURIComponent(id)}/${operation}`;

export interface FlarialFleetHost {
  readonly list: Effect.Effect<ReadonlyArray<FlarialFleetDevice>, FlarialFleetError>;
  readonly acquireViewer: (
    deviceId: DeviceId,
    viewer: FleetViewer,
  ) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  readonly control: (
    deviceId: DeviceId,
    viewer: FleetViewer,
    action: FlarialFleetControlInput["action"],
  ) => Effect.Effect<FlarialFleetControl, FlarialFleetError>;
  readonly input: (
    deviceId: DeviceId,
    viewer: FleetViewer,
    batch: FlarialFleetInputBatch,
  ) => Effect.Effect<void, FlarialFleetError>;
  readonly stream: (
    deviceId: DeviceId,
    search: URLSearchParams,
  ) => Effect.Effect<HubUpstream, FlarialFleetError>;
  readonly screenshot: (
    deviceId: DeviceId,
  ) => Effect.Effect<
    { readonly bytes: Uint8Array; readonly contentType: string },
    FlarialFleetError
  >;
}

const mapLease = (
  hostId: FlarialFleetDeviceHostConfig["id"],
  lease: typeof brokerLease.Type,
): FlarialFleetDevice => ({
  hostId,
  id: lease.id,
  platform: lease.platform,
  client: lease.client,
  gameVersion: lease.game_version,
  purpose: lease.purpose,
  owner: lease.owner,
  state: lease.state,
  expires: lease.expires,
  error: lease.error,
  threadId: lease.thread_id,
  control: lease.control,
});

export const make = Effect.fn("FlarialFleetDeviceHost.make")(function* (
  config: FlarialFleetDeviceHostConfig,
) {
  const client = yield* HttpClient.HttpClient;
  const origin = new URL(config.brokerUrl).origin;
  const credentialContext = yield* Effect.context<
    FileSystem.FileSystem | SecretResolver.SecretResolver
  >();
  const credentials = yield* Effect.cachedWithTTL(
    resolveToken({ brokerUrl: origin }, config).pipe(Effect.provide(credentialContext)),
    "10 seconds",
  );
  let stopped = Deferred.makeUnsafe<void>();
  const views = new Map<DeviceId, LeaseViews>();
  const list = yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const { token } = yield* credentials;
      const { leases } = yield* requestJson(
        client,
        token,
        HttpClientRequest.get(`${origin}/v1/leases`),
        decodeLeases,
      );
      const listed = new Set(leases.map(({ id }) => id));
      for (const [id, view] of views) {
        if (view.viewers.size === 0 && !listed.has(id)) views.delete(id);
      }
      return leases.map((lease) => mapLease(config.id, lease));
    }),
    "2 seconds",
  );

  const changeControl = Effect.fn("FlarialFleetDeviceHost.changeControl")(function* (
    deviceId: DeviceId,
    view: LeaseViews,
    action: FlarialFleetControlInput["action"],
  ) {
    const { token } = yield* credentials;
    const request = HttpClientRequest.post(leaseUrl(origin, deviceId, "control")).pipe(
      HttpClientRequest.bodyJsonUnsafe({ action }),
    );
    // Disconnect finalizers may run in an interrupted fiber. The child can still time out.
    const reply = yield* requestJson(client, token, request, decodeControl).pipe(
      Effect.forkChild({ uninterruptible: false }),
      Effect.flatMap(Fiber.join),
      Effect.tapError((failure) =>
        Effect.sync(() => {
          if (failure.status === 404 || failure.status === 409 || failure.status === 423) {
            view.controller = null;
            view.holdsControl = false;
          }
        }),
      ),
    );
    view.holdsControl = action === "take" && reply.control !== null;
    if (!view.holdsControl) view.controller = null;
    return reply.control;
  });

  const control: FlarialFleetHost["control"] = Effect.fn("FlarialFleetDeviceHost.control")(
    function* (deviceId, viewer, action) {
      const view = views.get(deviceId);
      if (!view) return yield* error(409, "Open the live stream before taking control.");
      const key = viewerKey(viewer);
      return yield* view.lock.withPermit(
        Effect.gen(function* () {
          if (action === "release" && view.controller === null) return null;
          if (action === "take" && !view.viewers.has(key))
            return yield* error(409, "Open the live stream before taking control.");
          if (view.controller !== null && view.controller !== key) {
            if (action === "release" || view.viewers.has(view.controller))
              return yield* error(423, "Another viewer controls this lease.");
            // A failed disconnect release can be retried before the next viewer takes over.
            yield* changeControl(deviceId, view, "release");
          }
          if (action === "take") view.controller = key;
          return yield* changeControl(deviceId, view, action);
        }).pipe(Effect.uninterruptible),
      );
    },
  );

  const releaseViewer = (deviceId: DeviceId, view: LeaseViews) =>
    changeControl(deviceId, view, "release").pipe(
      Effect.tapError((failure) => Effect.logWarning(failure.message)),
      Effect.ignore,
    );

  const acquireViewer: FlarialFleetHost["acquireViewer"] = (deviceId, viewer) => {
    const key = viewerKey(viewer);
    return Effect.acquireRelease(
      Effect.sync(() => {
        let view = views.get(deviceId);
        if (!view) {
          view = {
            lock: Semaphore.makeUnsafe(1),
            viewers: new Map(),
            controller: null,
            holdsControl: false,
            sendingInput: false,
          };
          views.set(deviceId, view);
        }
        view.viewers.set(key, (view.viewers.get(key) ?? 0) + 1);
        return { view, stopped: Deferred.await(stopped) };
      }),
      ({ view }) =>
        view.lock.withPermit(
          Effect.gen(function* () {
            const count = view.viewers.get(key) ?? 0;
            if (count > 1) {
              view.viewers.set(key, count - 1);
              return;
            }
            view.viewers.delete(key);
            if (view.controller === key) yield* releaseViewer(deviceId, view);
            if (view.viewers.size === 0 && view.controller === null) views.delete(deviceId);
          }),
        ),
    ).pipe(Effect.map((view) => view.stopped));
  };

  const stop = Effect.gen(function* () {
    const previous = stopped;
    stopped = Deferred.makeUnsafe<void>();
    yield* Deferred.succeed(previous, undefined);
    yield* Effect.forEach(
      views,
      ([id, view]) =>
        view.lock.withPermit(
          Effect.gen(function* () {
            if (view.controller !== null) yield* releaseViewer(id, view);
          }),
        ),
      { concurrency: 4, discard: true },
    );
  });
  yield* Effect.addFinalizer(() => stop);

  const input = Effect.fnUntraced(function* (
    deviceId: DeviceId,
    viewer: FleetViewer,
    batch: FlarialFleetInputBatch,
  ) {
    const view = views.get(deviceId);
    if (!view) return yield* error(423, "Take control of this lease to send input.");
    const key = viewerKey(viewer);
    if (view.sendingInput) return yield* error(409, "Another input batch is still being applied.");
    view.sendingInput = true;
    return yield* view.lock
      .withPermit(
        Effect.gen(function* () {
          if (view.controller !== key || !view.viewers.has(key) || !view.holdsControl)
            return yield* error(423, "Take control of this lease to send input.");
          const { token } = yield* credentials;
          yield* requestJson(
            client,
            token,
            HttpClientRequest.post(leaseUrl(origin, deviceId, "input")).pipe(
              HttpClientRequest.bodyJsonUnsafe(batch),
            ),
            decodeInputResult,
          ).pipe(
            Effect.forkChild({ uninterruptible: false }),
            Effect.flatMap(Fiber.join),
            Effect.tapError((failure) =>
              Effect.sync(() => {
                if (failure.status === 404 || failure.status === 409 || failure.status === 423) {
                  view.controller = null;
                  view.holdsControl = false;
                }
              }),
            ),
          );
        }).pipe(Effect.uninterruptible),
      )
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            view.sendingInput = false;
          }),
        ),
      );
  });

  const stream = Effect.fn("FlarialFleetDeviceHost.stream")(function* (
    deviceId: DeviceId,
    search: URLSearchParams,
  ): Effect.fn.Return<HubUpstream, FlarialFleetError> {
    const { token } = yield* credentials;
    const url = new URL(leaseUrl(origin, deviceId, "stream"));
    for (const [name, minimum, maximum, fallback] of [
      ["fps", 1, 30, 24],
      ["width", 320, 1920, 1280],
    ] as const) {
      const value = Number(search.get(name) ?? fallback);
      if (!Number.isInteger(value) || value < minimum || value > maximum)
        return yield* error(400, `Invalid Flarial Fleet stream ${name}.`);
      url.searchParams.set(name, String(value));
    }
    return { url: url.href, headers: { authorization: `Bearer ${token}` }, protocols: [] };
  });

  const screenshot = Effect.fn("FlarialFleetDeviceHost.screenshot")(function* (deviceId: DeviceId) {
    const devices = yield* list;
    const device = devices.find(({ id }) => id === deviceId);
    if (!device || device.state !== "active") return yield* error(404, "This lease is not active.");
    const { token } = yield* credentials;
    const { data } = yield* requestJson(
      client,
      token,
      HttpClientRequest.post(leaseUrl(origin, deviceId, "screenshot")),
      decodeScreenshot,
    );
    return {
      bytes: Buffer.from(data, "base64"),
      contentType: device.platform === "pc" ? "image/jpeg" : "image/png",
    };
  });

  const unsupported = new DeviceHostError({
    hostId: config.id,
    step: "opening an agent device",
    reason: fleetCliMessage,
    cause: fleetCliMessage,
  });
  return {
    id: config.id,
    label: config.label,
    summary: Effect.succeed({
      id: config.id,
      label: config.label,
      kind: "flarial-fleet",
      platforms: [],
      hubInstalled: true,
      agentDeviceInstalled: false,
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
    ensureReady: () => Effect.fail(unsupported),
    ensureAgentReady: () => Effect.fail(unsupported),
    current: Effect.succeed(null),
    stopAgent: Effect.void,
    stop,
    fleet: { list, acquireViewer, control, input, stream, screenshot },
  } satisfies DeviceHost["Service"];
});
