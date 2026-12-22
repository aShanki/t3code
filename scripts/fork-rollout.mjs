// Installs the newest fork-desktop-build.yml build on the Mac's T3 Code service and on the Linux
// laptop's desktop app. A LaunchAgent runs it every 10 minutes; it does nothing until both
// machines are idle. The Mac goes first because its launcher rolls a failed update back by itself.
// `--status` prints what is installed and what is pending, without changing anything.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

const repo = "aShanki/t3code";
const laptop = "ashanklaptop";
const origin = "http://127.0.0.1:3773";
const t3Home = NodePath.join(NodeOS.homedir(), ".t3");
const versionsDir = NodePath.join(t3Home, "runtime/versions");
const serviceState = NodePath.join(t3Home, "runtime/service-state.json");
const database = NodePath.join(t3Home, "userdata/statev2.sqlite");
const work = NodePath.join(NodeOS.homedir(), ".cache/t3code-fork-rollout");
const stateFile = NodePath.join(work, "state.json");
const laptopScript = NodeURL.fileURLToPath(new URL("fork-rollout-laptop.sh", import.meta.url));

// A run that just ended counts as busy too, so nobody is cut off between two messages. Old queued
// and waiting runs are leftovers that no longer block anything.
const busySql = `SELECT count(*) FROM orchestration_v2_projection_runs
  WHERE (completed_at IS NULL AND status IN ('preparing', 'starting', 'running'))
    OR (completed_at IS NULL AND status IN ('queued', 'waiting')
      AND requested_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day'))
    OR completed_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 minutes')`;

const log = (message) => console.log(`${new Date().toISOString()} ${message}`);
const readJson = (path, fallback) => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && fallback !== undefined) return fallback;
    throw error;
  }
};
const run = (command, args, options = {}) =>
  NodeChildProcess.execFileSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const forkNumber = (version) => Number(/-fork\.flarialfleet\.(\d+)$/.exec(version)?.[1] ?? 0);

