// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Open Chrome on the cores that share the largest L3 cache. On Ryzen CPUs with
// 3D V-Cache on only one CCD, the emulator is far slower on the other CCD. On
// other CPUs, give the emulation thread a physical core of its own instead.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";

import { keepPrivateCore, parseCpuSets, readCpuSets, selectPrivateCore } from "./private-core.mjs";
import { launchWithWindowsCpuAffinity, parseWindowsCpuAffinityMask } from "./windows-process-affinity.mjs";

// Prints one "<bytes> <hex mask> <processor group>" line per L3 cache.
// Field offsets are those of SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX with a
// CACHE_RELATIONSHIP payload (relationship type 2).
const L3_QUERY = `
$ErrorActionPreference='Stop'
Add-Type -Namespace WasmDolphin -Name Cpu -MemberDefinition '[DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetLogicalProcessorInformationEx(int relationship, IntPtr buffer, ref uint length);'
$m=[Runtime.InteropServices.Marshal]
[uint32]$length=0
[void][WasmDolphin.Cpu]::GetLogicalProcessorInformationEx(2,[IntPtr]::Zero,[ref]$length)
$buffer=$m::AllocHGlobal([int]$length)
if(-not [WasmDolphin.Cpu]::GetLogicalProcessorInformationEx(2,$buffer,[ref]$length)){throw 'GetLogicalProcessorInformationEx failed'}
for($o=0;$o -lt $length;$o+=$m::ReadInt32($buffer,$o+4)){
  if($m::ReadByte($buffer,$o+8) -eq 3){
    [Console]::Out.WriteLine(('{0} 0x{1:x} {2}' -f $m::ReadInt32($buffer,$o+12),$m::ReadInt64($buffer,$o+40),$m::ReadInt16($buffer,$o+48)))
  }
}
`;

export function parseL3Caches(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => /^(\d+) (0x[0-9a-f]+) (\d+)$/i.exec(line.trim()))
    .filter(Boolean)
    .map(([, bytes, mask, group]) => ({ bytes: Number(bytes), mask, group: Number(group) }));
}

// Returns the cache only when one L3 is strictly larger than every other.
export function selectLargestL3(caches) {
  // A process affinity mask addresses a single processor group.
  if (caches.length < 2 || caches.some((cache) => cache.group !== 0)) return null;
  const [largest, next] = [...caches].sort((a, b) => b.bytes - a.bytes);
  return largest.bytes > next.bytes ? largest : null;
}

export function findChrome(env = process.env, exists = existsSync) {
  return [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
    .filter(Boolean)
    .map((base) => win32.join(base, "Google", "Chrome", "Application", "chrome.exe"))
    .find((path) => exists(path)) ?? null;
}

// Returns { pinned: true, profile } plus the cache or private core it used, or
// { pinned: false, reason }. PLAY_CPU_MASK limits Chrome to those CPUs and always
// uses a private core.
export async function openOnLargestL3(url, {
  platform = process.platform,
  env = process.env,
  readCaches = readL3Caches,
  readCpus = readCpuSets,
  keepCore = keepPrivateCore,
  locateChrome = findChrome,
  launch = launchWithWindowsCpuAffinity,
  start = startDetached,
} = {}) {
  if (platform !== "win32") return { pinned: false, reason: "core pinning only works on Windows" };
  try {
    const forced = parseWindowsCpuAffinityMask(env.PLAY_CPU_MASK, platform).requestedMask;
    const cache = forced ? null : selectLargestL3(parseL3Caches(await readCaches()));
    const core = cache ? null : selectPrivateCore(parseCpuSets(await readCpus()), forced);
    if (!cache && !core) {
      return { pinned: false, reason: "this CPU has no larger L3 cache and too few cores to reserve one" };
    }
    const chrome = locateChrome(env);
    if (!chrome) return { pinned: false, reason: "Google Chrome was not found" };
    if (!env.LOCALAPPDATA) return { pinned: false, reason: "LOCALAPPDATA is not set" };

    // A running Chrome takes over any launch that uses its profile, so a pinned
    // launch needs a profile of its own.
    const profile = win32.join(env.LOCALAPPDATA, "wasm-dolphin", "chrome-vcache");
    // Chrome inherits the affinity this process holds while launching it.
    await launch(
      () => start(chrome, [
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        url,
      ]),
      {
        enabled: true,
        requestedMask: cache ? cache.mask.toLowerCase() : `0x${BigInt(core.poolMask).toString(16)}`,
      }
    );
    if (cache) return { pinned: true, cache, profile };
    // Runs for as long as Chrome does; losing it only loses the reserved core.
    const done = Promise.resolve(keepCore(profile, core)).catch((error) => {
      console.log(`Stopped reserving a CPU core: ${error.message}`);
    });
    return { pinned: true, core, profile, done };
  } catch (error) {
    return { pinned: false, reason: error.message };
  }
}

function readL3Caches() {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(L3_QUERY, "utf16le").toString("base64")],
    { encoding: "utf8", windowsHide: true }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("could not read the CPU cache layout");
  return result.stdout;
}

function startDetached(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: "ignore", detached: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
