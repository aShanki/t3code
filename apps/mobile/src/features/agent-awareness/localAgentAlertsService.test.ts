import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { AppStateStatus } from "react-native";
import { expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { threadEnvironment } from "../../state/threads";
import { installLocalAgentAlerts } from "./localAgentAlertsService";

const native = vi.hoisted(() => ({
  setBackgroundConnection: vi.fn(),
  appState: {
    currentState: "active" as AppStateStatus,
    addEventListener: vi.fn((_event: string, _listener: (state: AppStateStatus) => void) => ({
      remove: vi.fn(),
    })),
  },
}));

vi.mock("react-native", () => ({ AppState: native.appState }));
vi.mock("expo-notifications", () => ({
  getPermissionsAsync: async () => ({ granted: true }),
}));
vi.mock("../../lib/personalFork", () => ({ localAgentAlertsAvailable: true }));
vi.mock("./androidNotifications", () => ({
  cancelLocalAndroidAgentAlert: vi.fn(),
  receiveLocalAndroidAgentAlert: vi.fn(),
  receiveLocalAndroidAgentAlertLater: vi.fn(),
  setAndroidBackgroundConnection: native.setBackgroundConnection,
  withdrawLocalAndroidAgentAlert: vi.fn(),
}));
vi.mock("../../state/atom-registry", async () => {
  const AtomRegistry = await import("effect/reactivity/AtomRegistry");
  return { appAtomRegistry: AtomRegistry.make() };
});
vi.mock("../../connection/catalog", async () => {
  const Atom = await import("effect/reactivity/Atom");
  return {
    environmentCatalog: { catalogValueAtom: Atom.make({ isReady: true, entries: new Map() }) },
  };
});
vi.mock("../../state/preferences", async () => {
  const AsyncResult = await import("effect/reactivity/AsyncResult");
  const Atom = await import("effect/reactivity/Atom");
  return {
    mobilePreferencesAtom: Atom.make(AsyncResult.success({ localAgentAlertsEnabled: true })),
  };
});
vi.mock("../../state/threads", async () => {
  const Atom = await import("effect/reactivity/Atom");
  return {
    threadEnvironment: { snapshotAtom: Atom.family((_id: EnvironmentId) => Atom.make(null)) },
  };
});

it("syncs the Android service on connection changes and resume, while ignoring shell traffic", () => {
  const catalog = environmentCatalog.catalogValueAtom as Atom.Writable<EnvironmentCatalogState>;
  const preferences = mobilePreferencesAtom as Atom.Writable<
    Atom.Type<typeof mobilePreferencesAtom>
  >;
  const environmentId = EnvironmentId.make("local-agent-alerts-test");
  const entry = {
    enabled: true,
    profile: Option.none(),
    target: new PrimaryConnectionTarget({
      environmentId,
      label: "Desktop",
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
  };
  appAtomRegistry.set(catalog, { isReady: true, entries: new Map([[environmentId, entry]]) });
  const snapshot = threadEnvironment.snapshotAtom(environmentId) as Atom.Writable<
    OrchestrationV2ShellSnapshot | null
  >;
  const dispose = installLocalAgentAlerts();
  try {
    const connected = [true, "Connected to 1 environment"] as const;
    expect(native.setBackgroundConnection.mock.calls).toEqual([connected]);

    appAtomRegistry.set(snapshot, {
      schemaVersion: 1,
      snapshotSequence: 1,
      projects: [],
      threads: [],
      archivedThreads: [],
    });
    appAtomRegistry.update(snapshot, (current) => current && { ...current, snapshotSequence: 2 });
    expect(native.setBackgroundConnection.mock.calls).toEqual([connected]);

    const changeAppState = native.appState.addEventListener.mock.calls[0]![1];
    native.appState.currentState = "background";
    changeAppState("background");
    expect(native.setBackgroundConnection.mock.calls).toEqual([connected]);
    native.appState.currentState = "active";
    changeAppState("active");
    expect(native.setBackgroundConnection.mock.calls).toEqual([connected, connected]);

    appAtomRegistry.set(preferences, AsyncResult.success({ localAgentAlertsEnabled: false }));
    expect(native.setBackgroundConnection).toHaveBeenLastCalledWith(false, "");

    appAtomRegistry.set(preferences, AsyncResult.success({ localAgentAlertsEnabled: true }));
    expect(native.setBackgroundConnection).toHaveBeenLastCalledWith(...connected);
    appAtomRegistry.set(catalog, { isReady: true, entries: new Map() });
    expect(native.setBackgroundConnection).toHaveBeenLastCalledWith(false, "");
  } finally {
    dispose();
    appAtomRegistry.dispose();
  }
});
