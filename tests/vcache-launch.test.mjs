// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import test from "node:test";

import {
  findChrome,
  openOnLargestL3,
  parseL3Caches,
  selectLargestL3,
} from "../tools/vcache-launch.mjs";

const X3D = "100663296 0xffff 0\r\n33554432 0xffff0000 0\r\n";
const env = { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Local" };

test("the larger L3 is chosen whichever CCD has it", () => {
  assert.equal(selectLargestL3(parseL3Caches(X3D)).mask, "0xffff");
  assert.equal(
    selectLargestL3(parseL3Caches("33554432 0xff 0\n100663296 0xff00 0\n")).mask,
    "0xff00"
  );
});

test("CPUs without a distinct larger L3 are not pinned", () => {
  for (const text of [
    "",
    "100663296 0xffff 0\n",
    "33554432 0xffff 0\n33554432 0xffff0000 0\n",
    "100663296 0xffff 0\n33554432 0xffff 1\n",
  ]) assert.equal(selectLargestL3(parseL3Caches(text)), null, text);
});

test("Chrome is looked up in the standard install folders", () => {
  const path = "C:\\Local\\Google\\Chrome\\Application\\chrome.exe";
  assert.equal(findChrome(env, (candidate) => candidate === path), path);
  assert.equal(findChrome(env, () => false), null);
});

test("a pinned launch uses the cache mask and a separate profile", async () => {
  const calls = [];
  const result = await openOnLargestL3("http://127.0.0.1:8080/", {
    platform: "win32",
    env,
    readCaches: () => X3D,
    locateChrome: () => "chrome.exe",
    launch: async (start, affinity) => { calls.push(affinity); await start(); },
    start: async (file, args) => { calls.push([file, ...args]); },
  });
  assert.equal(result.pinned, true);
  assert.deepEqual(calls[0], { enabled: true, requestedMask: "0xffff" });
  assert.equal(calls[1][0], "chrome.exe");
  assert.ok(calls[1].includes("--user-data-dir=C:\\Local\\wasm-dolphin\\chrome-vcache"));
  assert.equal(calls[1].at(-1), "http://127.0.0.1:8080/");
});

test("without a larger L3 the emulation thread gets a private core", async () => {
  const cpus = Array.from({ length: 16 }, (_, cpu) => `${cpu} 0 ${cpu & ~1} 0 0 ${cpu >> 1}`).join("\n");
  for (const [mask, readCaches] of [
    [undefined, () => "33554432 0xffff 0\n"],
    ["0xffff", () => assert.fail("a forced mask must skip the cache choice")],
  ]) {
    const calls = [];
    const result = await openOnLargestL3("http://x/", {
      platform: "win32",
      env: { ...env, PLAY_CPU_MASK: mask },
      readCaches,
      readCpus: () => cpus,
      keepCore: async (profile, core) => { calls.push([profile, core.cpu]); },
      locateChrome: () => "chrome.exe",
      launch: async (start, affinity) => { calls.push(affinity.requestedMask); await start(); },
      start: async () => {},
    });
    assert.equal(result.pinned, true);
    assert.deepEqual(calls, ["0xffff", [result.profile, 14]]);
  }
});

test("every failure falls back instead of throwing", async () => {
  const start = () => assert.fail("must not launch");
  const base = { platform: "win32", env, readCaches: () => X3D, readCpus: () => "", locateChrome: () => "chrome.exe", start };
  for (const override of [
    { platform: "linux" },
    { readCaches: () => "" },
    { readCaches: () => { throw new Error("no powershell"); } },
    { locateChrome: () => null },
    { launch: async () => { throw new Error("affinity refused"); } },
  ]) {
    const result = await openOnLargestL3("http://x/", { ...base, ...override });
    assert.equal(result.pinned, false);
    assert.ok(result.reason);
  }
});
