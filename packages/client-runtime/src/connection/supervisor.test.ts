import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./model.ts";
import { connectionRouteId } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("environment-1");
const RELAY = new RelayConnectionTarget({ environmentId, label: "Host" });
const LEARNED = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "learned:environment-1:https://old.example.test",
});
const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY,
  profile: Option.none(),
  enabled: true,
};
const LEARNED_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LEARNED,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LEARNED.connectionId,
      environmentId,
      label: "Host",
      httpBaseUrl: "https://old.example.test/",
      wsBaseUrl: "wss://old.example.test/",
      learned: true,
      authorization: "t3-connect",
    }),
  ),
  alternateRoutes: [{ target: RELAY, profile: Option.none() }],
  enabled: true,
};

const tailnetOrigin = "https://desk.tail1234.ts.net";

const makeResumeHarness = Effect.fnUntraced(function* (
  httpBaseUrl: string,
  probe: Effect.Effect<void>,
) {
  const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
  const probed = yield* Deferred.make<void>();
  const host = {
    environmentId,
    label: "Host",
    connectionId: `bearer:${httpBaseUrl}`,
  };
  const target = new BearerConnectionTarget(host);
  const wsBaseUrl = httpBaseUrl.replace(/^http/, "ws");
  const entry: ConnectionCatalogEntry = {
    target,
    profile: Option.some(new BearerConnectionProfile({ ...host, httpBaseUrl, wsBaseUrl })),
    enabled: true,
  };
  let dials = 0;
  const dependencies = Layer.mergeAll(
    Connectivity.layer({ status: Effect.succeed("online"), changes: Stream.never }),
    ConnectionWakeups.layer({ changes: Stream.fromQueue(wakeups) }),
    Layer.succeed(ConnectionDriver.ConnectionDriver, {
      connect: () =>
        Effect.sync(() => {
          dials += 1;
          return {
            prepared: {
              environmentId,
              label: target.label,
              httpBaseUrl,
              socketUrl: `${wsBaseUrl}/ws`,
              httpAuthorization: null,
              target,
            },
            session: {
              client: {} as WsRpcProtocolClient,
              // Leave the silent-socket check waiting for config to isolate the resume timer.
              initialConfig: Effect.never,
              subscribeServerConfig: () => Stream.never,
              ready: Effect.void,
              probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(probe)),
              socketOpened: Effect.void,
              inboundFrames: Effect.succeed(0),
              awaitingReply: Effect.succeed(false),
              closed: Effect.never,
            },
            refusedRouteIds: [],
          };
        }),
      preflight: () => Effect.succeed("silent"),
      checkHost: () => Effect.succeed("answered"),
    }),
  );
  const supervisor = yield* EnvironmentSupervisor.make(entry, { initiallyDesired: true }).pipe(
    Effect.provide(dependencies),
  );
  const connected = (generation: number) =>
    SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.phase === "connected" && state.generation === generation),
      Stream.runHead,
    );
  yield* connected(1);
  const resume = Queue.offer(wakeups, "application-active-long").pipe(
    Effect.andThen(Deferred.await(probed)),
  );
  return { supervisor, connected, resume, dialCount: () => dials };
});

it.effect("keeps the live tailnet session when its long-resume probe answers at 300 ms", () =>
  Effect.gen(function* () {
    const { supervisor, resume, dialCount } = yield* makeResumeHarness(
      tailnetOrigin,
      Effect.sleep("300 millis"),
    );

    yield* resume;
    yield* TestClock.adjust("500 millis");

    expect(dialCount()).toBe(1);
    expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
      phase: "connected",
      generation: 1,
      confirmedResumes: 1,
    });
  }),
);

it.effect.each([
  { route: "tailnet", httpBaseUrl: tailnetOrigin, replacementAfter: 500 },
  { route: "LAN", httpBaseUrl: "http://192.168.1.20:3773", replacementAfter: 150 },
])(
  "replaces a dead $route session at $replacementAfter ms on long resume",
  ({ httpBaseUrl, replacementAfter }) =>
    Effect.gen(function* () {
      const { connected, resume, dialCount } = yield* makeResumeHarness(httpBaseUrl, Effect.never);

      yield* resume;
      yield* TestClock.adjust(replacementAfter - 1);
      expect(dialCount()).toBe(1);

      yield* TestClock.adjust(1);
      expect(dialCount()).toBe(2);
      yield* connected(2);
    }),
);

it.effect("a resume does not adopt a route withdrawn while its replacement connected", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    const probed = yield* Deferred.make<void>();
    const replacementDialing = yield* Deferred.make<void>();
    const finishReplacement = yield* Deferred.make<void>();
    let dials = 0;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: () =>
            Effect.gen(function* () {
              dials += 1;
              const dial = dials;
              // The relay stops answering, so the resume's replacement falls back to the other route.
              const target = dial === 2 ? LEARNED : RELAY;
              if (dial === 2) {
                yield* Deferred.succeed(replacementDialing, undefined);
                yield* Deferred.await(finishReplacement);
              }
              return {
                prepared: {
                  environmentId,
                  label: "Host",
                  httpBaseUrl: "https://host.example.test",
                  socketUrl: "wss://host.example.test/ws",
                  httpAuthorization: null,
                  target,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never)),
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              };
            }),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
      initialPreferredRouteId: Option.some(connectionRouteId(RELAY)),
    }).pipe(Effect.provide(dependencies));
    const connected = (generation: number) =>
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected" && state.generation === generation),
        Stream.runHead,
      );

    yield* connected(1);
    yield* Queue.offer(wakeups, "application-active-probe");
    yield* Deferred.await(probed);
    yield* TestClock.adjust("500 millis");
    yield* Deferred.await(replacementDialing);

    yield* supervisor.updateEntry!(RELAY_ENTRY);
    yield* Deferred.succeed(finishReplacement, undefined);
    yield* connected(2);

    const active = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
    expect(connectionRouteId(active.target)).toBe(connectionRouteId(RELAY));
  }),
);

it.effect("a direct route that stalls during setup is not blamed on T3 Connect", () =>
  Effect.gen(function* () {
    const synchronizing = yield* Deferred.make<void>();
    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, reportProgress) =>
            Effect.gen(function* () {
              const prepared = {
                environmentId,
                label: "Host",
                httpBaseUrl: "https://old.example.test",
                socketUrl: "wss://old.example.test/ws",
                httpAuthorization: null,
                target: LEARNED,
              };
              yield* reportProgress({ stage: "preparing", target: LEARNED });
              yield* reportProgress({ stage: "opening", prepared });
              yield* reportProgress({
                stage: "synchronizing",
                prepared,
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.never,
                  probe: Effect.never,
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
              });
              yield* Deferred.succeed(synchronizing, undefined);
              return yield* Effect.never;
            }),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));

    yield* Deferred.await(synchronizing);
    yield* TestClock.adjust("3 minutes");
    const failed = yield* SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.lastFailure !== null),
      Stream.runHead,
    );

    expect(Option.getOrThrow(failed).lastFailure?.message).toBe(
      "Host did not respond during connection setup.",
    );
  }),
);
