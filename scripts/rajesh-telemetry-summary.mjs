import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const file = process.argv[2] ?? join(homedir(), "Library/Logs/t3code/rajesh-chat-telemetry/days.ndjson");
const exits = [
  "unknown",
  "self-exit",
  "signal",
  "low-memory",
  "crash",
  "native-crash",
  "ANR",
  "initialization-failure",
  "permission-change",
  "excessive-resource-use",
  "user-requested",
  "user-stopped",
  "dependency-died",
  "other",
  "freezer",
  "package-state-change",
  "package-updated",
];
const hourMs = 3_600_000;
const phases = ["foreground", "background"];
const topSocketCount = 10;
const totals = new Map();

function phaseTotal() {
  return {
    elapsedMs: 0,
    cpuMs: 0,
    bytes: 0,
    networkMs: 0,
    socketElapsedMs: 0,
    appTxBytes: 0,
    txAvailable: true,
    sockets: new Map(),
  };
}

function addUsage(total, phase) {
  const elapsed = phase.elapsedMs ?? 0;
  total.elapsedMs += elapsed;
  total.cpuMs += phase.cpuMs ?? 0;
  if (phase.rxBytes !== undefined && phase.txBytes !== undefined) {
    total.bytes += phase.rxBytes + phase.txBytes;
    total.networkMs += elapsed;
  }
}

function addSockets(total, phase, sockets) {
  total.socketElapsedMs += phase.elapsedMs ?? 0;
  total.appTxBytes += phase.txBytes ?? 0;
  total.txAvailable &&= phase.txBytes !== undefined;
  for (const [key, counts] of Object.entries(sockets ?? {})) {
    if (!total.sockets.has(key)) {
      total.sockets.set(key, { bytesSent: 0, acksSent: 0, opens: 0, closes: 0 });
    }
    const socket = total.sockets.get(key);
    socket.bytesSent += counts.bytesSent;
    socket.acksSent += counts.acksSent;
    socket.opens += counts.opens;
    socket.closes += counts.closes;
  }
}

function rate(value, ms) {
  return ms > 0 ? ((value * hourMs) / ms).toFixed(2) : "-";
}

const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  const day = JSON.parse(line);
  for (const row of day.versions) {
    const key = `${day.date}/${row.versionCode}`;
    if (!totals.has(key)) {
      totals.set(key, {
        date: day.date,
        version: row.versionCode,
        foreground: phaseTotal(),
        background: phaseTotal(),
        batteryDrop: 0,
        batteryMs: 0,
        exitReasons: new Map(),
      });
    }
    const total = totals.get(key);
    for (const phase of phases) {
      addUsage(total[phase], row[phase]);
      if (row.sockets) addSockets(total[phase], row[phase], row.sockets[phase]);
    }
    total.batteryDrop += row.foreground.batteryPercentDrop ?? 0;
    total.batteryMs += row.foreground.batteryPercentMs ?? 0;
    for (const [reason, count] of Object.entries(row.exitReasons)) {
      const name = exits[Number(reason)] ?? `reason-${reason}`;
      total.exitReasons.set(name, (total.exitReasons.get(name) ?? 0) + count);
    }
  }
}

console.log(
  [
    "Date",
    "Version code",
    "Foreground CPU ms/h",
    "Background CPU ms/h",
    "Foreground MB/h",
    "Background MB/h",
    "Unplugged foreground battery %/h",
    "Background-alive min",
    "Exit reasons",
  ].join("\t"),
);
const rows = [...totals.values()].sort(
  (left, right) => left.date.localeCompare(right.date) || left.version - right.version,
);
for (const row of rows) {
  console.log(
    [
      row.date,
      row.version,
      rate(row.foreground.cpuMs, row.foreground.elapsedMs),
      rate(row.background.cpuMs, row.background.elapsedMs),
      rate(row.foreground.bytes / 1_000_000, row.foreground.networkMs),
      rate(row.background.bytes / 1_000_000, row.background.networkMs),
      rate(row.batteryDrop, row.batteryMs),
      (row.background.elapsedMs / 60_000).toFixed(2),
      [...row.exitReasons].map(([reason, count]) => `${reason}=${count}`).sort().join(", ") || "-",
    ].join("\t"),
  );
}

for (const row of rows) {
  for (const phase of phases) {
    const { socketElapsedMs, appTxBytes, txAvailable, sockets } = row[phase];
    if (socketElapsedMs === 0 && sockets.size === 0) continue;
    const ranked = [...sockets].sort(
      ([leftKey, left], [rightKey, right]) =>
        right.bytesSent - left.bytesSent || leftKey.localeCompare(rightKey),
    );
    console.log(`\n${row.date}\t${row.version}\t${phase}`);
    console.log(["Socket", "Tx MB/h", "ACKs/h", "Opens", "Closes"].join("\t"));
    for (const [key, counts] of ranked.slice(0, topSocketCount)) {
      console.log(
        [
          key,
          rate(counts.bytesSent / 1_000_000, socketElapsedMs),
          rate(counts.acksSent, socketElapsedMs),
          counts.opens,
          counts.closes,
        ].join("\t"),
      );
    }
    const sent = ranked.reduce((sum, [, counts]) => sum + counts.bytesSent, 0);
    const residual = txAvailable
      ? rate((appTxBytes - sent) / 1_000_000, socketElapsedMs)
      : "-";
    console.log(`non-socket tx MB/h\t${residual}`);
  }
}
