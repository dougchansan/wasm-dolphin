// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import test from "node:test";

import {
  chooseEmulationThread,
  keepPrivateCore,
  parseCpuSets,
  parseSnapshot,
  selectPrivateCore,
} from "../tools/private-core.mjs";

// Two 8-core CCDs, two hardware threads per core; the second CCD ranks higher.
const DUAL = parseCpuSets(
  Array.from({ length: 32 }, (_, cpu) =>
    `${cpu} 0 ${cpu & ~1} ${cpu < 16 ? 0 : 16} 0 ${cpu < 16 ? 1 : 15 - ((cpu - 16) >> 1)}`
  ).join("\r\n")
);

test("the fastest core is reserved together with its second hardware thread", () => {
  const core = selectPrivateCore(DUAL);
  assert.equal(core.cpu, 16);
  assert.equal(BigInt(core.poolMask), 0xffff0000n);
  assert.equal(BigInt(core.emulationMask), 0x30000n);
  assert.equal(BigInt(core.otherMask), 0xfffc0000n);
  assert.equal(selectPrivateCore(DUAL, "0xffff").cpu, 0);
});

test("no core is reserved on small or multi-group CPUs", () => {
  assert.equal(selectPrivateCore([]), null);
  assert.equal(selectPrivateCore(DUAL, "0xff"), null);
  assert.equal(selectPrivateCore(DUAL.map((c) => ({ ...c, group: c.cpu >> 4 }))), null);
});

const snap = (clock, threads) =>
  parseSnapshot(`${clock}|${Object.entries(threads).map(([tid, ms]) => `9:${tid}:${ms}`).join(" ")} `);

test("the busiest thread is chosen and kept until another is twice as busy", () => {
  const start = snap(0, { 1: 0, 2: 0, 3: 0 });
  assert.equal(chooseEmulationThread(start, snap(1000, { 1: 900, 2: 500, 3: 10 })), 1);
  assert.equal(chooseEmulationThread(start, snap(1000, { 1: 600, 2: 900, 3: 10 }), 1), 1);
  assert.equal(chooseEmulationThread(start, snap(1000, { 1: 100, 2: 900, 3: 10 }), 1), 2);
  assert.equal(chooseEmulationThread(start, snap(1000, { 1: 100, 2: 90, 3: 10 })), null);
  assert.equal(chooseEmulationThread(start, snap(1000, { 2: 100 }), 1), null);
});

test("the helper pins the emulation thread, moves the rest, and stops with Chrome", async () => {
  const sent = [];
  const pinned = [];
  let clock = 0;
  let closed = false;
  await keepPrivateCore("P", selectPrivateCore(DUAL), {
    request: {
      ask: async (line) => {
        sent.push(line);
        if (!line.startsWith("snap ")) return "ok";
        clock += 1000;
        return clock > 7000 ? "" : `${clock}|9:1:${clock * 0.9} 9:2:${clock * 0.3} `;
      },
      close: () => { closed = true; },
    },
    wait: async () => {},
    onPin: (tid) => pinned.push(tid),
  });
  assert.deepEqual(pinned, [1]);
  assert.equal(sent.filter((line) => line === "pin 196608 2 1").length, 1);
  assert.equal(sent.filter((line) => line === "keep 4294705152 2").length, 3);
  assert.equal(closed, true);
});
