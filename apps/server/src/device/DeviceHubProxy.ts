import { requestUrl } from "../requestUrl.ts";
// Loopback-only hubs expose shell execution or unauthenticated actions.
// Proxy with environment read scope for streams and operate scope for input and tuning.
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  DeviceHostId,
  DeviceId,
  FlarialFleetError,
  FlarialFleetInputBatch,
  FlarialFleetViewerId,
} from "@t3tools/contracts/device";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as DeviceService from "./DeviceService.ts";
import { latestMjpegFrames, repeatStillFrame } from "./mjpegStillFrame.ts";

const FLEET_ROUTES = {
  "/flarial-fleet/stream": "GET",
  "/flarial-fleet/screenshot": "GET",
  "/flarial-fleet/input": "POST",
} as const;
type FleetRoute = keyof typeof FLEET_ROUTES;
const isFleetRoute = (path: string): path is FleetRoute => Object.hasOwn(FLEET_ROUTES, path);

const ALLOWED_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/devices$/,
  /^\/vendor\/serve-sim\/api$/,
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  /^\/vendor\/serve-sim\/api\/event-log(\/events)?$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/(stream\.mjpeg|stream\.avcc|config|health|ax|foreground)$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/panel\/(1|3)\/stream\.avcc$/,
  /^\/vendor\/serve-sim\/helper\/[^/]+\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-sim\/appstate$/,
  /^\/vendor\/serve-emu\/api$/,
  /^\/vendor\/serve-emu\/api\/(devices|screenshot|stream-mode|stream-settings|accessibility|fold)$/,
  /^\/vendor\/serve-emu\/health$/,
];

// Paths that take methods besides GET; one missing from ALLOWED_PATHS takes no GET.
const MUTABLE_PATHS: ReadonlyArray<RegExp> = [
  /^\/vendor\/serve-sim\/api\/screenshot$/,
  // WebRTC signalling: opening and closing a view of the stream, so read scope.
  /^\/vendor\/serve-sim\/helper\/[^/]+\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-emu\/webrtc\/(offer|close)$/,
  /^\/vendor\/serve-emu\/api\/(screenshot|stream-mode|stream-settings)$/,
  /^\/vendor\/serve-emu\/api\/fold$/,
];

const ALLOWED_WS_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/devices\/ws$/,
  /^\/vendor\/serve-sim\/helper\/ws$/,
  /^\/vendor\/serve-emu\/ws$/,
];

const DROPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "dpop",
  "content-length",
  "accept-encoding",
  // The client's HTTPS hop makes the hub reject our loopback Origin over T3 Connect.
  "x-forwarded-proto",
]);

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const forwardHeaders = (request: HttpServerRequest.HttpServerRequest, origin: string) => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (DROPPED_REQUEST_HEADERS.has(name) || value === undefined) continue;
    headers[name] = value;
  }
  // serve-emu refuses mutations whose Origin differs from the request origin.
  if (request.headers.origin !== undefined) headers.origin = origin;
  return headers;
};

// Effect drops its listeners before closing a socket that is still connecting, and `ws` then
// emits an `error` nobody handles, which exits the server.
export const upstreamWebSocketConstructor = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.gen(function* () {
    const make = yield* Socket.WebSocketConstructor;
    return (url, options) => {
      const socket = make(url, options);
      socket.addEventListener("error", () => undefined);
      return socket;
    };
  }),
).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor));

const proxyWebSocket = Effect.fn("DeviceHubProxy.proxyWebSocket")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  protocols: ReadonlyArray<string> = [],
  headers: Readonly<Record<string, string>> = {},
) {
  const transport = NodeHttpServerRequest.toIncomingMessage(request).socket;
  const client = yield* request.upgrade;
  const upstream = yield* Socket.makeWebSocket(upstreamUrl, {
    openTimeout: "10 seconds",
    ...(protocols.length > 0 ? { protocols: [...protocols] } : {}),
    ...(Object.keys(headers).length > 0 ? { headers: { ...headers } } : {}),
  }).pipe(Effect.provide(upstreamWebSocketConstructor));
  yield* Effect.scoped(
    Effect.gen(function* () {
      const writeToClient = yield* client.writer;
      const writeToUpstream = yield* upstream.writer;
      return yield* Effect.raceFirst(
        pumpFrames(upstream, writeToClient),
        pumpFrames(client, writeToUpstream),
      );
    }),
  ).pipe(
    Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
    Effect.ignoreCause,
  );
  return HttpServerResponse.empty();
});

const pumpFrames =
  /* Frame pumping runs continuously; a span per frame stream adds no diagnostic value. */
  Effect.fnUntraced(function* (source: Socket.Socket, sink: Socket.Writer) {
    const { pull } = yield* source.reader;
    while (true) {
      yield* sink.writeAll(yield* pull);
    }
  });

