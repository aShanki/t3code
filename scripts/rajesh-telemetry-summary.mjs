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
const totals = new Map();

function phaseTotal() {
  return { elapsedMs: 0, cpuMs: 0, bytes: 0, networkMs: 0 };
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
    addUsage(total.foreground, row.foreground);
    addUsage(total.background, row.background);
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
for (const row of [...totals.values()].sort(
  (left, right) => left.date.localeCompare(right.date) || left.version - right.version,
)) {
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
