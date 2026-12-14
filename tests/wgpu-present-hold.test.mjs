import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createWgpuPresentHold, requestedWgpuPresentHoldMs } from "../src/wgpu-present-hold.js";

const FRAME = 1001 / 60;

// Runs frames through the hold and returns when each would be shown.
function show(hold, arrivals) {
  return arrivals.map((at, id) => at + hold.remainingMs(id, at));
}

function spread(times) {
  const gaps = times.slice(1).map((time, index) => Math.abs(time - times[index] - FRAME));
  return gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length;
}

const uneven = (frameMs, count = 600) => Array.from(
  { length: count },
  (_, index) => index * frameMs + [0, 5, 1, 4, 2][index % 5]
);

test("the hold is off unless requested on hardware WebGPU", () => {
  assert.equal(requestedWgpuPresentHoldMs(""), 0);
  assert.equal(requestedWgpuPresentHoldMs("?presenthold=0"), 0);
  assert.equal(requestedWgpuPresentHoldMs("?presenthold=-3"), 0);
  assert.equal(requestedWgpuPresentHoldMs("?presenthold=abc"), 0);
  assert.equal(requestedWgpuPresentHoldMs("?presenthold=8"), 8);
  assert.equal(requestedWgpuPresentHoldMs("?presenthold=500"), 12);
  assert.equal(requestedWgpuPresentHoldMs("?presenthold=8", false), 0);
});

test("full-speed frames come out more even and never wait past the limit", () => {
  const arrivals = uneven(FRAME);
  const shown = show(createWgpuPresentHold(8), arrivals);
  assert.ok(spread(shown.slice(200)) < spread(arrivals.slice(200)) / 4);
  shown.forEach((time, index) => {
    assert.ok(time >= arrivals[index]);
    assert.ok(time - arrivals[index] <= 8 + 1e-9);
  });
});

test("30 fps games are held to their own rate", () => {
  const hold = createWgpuPresentHold(8);
  show(hold, uneven(FRAME * 2));
  assert.ok(hold.stats.held > 300);
});

test("a game below full speed is never held", () => {
  const hold = createWgpuPresentHold(8);
  show(hold, uneven(FRAME * 1.15));
  assert.equal(hold.stats.held, 0);
});

test("a stall does not leave the schedule behind", () => {
  const arrivals = uneven(FRAME).map((at, index) => at + (index >= 300 ? 400 : 0));
  const shown = show(createWgpuPresentHold(8), arrivals);
  assert.ok(shown.every((time, index) => time - arrivals[index] <= 8 + 1e-9));
  assert.equal(shown[300], arrivals[300]);
});

test("a held frame keeps its due time and is released once", () => {
  const hold = createWgpuPresentHold(8);
  const arrivals = uneven(FRAME, 301);
  show(hold, arrivals.slice(0, 300));
  const at = arrivals[300];
  const wait = hold.remainingMs("next", at);
  assert.ok(wait > 0);
  assert.equal(hold.isWaiting("next", at), true);
  assert.equal(hold.isWaiting("other", at), false);
  assert.equal(hold.remainingForWaiting("other", at), null);
  assert.ok(Math.abs(hold.remainingMs("next", at + 1) - Math.max(0, wait - 1)) < 1e-6);
  assert.equal(hold.remainingMs("next", at + wait), 0);
  assert.equal(hold.isWaiting("next", at + wait), false);
});

test("the worker holds before the canvas pass and the option reaches it", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const [worker, adapter, host, page] = await Promise.all([
    read("../src/upstream-discio-worker.js"), read("../src/upstream-worker-adapter.js"),
    read("../src/core-host.js"), read("../index.html"),
  ]);
  assert.match(worker, /wgpuPresentHold && op === WGPU_CMD_OP_BEGIN_PASS &&\s+u32\[recWord \+ 1\] === 0/);
  assert.match(worker, /wgpuPresentHoldMs: payload\.wgpuPresentHoldMs/);
  assert.match(adapter, /wgpuPresentHoldMs: this\.wgpuPresentHoldMs/);
  assert.match(host, /wgpuPresentHoldMs: this\.wgpuPresentHoldMs/);
  assert.match(page, /id="settingPresentHold"/);
  assert.match(adapter, /this\.steadyTimer && !this\.steadyTimerWorker/);
  assert.match(host, /steadyTimer: steadyTimerEnabled\(/);
  assert.match(page, /id="settingSteadyTimer"/);
});