const proxyHttp = Effect.fn("DeviceHubProxy.proxyHttp")(function* (
  request: HttpServerRequest.HttpServerRequest,
  upstreamUrl: string,
  invalidated: Effect.Effect<void>,
  extraHeaders: Readonly<Record<string, string>> = {},
) {
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const method = request.method;
  if (!HttpMethod.isHttpMethod(method)) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
    HttpClientRequest.setHeaders({
      ...forwardHeaders(request, new URL(upstreamUrl).origin),
      ...extraHeaders,
    }),
    method === "GET" || method === "HEAD"
      ? (self) => self
      : // A bare stream body is sent as octet-stream; serve-sim refuses WebRTC
        // offers that are not application/json.
        HttpClientRequest.bodyStream(request.stream, {
          contentType: request.headers["content-type"],
        }),
  );
  const response = yield* httpClient.execute(upstreamRequest);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    // A cookie from an upstream such as an Expo Simulators session's preview host would land on T3's origin.
    // Clear-Site-Data likewise applies to the origin that serves it.
    if (
      name === "content-encoding" ||
      name === "transfer-encoding" ||
      name === "connection" ||
      name === "set-cookie" ||
      name === "clear-site-data"
    ) {
      continue;
    }
    if (value !== undefined) headers[name] = value;
  }
  // Long-lived MJPEG and AVCC responses must not be buffered by compression.
  headers["cache-control"] = "no-store, no-transform";
  // Hub responses are data and streams; none renders as a page on this origin.
  headers["x-content-type-options"] = "nosniff";
  headers["content-security-policy"] = "default-src 'none'; sandbox";
  const body = headers["content-type"]?.startsWith("multipart/x-mixed-replace")
    ? repeatStillFrame(response.stream)
    : response.stream;
  return HttpServerResponse.stream(body.pipe(Stream.interruptWhen(invalidated)), {
    status: response.status,
    headers,
    ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
  });
});

const decodeFleetTarget = Schema.decodeUnknownOption(
  Schema.Struct({
    hostId: DeviceHostId,
    deviceId: DeviceId.check(Schema.makeFilter((id) => id !== "." && id !== "..")),
  }),
);
const decodeViewerId = Schema.decodeUnknownOption(FlarialFleetViewerId);
const parseFleetInput = HttpServerRequest.schemaBodyJson(FlarialFleetInputBatch);
const fleetErrorResponse = (failure: FlarialFleetError) =>
  HttpServerResponse.jsonUnsafe(
    { error: failure.reason },
    { status: failure.status, headers: { "cache-control": "no-store" } },
  );

const proxyFleetStream = Effect.fn("DeviceHubProxy.proxyFleetStream")(function* (
  upstream: { readonly url: string; readonly headers: Readonly<Record<string, string>> },
  invalidated: Effect.Effect<void>,
) {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const request = HttpClientRequest.get(upstream.url).pipe(
    HttpClientRequest.setHeaders(upstream.headers),
  );
  const response = yield* http.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeoutOrElse({
      duration: "8 seconds",
      orElse: () =>
        Effect.fail(
          new FlarialFleetError({ status: 504, reason: "Flarial Fleet did not start the stream." }),
        ),
    }),
    Effect.mapError((cause) =>
      cause._tag === "FlarialFleetError"
        ? cause
        : new FlarialFleetError({
            status: 502,
            reason: "Could not reach the Flarial Fleet broker.",
          }),
    ),
  );
  const contentType = response.headers["content-type"];
  if (response.status !== 200 || !contentType?.startsWith("multipart/x-mixed-replace")) {
    const status = [404, 409, 423].includes(response.status) ? response.status : 502;
    return yield* new FlarialFleetError({ status, reason: "The lease stream is unavailable." });
  }
  return HttpServerResponse.stream(
    repeatStillFrame(latestMjpegFrames(response.stream)).pipe(Stream.interruptWhen(invalidated)),
    {
      contentType,
      headers: { "cache-control": "no-store, no-transform", "x-content-type-options": "nosniff" },
    },
  );
});

const fleetRequest = Effect.fn("DeviceHubProxy.fleetRequest")(function* (
  route: FleetRoute,
  search: URLSearchParams,
  sessionId: AuthSessionId,
  invalidated: Effect.Effect<void>,
) {
  const target = decodeFleetTarget({
    hostId: search.get("hostId"),
    deviceId: search.get("device"),
  });
  if (Option.isNone(target))
    return yield* new FlarialFleetError({ status: 400, reason: "Invalid Flarial Fleet lease." });
  const { hostId, deviceId } = target.value;
  const devices = yield* DeviceService.DeviceService;
  const fleet = yield* devices.fleetHost(hostId);
  if (route === "/flarial-fleet/screenshot") {
    const { bytes, contentType } = yield* fleet.screenshot(deviceId);
    return HttpServerResponse.uint8Array(bytes, {
      contentType,
      headers: { "cache-control": "no-store, no-transform", "x-content-type-options": "nosniff" },
    });
  }
  const viewerId = decodeViewerId(search.get("viewer"));
  if (Option.isNone(viewerId))
    return yield* new FlarialFleetError({ status: 400, reason: "Invalid Flarial Fleet viewer." });
  const viewer = { sessionId, viewerId: viewerId.value };
  if (route === "/flarial-fleet/input") {
    const batch = yield* parseFleetInput.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(512 * 1024)),
      Effect.mapError(
        () => new FlarialFleetError({ status: 400, reason: "Invalid Flarial Fleet input batch." }),
      ),
    );
    yield* fleet.input(deviceId, viewer, batch);
    return HttpServerResponse.jsonUnsafe(
      { ok: true },
      { headers: { "cache-control": "no-store" } },
    );
  }
  const upstream = yield* fleet.stream(deviceId, search);
  const stopped = yield* fleet.acquireViewer(deviceId, viewer);
  return yield* proxyFleetStream(upstream, Effect.raceFirst(invalidated, stopped));
});

