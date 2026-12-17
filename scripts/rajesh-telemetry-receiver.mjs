import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

const login = "ashanksundaram2@gmail.com";
const maxBytes = 256 * 1024;
const reportPath = "/rajesh-chat/telemetry";
const phases = ["foreground", "background"];
const socketFields = [
  "framesSent",
  "bytesSent",
  "framesReceived",
  "bytesReceived",
  "acksSent",
  "opens",
  "closes",
];
const usageFields = ["elapsedMs", "cpuMs", "rxBytes", "txBytes"];
const batteryFields = [
  "batteryPercentDrop",
  "batteryPercentMs",
  "batteryChargeDropUah",
  "batteryChargeMs",
];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasFields(value, required, optional = []) {
  return (
    isObject(value) &&
    required.every((field) => Object.hasOwn(value, field)) &&
    Object.keys(value).every((field) => required.includes(field) || optional.includes(field))
  );
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isLabel(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 100;
}

function validUsage(usage, foreground) {
  const fields = foreground ? [...usageFields, ...batteryFields] : usageFields;
  return (
    hasFields(usage, [], fields) &&
    Object.entries(usage).every(([field, value]) =>
      field.includes("Drop") ? Number.isSafeInteger(value) : isCount(value),
    )
  );
}

function validSockets(sockets) {
  return (
    hasFields(sockets, [], phases) &&
    Object.values(sockets).every(
      (phase) =>
        isObject(phase) &&
        Object.entries(phase).every(
          ([key, counts]) =>
            /^(rpc|device|preview|voice):[a-f0-9]{8}$/.test(key) &&
            hasFields(counts, socketFields) &&
            Object.values(counts).every(isCount),
        ),
    )
  );
}

function validVersion(row) {
  return (
    hasFields(
      row,
      ["versionCode", "model", "androidVersion", ...phases, "exitReasons", "standbyBucket"],
      ["processStarts", "updateWorkerRuns", "updateInstalls", "sockets"],
    ) &&
    ["versionCode", "processStarts", "updateWorkerRuns", "updateInstalls"].every((key) =>
      isCount(row[key] ?? (key === "versionCode" ? -1 : 0)),
    ) &&
    isLabel(row.model) &&
    isLabel(row.androidVersion) &&
    validUsage(row.foreground, true) &&
    validUsage(row.background, false) &&
    (row.sockets === undefined || validSockets(row.sockets)) &&
    (row.standbyBucket === null || isCount(row.standbyBucket)) &&
    isObject(row.exitReasons) &&
    Object.entries(row.exitReasons).every(([reason, count]) => /^\d{1,3}$/.test(reason) && isCount(count))
  );
}

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validReport(report) {
  return (
    hasFields(report, ["schemaVersion", "device", "days"]) &&
    report.schemaVersion === 1 &&
    typeof report.device === "string" &&
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(report.device) &&
    Array.isArray(report.days) &&
    report.days.length >= 1 &&
    report.days.length <= 14 &&
    report.days.every(
      (day) =>
        hasFields(day, ["date", "versions"]) &&
        isDate(day.date) &&
        Array.isArray(day.versions) &&
        day.versions.length > 0 &&
        day.versions.every(validVersion) &&
        new Set(day.versions.map((version) => version.versionCode)).size === day.versions.length,
    ) &&
    new Set(report.days.map((day) => day.date)).size === report.days.length
  );
}

function readIfPresent(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function atomicWrite(path, contents) {
  const temporary = `${path}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function storeReport(directory, report) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const utcDate = new Date().toISOString().slice(0, 10);
  const reportFile = join(directory, `${utcDate}-${report.device}.json`);
  const daysFile = join(directory, "days.ndjson");
  const priorReport = readIfPresent(reportFile);
  const batch = new Map(
    priorReport ? JSON.parse(priorReport).days.map((day) => [day.date, day]) : [],
  );
  const days = new Map();
  for (const line of readIfPresent(daysFile).split("\n")) {
    if (!line) continue;
    const day = JSON.parse(line);
    days.set(`${day.device}/${day.date}`, day);
  }
  for (const day of report.days) {
    batch.set(day.date, day);
    days.set(`${report.device}/${day.date}`, { schemaVersion: 1, device: report.device, ...day });
  }
  atomicWrite(reportFile, JSON.stringify({ ...report, days: [...batch.values()] }, null, 2) + "\n");
  atomicWrite(daysFile, [...days.values()].map((day) => JSON.stringify(day) + "\n").join(""));
}

export function createReceiver(directory) {
  return createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, async (request, response) => {
    if (request.url !== reportPath) {
      response.writeHead(404).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    if (request.headers["tailscale-user-login"] !== login) {
      response.writeHead(403, { Connection: "close" }).end();
      return;
    }

    let report;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          response.writeHead(413, { Connection: "close" }).end();
          return;
        }
        chunks.push(chunk);
      }
      report = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (!validReport(report)) {
      response.writeHead(400).end();
      return;
    }

    try {
      storeReport(directory, report);
      response.writeHead(204).end();
    } catch (error) {
      console.error("Could not store Rajesh chat telemetry", error);
      response.writeHead(500).end();
    }
  });
}

if (import.meta.main) {
  const directory = join(homedir(), "Library/Logs/t3code/rajesh-chat-telemetry");
  createReceiver(directory).listen(4790, "127.0.0.1");
}
