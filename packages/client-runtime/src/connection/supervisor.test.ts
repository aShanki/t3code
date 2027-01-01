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
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  managedRelayCredentialWakeups,
  setManagedRelaySession,
} from "../relay/managedRelayState.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  ConnectionTransientError,
} from "./model.ts";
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

it.effect("an attempt keeps going when the account loads and restarts when it changes", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const signIn = (accountId: string) =>
      setManagedRelaySession(registry, { accountId, readClerkToken: async () => null });
    const dials = yield* Queue.unbounded<number>();
    let dialed = 0;
    let missesAccount = true;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({
          changes: managedRelayCredentialWakeups(registry),
        }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: (_entry, _progress, options) => {
            if (missesAccount) {
              options?.onRouteFailure?.(
                new ConnectionTransientError({ reason: "session-pending", detail: "No account." }),
              );
            }
            return Queue.offer(dials, ++dialed).pipe(Effect.andThen(Effect.never));
          },
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );
    yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, { initiallyDesired: true }).pipe(
      Effect.provide(dependencies),
    );
    expect(yield* Queue.take(dials)).toBe(1);

    // The relay route failed for lack of the account, so the attempt starts over with it.
    missesAccount = false;
    signIn("account-1");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(2);

    // Every route has what it needs: loading an account again leaves the attempt alone.
    setManagedRelaySession(registry, null);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(3);
    signIn("account-1");
    yield* TestClock.adjust("1 second");
    expect(dialed).toBe(3);

    signIn("account-2");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dials)).toBe(4);
  }),
);

it.effect("signing out ends a direct session that signed in through T3 Connect", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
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
          connect: () => {
            dials += 1;
            if (dials > 1) return Effect.never;
            return Effect.succeed({
              prepared: {
                environmentId,
                label: "Host",
                httpBaseUrl: "https://old.example.test",
                socketUrl: "wss://old.example.test/ws",
                httpAuthorization: null,
                target: LEARNED,
              },
              session: {
                client: {} as WsRpcProtocolClient,
                initialConfig: Effect.never,
                subscribeServerConfig: () => Stream.never,
                ready: Effect.void,
                probe: Effect.never,
                socketOpened: Effect.void,
                inboundFrames: Effect.succeed(0),
                awaitingReply: Effect.succeed(false),
                closed: Effect.never,
              },
              refusedRouteIds: [],
            });
          },
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );
    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    yield* SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter((state) => state.phase === "connected"),
      Stream.runHead,
    );

    yield* Queue.offer(wakeups, "credentials-changed");
    yield* TestClock.adjust("1 second");
    expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    expect(dials).toBe(2);
  }),
);

it.effect("checks the old host before a replacement only while the network is the same", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    const dialed = yield* Queue.unbounded<number>();
    const probed = yield* Queue.unbounded<void>();
    let dials = 0;
    let hostChecks = 0;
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
            Queue.offer(dialed, ++dials).pipe(
              Effect.as({
                prepared: {
                  environmentId,
                  label: "Host",
                  httpBaseUrl: "https://host.example.test",
                  socketUrl: "wss://host.example.test/ws",
                  httpAuthorization: null,
                  target: RELAY,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  // Keeps the silent socket check, which also asks the host, out of this test.
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Queue.offer(probed, undefined).pipe(Effect.andThen(Effect.never)),
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              }),
            ),
          preflight: () => Effect.succeed("silent"),
          checkHost: () =>
            Effect.suspend(() => {
              hostChecks += 1;
              return Effect.never;
            }),
        }),
      ),
    );
    const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    const connected = (generation: number) =>
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected" && state.generation === generation),
        Stream.runHead,
      );
    yield* connected(1);
    expect(yield* Queue.take(dialed)).toBe(1);

    // The clock stands still: the replacement needs neither a timer nor the old host.
    yield* Queue.offer(wakeups, "network-changed");
    expect(yield* Queue.take(dialed)).toBe(2);
    expect(hostChecks).toBe(0);
    yield* connected(2);

    yield* Queue.clear(probed);
    yield* Queue.offer(wakeups, "application-active-probe");
    yield* Queue.take(probed);
    // The live socket gets 150 ms to answer, and its host then a second.
    yield* TestClock.adjust("150 millis");
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(dialed)).toBe(3);
    expect(hostChecks).toBe(3);
  }),
);