const state = readJson(stateFile, {});
function saveState(change) {
  Object.assign(state, change);
  NodeFS.writeFileSync(`${stateFile}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  NodeFS.renameSync(`${stateFile}.tmp`, stateFile);
}
/** Logs and records a wait once, not on every 10-minute check. */
function wait(reason) {
  if (state.waiting !== reason) {
    log(reason);
    saveState({ waiting: reason });
  }
}

/**
 * GitHub fails a job after 15 minutes when it has no Mac runner free, which can last for hours. A
 * job that did run gets one retry. Either way a rerun keeps the build's version.
 */
function retryFailedBuild() {
  const [latest] = JSON.parse(
    run("gh", [
      "run",
      "list",
      "-R",
      repo,
      "-w",
      "fork-desktop-build.yml",
      "-b",
      "rajesh-chat",
      "-L",
      "1",
      "--json",
      "databaseId,conclusion,attempt",
    ]),
  );
  if (latest?.conclusion !== "failure") return;
  const { jobs } = JSON.parse(
    run("gh", ["api", `repos/${repo}/actions/runs/${latest.databaseId}/jobs`]),
  );
  const noRunner = jobs.every(
    ({ conclusion, runner_id }) => conclusion === "success" || !runner_id,
  );
  if (latest.attempt >= (noRunner ? 40 : 2)) return;
  log(`Retrying failed build ${latest.databaseId} (attempt ${latest.attempt + 1}).`);
  run("gh", ["run", "rerun", String(latest.databaseId), "-R", repo, "--failed"]);
}

function newestBuild() {
  const [build] = JSON.parse(
    run("gh", [
      "run",
      "list",
      "-R",
      repo,
      "-w",
      "fork-desktop-build.yml",
      "-b",
      "rajesh-chat",
      "-s",
      "success",
      "-L",
      "1",
      "--json",
      "databaseId,headSha",
    ]),
  );
  if (!build) return undefined;
  const { artifacts } = JSON.parse(
    run("gh", ["api", `repos/${repo}/actions/runs/${build.databaseId}/artifacts`]),
  );
  const mac = artifacts.find(({ name, expired }) => name.startsWith("t3-mac-") && !expired);
  if (!mac) return undefined;
  return { id: build.databaseId, commit: build.headSha, version: mac.name.slice("t3-mac-".length) };
}

function laptopRun(args, timeout) {
  const command = `BUSY_SQL=${quote(busySql)} bash -s -- ${args.map(quote).join(" ")}`;
  return NodeChildProcess.spawnSync(
    "ssh",
    [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=15",
      laptop,
      command,
    ],
    { input: NodeFS.readFileSync(laptopScript), encoding: "utf8", timeout },
  );
}

/** `undefined` while the laptop is off, asleep or away. */
function laptopStatus() {
  const result = laptopRun(["status"], 60_000);
  if (result.status === 0) return JSON.parse(result.stdout);
  if (result.status === 255 || result.status === null) return undefined;
  throw new Error(`Laptop status failed: ${result.stderr.trim()}`);
}

function macBusy() {
  const db = new NodeSqlite.DatabaseSync(database, { readOnly: true, timeout: 10_000 });
  try {
    return Object.values(db.prepare(busySql).get())[0] > 0;
  } finally {
    db.close();
  }
}

/** The 06:00 daily job waits on remote builds between turns, when no run is active. */
function dailyJobWindow() {
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  return minutes >= 5 * 60 + 50 && minutes < 7 * 60 + 30;
}

/** Downloads one artifact and returns its single file. */
function download(build, platform) {
  const directory = NodePath.join(work, build.version, platform);
  if (!NodeFS.existsSync(directory)) {
    const partial = `${directory}.partial`;
    NodeFS.rmSync(partial, { recursive: true, force: true });
    NodeFS.mkdirSync(partial, { recursive: true });
    const name = `t3-${platform}-${build.version}`;
    run("gh", ["run", "download", String(build.id), "-R", repo, "-n", name, "-D", partial]);
    NodeFS.renameSync(partial, directory);
  }
  const [file] = NodeFS.readdirSync(directory);
  return NodePath.join(directory, file);
}

function stageMac(build) {
  const destination = NodePath.join(versionsDir, build.version);
  if (NodeFS.existsSync(destination)) return;
  const archive = download(build, "mac");
  const staging = NodeFS.mkdtempSync(NodePath.join(versionsDir, ".staging-fork-"));
  try {
    run("tar", ["-xzf", archive, "-C", staging, "--strip-components=1"]);
    const preflight = JSON.parse(
      run(NodePath.join(staging, "t3"), [
        "__service-preflight",
        "--database-path",
        database,
        "--launcher-protocol",
        "4",
      ]),
    );
    if (preflight.status !== "ready" || preflight.version !== build.version) {
      throw new Error(`Preflight refused t3@${build.version}: ${JSON.stringify(preflight)}`);
    }
    NodeFS.writeFileSync(NodePath.join(staging, ".install-complete"), build.version);
    NodeFS.renameSync(staging, destination);
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

/** Asks the running server to hand over to a staged version. Its launcher then does the switch. */
async function requestMacUpdate(targetVersion) {
  const cli = NodePath.join(versionsDir, readJson(serviceState).activeVersion, "t3");
  const token = run(
    cli,
    [
      "auth",
      "session",
      "issue",
      "--scope",
      "environment:maintain",
      "--ttl",
      "2m",
      "--label",
      "Fork rollout",
      "--token-only",
    ],
    { env: { ...process.env, T3CODE_HOME: t3Home }, timeout: 60_000 },
  ).trim();
  const response = await fetch(`${origin}/api/auth/websocket-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`The server refused an update session: ${response.status}`);
  const { ticket } = await response.json();
  const url = new URL("/ws", origin.replace("http", "ws"));
  url.searchParams.set("orchestrationProtocol", "2");
  url.searchParams.set("wsTicket", ticket);
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    // The server can stop before it answers, so a lost connection is settled by service state.
    const timer = setTimeout(resolve, 180_000);
    const settle = (action, value) => {
      clearTimeout(timer);
      action(value);
      socket.close();
    };
    socket.addEventListener("open", () =>
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "server.updateServer",
          payload: { targetVersion },
          headers: [],
        }),
      ),
    );
    socket.addEventListener("message", ({ data }) => {
      const envelope = JSON.parse(data);
      for (const message of Array.isArray(envelope) ? envelope : [envelope]) {
        if (message._tag !== "Exit" || String(message.requestId) !== "1") continue;
        if (message.exit._tag === "Success") settle(resolve);
        else settle(reject, new Error(JSON.stringify(message.exit.cause)));
      }
    });
    socket.addEventListener("close", () => settle(resolve));
    socket.addEventListener("error", () => settle(resolve));
  });
}

