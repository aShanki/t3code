import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReceiver } from "./rajesh-telemetry-receiver.mjs";

test("only accepts valid owner reports and stores one record per device and day", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "rajesh-telemetry-"));
  const server = createReceiver(directory).listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/rajesh-chat/telemetry`;
  const owner = { "Tailscale-User-Login": "ashanksundaram2@gmail.com" };
  const post = async (body, headers = owner) => (await fetch(url, { method: "POST", headers, body })).status;
  const report = {
    schemaVersion: 1,
    device: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    days: [
      {
        date: "2026-12-07",
        versions: [
          {
            versionCode: 23,
            model: "Nothing",
            androidVersion: "16",
            foreground: { elapsedMs: 1_800_000, cpuMs: 7_000 },
            background: {},
            exitReasons: {},
            standbyBucket: 10,
          },
        ],
      },
    ],
  };

  assert.equal(await post(JSON.stringify(report), {}), 403);
  assert.equal(await post("{"), 400);
  assert.equal(await post(JSON.stringify({ ...report, schemaVersion: 2 })), 400);
  assert.equal(await post(" ".repeat(256 * 1024 + 1)), 413);
  assert.deepEqual(await readdir(directory), []);

  assert.equal(await post(JSON.stringify(report)), 204);
  assert.equal(await post(JSON.stringify(report)), 204);
  const anotherDevice = { ...report, device: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" };
  assert.equal(await post(JSON.stringify(anotherDevice)), 204);

  const counts = {
    framesSent: 8,
    bytesSent: 2_304,
    framesReceived: 4,
    bytesReceived: 8_320,
    acksSent: 3,
    opens: 2,
    closes: 1,
  };
  const withSockets = (sockets) => ({
    ...report,
    days: [
      {
        ...report.days[0],
        versions: [{ ...report.days[0].versions[0], sockets }],
      },
    ],
  });
  const background = {
    "rpc:a123f012": counts,
    "preview:00c0ffee": { ...counts, opens: 1 },
  };
  const enriched = withSockets({ foreground: { "device:a123f012": counts }, background });
  assert.equal(await post(JSON.stringify(enriched)), 204);
  for (const invalid of [
    null,
    { inactive: background },
    { background: { "rpc:unhashed-environment": counts } },
    { background: { "rpc:a123f012": { ...counts, acksSent: -1 } } },
    { background: { "rpc:a123f012": { bytesSent: counts.bytesSent } } },
  ]) {
    assert.equal(await post(JSON.stringify(withSockets(invalid))), 400);
  }

  const index = await readFile(join(directory, "days.ndjson"), "utf8");
  const stored = index.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(stored, [
    { schemaVersion: 1, device: report.device, ...enriched.days[0] },
    { schemaVersion: 1, device: anotherDevice.device, ...report.days[0] },
  ]);
  const raw = (await readdir(directory)).find((name) => name.endsWith(`-${report.device}.json`));
  assert.deepEqual(JSON.parse(await readFile(join(directory, raw), "utf8")), enriched);
});
