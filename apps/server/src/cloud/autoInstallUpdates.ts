import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as HostProcess from "@t3tools/shared/HostProcess";

import packageJson from "../../package.json" with { type: "json" };
import { hasProviderWork } from "../background/KeepAwake.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import { pinnedRuntimePaths, pinnedRuntimeVersionsDir } from "./pinnedRuntime.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import {
  compareExactServiceVersions,
  isExactServiceVersion,
  parseServiceState,
  SERVICE_STATE_FILE,
} from "./serviceProtocol.ts";

const isFleetVersion = (version: string) => version.includes("-fork.flarialfleet.");

/** Consecutive one-minute checks without agent work, so a pause between turns does not count. */
const IDLE_CHECKS = 5;
const RETRY_MILLIS = 60 * 60_000;

/** The newest release background staging left ready, unless the launcher already gave up on it. */
const readyUpdate = Effect.fn("cloud.auto_install_updates.ready")(function* (input: {
  readonly baseDir: string;
  readonly currentVersion: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  let newest: string | undefined;
  for (const version of yield* fs.readDirectory(pinnedRuntimeVersionsDir(path, input.baseDir))) {
    if (
      !isExactServiceVersion(version) ||
      !isFleetVersion(version) ||
      compareExactServiceVersions(version, newest ?? input.currentVersion) <= 0
    )
      continue;
    const sentinel = yield* fs
      .readFileString(pinnedRuntimePaths(path, input.baseDir, version, platform).sentinelPath)
      .pipe(Effect.orElseSucceed(() => ""));
    if (sentinel.trim() === version) newest = version;
  }
  if (newest === undefined) return undefined;
  const state = parseServiceState(
    yield* fs.readFileString(path.join(input.baseDir, "runtime", SERVICE_STATE_FILE)),
  );
  // Retrying a release that rolled back would restart the server over and over.
  const gaveUp = state?.update?.targetVersion === newest && state.update.status !== "committed";
  return gaveUp ? undefined : newest;
});

/**
 * One check, to run every minute: installs the staged release on this fork's background service
 * once no agent is working, through the same update the Update button requests.
 */
export const make = Effect.fn("cloud.auto_install_updates.make")(function* (options?: {
  readonly currentVersion?: string;
}) {
  const currentVersion = options?.currentVersion ?? packageJson.version;
  const config = yield* ServerConfig.ServerConfig;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
  if (!isFleetVersion(currentVersion) || !launcher.managed || config.mode === "desktop") {
    return undefined;
  }

  let idleChecks = 0;
  let retryAt = 0;
  return Effect.gen(function* () {
    if ((yield* Clock.currentTimeMillis) < retryAt) return;
    const targetVersion = yield* readyUpdate({ baseDir: config.baseDir, currentVersion });
    if (targetVersion === undefined || (yield* hasProviderWork)) {
      idleChecks = 0;
      return;
    }
    idleChecks += 1;
    if (idleChecks < IDLE_CHECKS) return;
    yield* Effect.logInfo("No agent is working; installing the staged server update.", {
      targetVersion,
    });
    yield* selfUpdate.update({ targetVersion });
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        idleChecks = 0;
        retryAt = (yield* Clock.currentTimeMillis) + RETRY_MILLIS;
        yield* Effect.logWarning("Could not install the staged server update.", {
          reason: error.message,
        });
      }),
    ),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const check = yield* make();
    if (check === undefined) return;
    yield* forkParked(
      check.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.delay("1 minute")),
    );
  }),
);
