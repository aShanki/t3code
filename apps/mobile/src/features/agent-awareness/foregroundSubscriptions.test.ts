import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentRpcSubscriptionForeground,
  subscribe,
  subscribeDynamicWithInput,
  type EnvironmentSubscriptionRpcTag,
  type RpcSession,
  type WsRpcProtocolClient,
} from "@t3tools/client-runtime/rpc";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ThreadId,
  WS_METHODS,
  type OrchestrationV2SubscribeThreadInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { AppStateStatus } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import { layerForegroundSubscriptions } from "../../connection/foreground-subscriptions";

const appState = vi.hoisted(() => ({
  current: "active" as AppStateStatus,
  listeners: new Set<(state: AppStateStatus) => void>(),
}));

vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return appState.current;
    },
    addEventListener: (_event: "change", listener: (state: AppStateStatus) => void) => {
      appState.listeners.add(listener);
      return { remove: () => appState.listeners.delete(listener) };
    },
  },
}));

function changeAppState(state: AppStateStatus) {
  appState.current = state;
  for (const listener of appState.listeners) listener(state);
}

const shell = ORCHESTRATION_V2_WS_METHODS.subscribeShell;
const thread = ORCHESTRATION_V2_WS_METHODS.subscribeThread;
const essentialMethods = [
  shell,
  WS_METHODS.subscribeAuthAccess,
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.subscribeServerLifecycle,
];

const makeHarness = Effect.gen(function* () {
  const opened = yield* Queue.unbounded<{
    readonly method: EnvironmentSubscriptionRpcTag;
    readonly afterSequence: number | undefined;
  }>();
  const closed = yield* Queue.unbounded<EnvironmentSubscriptionRpcTag>();
  const track = (method: EnvironmentSubscriptionRpcTag, afterSequence?: number) =>
    Stream.unwrap(
      Effect.acquireRelease(Queue.offer(opened, { method, afterSequence }), () =>
        Queue.offer(closed, method),
      ).pipe(Effect.as(Stream.never)),
    );
  const client = {
    [shell]: () => track(shell),
    [thread]: ({ afterSequence }: OrchestrationV2SubscribeThreadInput) =>
      track(thread, afterSequence),
    [WS_METHODS.subscribeAuthAccess]: () => track(WS_METHODS.subscribeAuthAccess),
    [WS_METHODS.subscribeServerLifecycle]: () => track(WS_METHODS.subscribeServerLifecycle),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: () => track(WS_METHODS.subscribeServerConfig),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("test"),
      label: "Test",
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make<Option.Option<RpcSession>>(Option.some(session)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const watch = (
    stream: Stream.Stream<unknown, unknown, EnvironmentSupervisor.EnvironmentSupervisor>,
  ) =>
    stream.pipe(
      Stream.runDrain,
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.forkScoped,
    );
  return { opened, closed, watch };
});

it("keeps alert and connection subscriptions open while a thread pauses and resumes", async () => {
  changeAppState("background");
  await Effect.runPromise(
    Effect.gen(function* () {
      const { opened, closed, watch } = yield* makeHarness;
      let afterSequence = 7;
      yield* watch(
        subscribeDynamicWithInput(thread, () =>
          Effect.sync(() => ({ threadId: ThreadId.make("thread"), afterSequence })),
        ),
      );
      yield* watch(subscribe(shell, {}));
      yield* watch(subscribe(WS_METHODS.subscribeAuthAccess, {}));
      yield* watch(subscribe(WS_METHODS.subscribeServerConfig, {}));
      yield* watch(subscribe(WS_METHODS.subscribeServerLifecycle, {}));

      const initial = yield* Queue.takeN(opened, essentialMethods.length);
      expect(initial.map(({ method }) => method).toSorted()).toEqual(essentialMethods.toSorted());

      yield* Effect.sync(() => changeAppState("inactive"));
      const foreground = yield* EnvironmentRpcSubscriptionForeground;
      expect(yield* Stream.runHead(foreground ?? Stream.empty)).toEqual(Option.some(false));

      yield* Effect.sync(() => changeAppState("active"));
      expect(yield* Queue.take(opened)).toEqual({ method: thread, afterSequence: 7 });

      yield* Effect.sync(() => changeAppState("background"));
      expect(yield* Queue.take(closed)).toBe(thread);
      expect(yield* Queue.size(closed)).toBe(0);

      yield* Effect.sync(() => {
        changeAppState("inactive");
        afterSequence = 9;
        changeAppState("active");
      });
      expect(yield* Queue.take(opened)).toEqual({ method: thread, afterSequence: 9 });
      expect(yield* Queue.size(opened)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layerForegroundSubscriptions)),
  );
  expect(appState.listeners.size).toBe(0);
});

it("opens a thread with no mobile foreground source", async () => {
  changeAppState("background");
  await Effect.runPromise(
    Effect.gen(function* () {
      const { opened, watch } = yield* makeHarness;
      yield* watch(subscribe(thread, { threadId: ThreadId.make("thread") }));
      expect(yield* Queue.take(opened)).toEqual({ method: thread, afterSequence: undefined });
    }).pipe(Effect.scoped),
  );
});