const handler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const hubPath = url.value.pathname.slice(DeviceService.DEVICE_HUB_ROUTE_PREFIX.length) || "/";
  const upgrade = isWebSocketUpgrade(request);
  const fleetRoute = isFleetRoute(hubPath) ? hubPath : null;
  const matches = (paths: ReadonlyArray<RegExp>) => paths.some((pattern) => pattern.test(hubPath));
  const allowed = upgrade
    ? matches(ALLOWED_WS_PATHS)
    : fleetRoute !== null || matches(ALLOWED_PATHS) || matches(MUTABLE_PATHS);
  if (!allowed) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const readOnly = request.method === "GET" || request.method === "HEAD";
  if (
    !upgrade &&
    (fleetRoute
      ? request.method !== FLEET_ROUTES[fleetRoute]
      : !matches(readOnly ? ALLOWED_PATHS : MUTABLE_PATHS))
  ) {
    return HttpServerResponse.text("Method Not Allowed", { status: 405 });
  }
  const controlsDevice =
    fleetRoute === "/flarial-fleet/input" ||
    (upgrade && hubPath !== "/api/devices/ws") ||
    (!readOnly && /\/api\/(stream-(mode|settings)|fold)$/.test(hubPath));
  const session = yield* authenticateMediaRequest(
    controlsDevice ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
  );
  const sessions = yield* SessionStore.SessionStore;
  const invalidated = sessions.awaitInvalidation(session.sessionId).pipe(
    Effect.catchTags({
      SessionCredentialVerificationError: (error) =>
        failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
    }),
  );
  if (fleetRoute) {
    return yield* Effect.raceFirst(
      fleetRequest(fleetRoute, url.value.searchParams, session.sessionId, invalidated).pipe(
        Effect.catchTags({
          FlarialFleetError: (failure) => Effect.succeed(fleetErrorResponse(failure)),
        }),
      ),
      invalidated.pipe(Effect.as(HttpServerResponse.empty({ status: 401 }))),
    );
  }
  const devices = yield* DeviceService.DeviceService;
  const ready = yield* devices.currentReadiness(url.value.searchParams.get("hostId") ?? undefined);
  if (!ready) {
    return HttpServerResponse.text("Device hub is not running", { status: 503 });
  }
  // Consume the auth ticket here; never forward it to the hub.
  const upstreamSearch = new URLSearchParams(url.value.search);
  upstreamSearch.delete("wsTicket");
  upstreamSearch.delete("hostId");
  const search = upstreamSearch.size > 0 ? `?${upstreamSearch.toString()}` : "";
  const screenshotDevice = upstreamSearch.get("device");
  if (
    screenshotDevice &&
    ["/vendor/serve-sim/api/screenshot", "/vendor/serve-emu/api/screenshot"].includes(hubPath)
  ) {
    const { png } = yield* devices.screenshot({ hostId: ready.hostId, deviceId: screenshotDevice });
    return HttpServerResponse.uint8Array(png, {
      contentType: "image/png",
      headers: { "cache-control": "no-store, no-transform" },
    });
  }
  // Hosts with several upstreams (one per cloud session) route and authenticate requests themselves.
  const routed = ready.upstream ? yield* ready.upstream(hubPath, upstreamSearch) : undefined;
  if (routed === null) {
    // A host that ends devices itself (a Simlock lease at its maximum age) may still list a
    // session on a device it no longer routes; refresh it so every client drops that session.
    if (ready.devices.endsDevices) yield* devices.retryHost(ready.hostId).pipe(Effect.ignore);
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  const upstreamUrl = routed?.url ?? `${ready.hub.origin}${hubPath}${search}`;
  const upstreamHeaders =
    routed?.headers ??
    (ready.hub.token === undefined ? undefined : { authorization: `Bearer ${ready.hub.token}` });
  if (upgrade) {
    return yield* Effect.raceFirst(
      proxyWebSocket(
        request,
        upstreamUrl.replace(/^http/, "ws"),
        routed?.protocols,
        upstreamHeaders,
      ),
      invalidated.pipe(Effect.as(HttpServerResponse.empty())),
    );
  }
  return yield* proxyHttp(request, upstreamUrl, invalidated, upstreamHeaders);
});

export const layer = HttpRouter.add("*", `${DeviceService.DEVICE_HUB_ROUTE_PREFIX}/*`, handler);