async function switchMac(version) {
  await requestMacUpdate(version);
  // The launcher backs up and migrates the database before it commits.
  const deadline = Date.now() + 60 * 60_000;
  let started = false;
  while (Date.now() < deadline) {
    const { activeVersion, update } = readJson(serviceState);
    if (update?.targetVersion === version) {
      started = true;
      if (update.status === "rolled-back") throw new Error(`Rolled back: ${update.reason}`);
      if (update.status === "committed" && activeVersion === version) {
        const live = await fetch(`${origin}/.well-known/t3/environment`)
          .then((response) => response.json())
          .catch(() => undefined);
        if (live?.serverVersion === version) return;
      }
    } else if (!started && Date.now() > deadline - 55 * 60_000) {
      throw new Error("The launcher never started the update.");
    }
    await NodeTimersPromises.setTimeout(5_000);
  }
  throw new Error("The update did not finish within an hour.");
}

function stageLaptop(build) {
  const file = download(build, "linux");
  const target = `${laptop}:Applications/t3code/T3-Code-fork.next.AppImage`;
  run("rsync", ["-t", "--partial", "-e", "ssh -o BatchMode=yes", file, target]);
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");
}

async function main() {
  NodeFS.mkdirSync(work, { recursive: true });
  const build = newestBuild();
  const macVersion = readJson(serviceState).activeVersion;
  const laptopNow = laptopStatus();

  if (process.argv.includes("--status")) {
    const busy = { mac: macBusy(), laptop: laptopNow && laptopNow.busy > 0 };
    console.log(
      JSON.stringify({ build, mac: macVersion, laptop: laptopNow?.version, busy, state }, null, 2),
    );
    return;
  }
  retryFailedBuild();
  if (!build || state.failed?.version === build.version) return;
  const macPending = forkNumber(build.version) > forkNumber(macVersion);
  if (!laptopNow) {
    if (macPending || state.installed !== build.version) {
      wait(`t3@${build.version} is waiting for the laptop to come online.`);
    }
    return;
  }
  const laptopPending = forkNumber(build.version) > forkNumber(laptopNow.version);
  if (!macPending && !laptopPending) {
    if (state.installed !== build.version) {
      saveState({ installed: build.version, commit: build.commit, waiting: null, failed: null });
    }
    NodeFS.rmSync(NodePath.join(work, build.version), { recursive: true, force: true });
    return;
  }

  let step = "staging";
  try {
    // Stage everything first: once the Mac switches, the laptop cannot connect until it follows.
    if (macPending) stageMac(build);
    const checksum = laptopPending ? stageLaptop(build) : undefined;
    const busy = [macPending && macBusy() && "Mac", laptopStatus()?.busy !== 0 && "laptop"];
    if (dailyJobWindow() || busy.some(Boolean)) {
      wait(`t3@${build.version} is staged and waiting for both machines to be idle.`);
      return;
    }
    if (macPending) {
      step = "switching the Mac";
      log(`Switching the Mac from t3@${macVersion} to t3@${build.version}.`);
      await switchMac(build.version);
    }
    if (laptopPending) {
      step = "switching the laptop";
      log(`Switching the laptop from t3@${laptopNow.version} to t3@${build.version}.`);
      const result = laptopRun(["install", build.version, checksum], 75 * 60_000);
      // A dropped connection leaves the outcome unknown; the next check reads the real version.
      if (result.status === 255) throw Object.assign(new Error("SSH dropped."), { retry: true });
      if (result.status !== 0) throw new Error(result.stderr.trim());
    }
    log(`Both machines run t3@${build.version} (${build.commit}).`);
    saveState({
      installed: build.version,
      commit: build.commit,
      installedAt: new Date().toISOString(),
      waiting: null,
      failed: null,
    });
    NodeFS.rmSync(NodePath.join(work, build.version), { recursive: true, force: true });
  } catch (error) {
    log(`t3@${build.version} failed while ${step}: ${error.message}`);
    // Failed downloads and uploads are retried. A failed switch is not: it restarts T3 Code.
    if (step !== "staging" && !error.retry) {
      saveState({ failed: { version: build.version, step, reason: error.message } });
      NodeFS.rmSync(NodePath.join(work, build.version), { recursive: true, force: true });
    }
    process.exitCode = 1;
  }
}

await main();
