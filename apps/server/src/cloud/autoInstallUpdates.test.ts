import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ServerSelfUpdateError } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AutoInstallUpdates from "./autoInstallUpdates.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { SERVICE_LAUNCHER_PROTOCOL, SERVICE_STATE_FILE } from "./serviceProtocol.ts";

const version = (build: number) => `0.1.18-fork.flarialfleet.${build}`;

const harness = Effect.fn("test.auto_install_harness")(function* (
  options: {
    readonly currentVersion?: string;
    readonly managed?: boolean;
    readonly lastUpdate?: "committed" | "rolled-back" | "failed";
    readonly fail?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-install-test-" });
  const stage = Effect.fn("test.stage")(function* (build: number, complete = true) {
    const paths = pinnedRuntimePaths(path, baseDir, version(build), "linux");
    yield* fs.makeDirectory(paths.versionDir, { recursive: true });
    if (complete) yield* fs.writeFileString(paths.sentinelPath, `${version(build)}\n`);
  });
  yield* stage(26);
  yield* stage(28);
  yield* fs.writeFileString(
    path.join(baseDir, "runtime", SERVICE_STATE_FILE),
    JSON.stringify({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: version(26),
      ...(options.lastUpdate === undefined
        ? {}
        : {
            update: {
              id: "update-1",
              fromVersion: version(26),
              targetVersion: version(28),
              status: options.lastUpdate,
            },
          }),
    }),
  );
  const installs: string[] = [];
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
  );
  const managed = options.managed ?? true;
  const check = yield* AutoInstallUpdates.make({
    currentVersion: options.currentVersion ?? version(26),
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(ServerConfig.ServerConfig, { ...config, mode: "web" as const }),
    Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, {
      managed,
      protocol: managed ? SERVICE_LAUNCHER_PROTOCOL : undefined,
      requestUpdate: () => Effect.die("unexpected direct launcher request"),
      prepareTrial: () => Effect.undefined,
    }),
    Effect.provideService(ServerSelfUpdate.ServerSelfUpdate, {
      update: ({ targetVersion }) =>
        Effect.suspend(() => {
          installs.push(targetVersion);
          return options.fail
            ? Effect.fail(new ServerSelfUpdateError({ reason: "no space" }))
            : Effect.succeed({ targetVersion, method: "boot-service" as const });
        }),
      commitDesktopUpdate: () => Effect.die("unexpected desktop update"),
    }),
  );
  const setRun = (status: string) =>
    sql`INSERT OR REPLACE INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run-1', 'thread-1', 1, 'codex', ${status}, '2027-01-02T00:00:00.000Z', '{}')`;
  const minutes = Effect.fn("test.minutes")(function* (count: number) {
    for (let minute = 0; minute < count; minute++) {
      yield* TestClock.adjust("1 minute");
      if (check !== undefined) yield* check;
    }
  });
  return { installs, enabled: check !== undefined, stage, setRun, minutes };
});

it.layer(Layer.merge(NodeServices.layer, SqlitePersistence.layerMemory))(
  "auto install updates",
  (it) => {
    it.effect("installs the newest complete release after five idle minutes", () =>
      Effect.gen(function* () {
        const { installs, stage, minutes } = yield* harness();
        yield* stage(29, false);
        yield* minutes(4);
        expect(installs).toEqual([]);
        yield* minutes(1);
        expect(installs).toEqual([version(28)]);
      }),
    );

    it.effect("waits for running and waiting turns, then starts the idle count again", () =>
      Effect.gen(function* () {
        const { installs, setRun, minutes } = yield* harness();
        yield* minutes(3);
        yield* setRun("running");
        yield* minutes(6);
        yield* setRun("waiting");
        yield* minutes(6);
        yield* setRun("completed");
        yield* minutes(4);
        expect(installs).toEqual([]);
        yield* minutes(1);
        expect(installs).toEqual([version(28)]);
      }),
    );

    it.effect.each(["rolled-back", "failed"] as const)(
      "leaves a release that %s alone until a newer one is staged",
      (lastUpdate) =>
        Effect.gen(function* () {
          const { installs, stage, minutes } = yield* harness({ lastUpdate });
          yield* minutes(8);
          expect(installs).toEqual([]);
          yield* stage(29);
          yield* minutes(5);
          expect(installs).toEqual([version(29)]);
        }),
    );

    it.effect("waits an hour after a refused install", () =>
      Effect.gen(function* () {
        const { installs, minutes } = yield* harness({ fail: true });
        yield* minutes(60);
        expect(installs).toEqual([version(28)]);
        yield* minutes(9);
        expect(installs).toEqual([version(28), version(28)]);
      }),
    );

    it.effect("does nothing on upstream builds or without the background service", () =>
      Effect.gen(function* () {
        const upstream = yield* harness({ currentVersion: "0.1.18" });
        const unmanaged = yield* harness({ managed: false });
        expect([upstream.enabled, unmanaged.enabled]).toEqual([false, false]);
      }),
    );
  },
);
