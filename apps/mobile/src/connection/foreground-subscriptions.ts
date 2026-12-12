import { EnvironmentRpcSubscriptionForeground } from "@t3tools/client-runtime/rpc";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AppState } from "react-native";

export const layerForegroundSubscriptions = Layer.effect(
  EnvironmentRpcSubscriptionForeground,
  Effect.gen(function* () {
    const foreground = yield* SubscriptionRef.make(AppState.currentState !== "background");
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        AppState.addEventListener("change", (state) => {
          if (state === "active" || state === "background") {
            Effect.runSync(SubscriptionRef.set(foreground, state === "active"));
          }
        }),
      ),
      (subscription) => Effect.sync(() => subscription.remove()),
    );
    return SubscriptionRef.changes(foreground).pipe(Stream.changes);
  }),
);
