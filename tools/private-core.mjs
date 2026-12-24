// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Give the emulation thread a physical core of its own. Chrome's other busy
// threads otherwise share that core's two hardware threads and push the
// emulation thread between cores. A web page cannot choose cores, so a small
// PowerShell helper does it for the Chrome instance the launcher started.

import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const MIN_PHYSICAL_CORES = 6;
const SAMPLE_MS = 2000;
const WINDOW_SAMPLES = 5;
// Share of one CPU a thread must use before it can be the emulation thread.
const MIN_BUSY = 0.4;

// Prints "<cpu> <group> <core> <l3> <efficiency class> <scheduling class>".
// Offsets are those of SYSTEM_CPU_SET_INFORMATION.
const CPU_QUERY = `
$ErrorActionPreference='Stop'
Add-Type -Namespace WasmDolphin -Name Sets -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool GetSystemCpuSetInformation(IntPtr i, uint l, ref uint r, IntPtr p, uint f);'
$m=[Runtime.InteropServices.Marshal]
[uint32]$n=0
[void][WasmDolphin.Sets]::GetSystemCpuSetInformation([IntPtr]::Zero,0,[ref]$n,[IntPtr]::Zero,0)
$b=$m::AllocHGlobal([int]$n)
if(-not [WasmDolphin.Sets]::GetSystemCpuSetInformation($b,$n,[ref]$n,[IntPtr]::Zero,0)){throw 'GetSystemCpuSetInformation failed'}
for($o=0;$o -lt $n;$o+=$m::ReadInt32($b,$o)){
  [Console]::Out.WriteLine(('{0} {1} {2} {3} {4} {5}' -f $m::ReadByte($b,$o+14),$m::ReadInt16($b,$o+12),$m::ReadByte($b,$o+15),$m::ReadByte($b,$o+16),$m::ReadByte($b,$o+18),$m::ReadByte($b,$o+20)))
}
`;

// Answers one line per request on stdin and exits when stdin closes.
//   snap <profile>          -> "<ms clock>|<pid>:<tid>:<cpu ms> ..." (empty: no Chrome)
//   pin <mask> <prio> <tid> ... -> "ok <count>"
//   keep <mask> <tid> ...   -> "ok <count>" (leaves the priority alone)
const HELPER = `
$ErrorActionPreference='Stop'
Add-Type @'
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text;
public static class WdThreads {
  [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint a, bool i, uint id);
  [DllImport("kernel32.dll")] static extern UIntPtr SetThreadAffinityMask(IntPtr h, UIntPtr m);
  [DllImport("kernel32.dll")] static extern bool SetThreadPriority(IntPtr h, int p);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static bool Pin(uint id, ulong mask, int prio, bool setPrio) {
    IntPtr h = OpenThread(0x60, false, id);
    if (h == IntPtr.Zero) return false;
    bool ok = SetThreadAffinityMask(h, new UIntPtr(mask)) != UIntPtr.Zero;
    if (setPrio) ok &= SetThreadPriority(h, prio);
    CloseHandle(h);
    return ok;
  }
  public static string Snap(int[] pids) {
    var s = new StringBuilder();
    s.Append(Stopwatch.GetTimestamp() * 1000L / Stopwatch.Frequency).Append('|');
    foreach (int pid in pids) {
      try {
        using (var p = Process.GetProcessById(pid))
          foreach (ProcessThread t in p.Threads) {
            try { s.Append(pid).Append(':').Append(t.Id).Append(':').Append((long)t.TotalProcessorTime.TotalMilliseconds).Append(' '); }
            catch (Exception) {}
          }
      } catch (Exception) {}
    }
    return s.ToString();
  }
}
'@
$pids=@(); $tick=0
while($null -ne ($line=[Console]::In.ReadLine())){
  if($line.StartsWith('snap ')){
    if($tick % 5 -eq 0 -or -not $pids){
      $flag='--user-data-dir='+$line.Substring(5)
      $all=@(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'")
      $root=@($all | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($flag) -and -not $_.CommandLine.Contains('--type=') } | ForEach-Object { [int]$_.ProcessId })
      $pids=@($all | Where-Object { $root -contains [int]$_.ProcessId -or $root -contains [int]$_.ParentProcessId } | ForEach-Object { [int]$_.ProcessId })
    }
    $tick++
    if($pids){[Console]::Out.WriteLine([WdThreads]::Snap([int[]]$pids))}else{[Console]::Out.WriteLine('')}
  } elseif($line.StartsWith('pin ')){
    $f=$line.Split(' '); $n=0
    for($i=3;$i -lt $f.Length;$i++){ if([WdThreads]::Pin([uint32]$f[$i],[uint64]$f[1],[int]$f[2],$true)){$n++} }
    [Console]::Out.WriteLine("ok $n")
  } elseif($line.StartsWith('keep ')){
    $f=$line.Split(' '); $n=0
    for($i=2;$i -lt $f.Length;$i++){ if([WdThreads]::Pin([uint32]$f[$i],[uint64]$f[1],0,$false)){$n++} }
    [Console]::Out.WriteLine("ok $n")
  }
}
`;

export function parseCpuSets(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((f) => f.length === 6 && f.every((v) => /^\d+$/.test(v)))
    .map((f) => f.map(Number))
    .map(([cpu, group, core, l3, efficiency, scheduling]) => ({ cpu, group, core, l3, efficiency, scheduling }));
}

// Picks the core Windows ranks fastest and keeps Chrome on the CPUs that share
// its L3. Returns decimal masks, or null when there are too few cores to spare.
export function selectPrivateCore(cpus, allowedMask = null) {
  if (cpus.length === 0 || cpus.some((c) => c.group !== 0)) return null;
  const bit = (cpu) => 1n << BigInt(cpu);
  const usable = allowedMask === null ? cpus : cpus.filter((c) => BigInt(allowedMask) & bit(c.cpu));
  if (usable.length === 0) return null;
  const best = [...usable].sort(
    (a, b) => b.efficiency - a.efficiency || b.scheduling - a.scheduling || a.cpu - b.cpu
  )[0];
  const pool = usable.filter((c) => c.l3 === best.l3);
  if (new Set(pool.map((c) => c.core)).size < MIN_PHYSICAL_CORES) return null;
  const mask = (list) => list.reduce((sum, c) => sum | bit(c.cpu), 0n).toString();
  return {
    cpu: best.cpu,
    poolMask: mask(pool),
    emulationMask: mask(pool.filter((c) => c.core === best.core)),
    otherMask: mask(pool.filter((c) => c.core !== best.core)),
  };
}

export function parseSnapshot(line) {
  const [clock, rest] = String(line).split("|");
  if (rest === undefined) return null;
  const threads = new Map();
  for (const item of rest.trim().split(" ")) {
    const [pid, tid, ms] = item.split(":").map(Number);
    if (Number.isFinite(ms)) threads.set(tid, { pid, ms });
  }
  return { clock: Number(clock), threads };
}

// The emulation thread is the busiest one over the window. The current choice is
// kept until another thread is at least twice as busy, so two busy threads
// cannot trade places every sample.
export function chooseEmulationThread(oldest, newest, current = null) {
  const wall = newest.clock - oldest.clock;
  if (wall <= 0) return current;
  const busy = (tid) => {
    const a = oldest.threads.get(tid);
    const b = newest.threads.get(tid);
    return a && b ? (b.ms - a.ms) / wall : 0;
  };
  if (current !== null && !newest.threads.has(current)) current = null;
  let best = null;
  for (const tid of newest.threads.keys()) {
    if (best === null || busy(tid) > busy(best)) best = tid;
  }
  if (best === null || busy(best) < MIN_BUSY) return current;
  return current === null || busy(best) > 2 * busy(current) ? best : current;
}

export function readCpuSets() {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encode(CPU_QUERY)],
    { encoding: "utf8", windowsHide: true }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("could not read the CPU layout");
  return result.stdout;
}

// Runs until Chrome closes. Calls onPin(tid) whenever the core changes hands.
export async function keepPrivateCore(profile, core, {
  request = startHelper(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onPin = () => {},
  startupSamples = 15,
} = {}) {
  const history = [];
  let current = null;
  let seen = false;
  try {
    for (let sample = 0; ; sample++) {
      const snapshot = parseSnapshot(await request.ask(`snap ${profile}`));
      if (!snapshot || snapshot.threads.size === 0) {
        if (seen || sample >= startupSamples) return;
      } else {
        seen = true;
        history.push(snapshot);
        if (history.length > WINDOW_SAMPLES) history.shift();
        const chosen = history.length < WINDOW_SAMPLES
          ? current
          : chooseEmulationThread(history[0], snapshot, current);
        if (chosen !== null) {
          // Reapplied every sample, because Chrome keeps starting threads.
          const others = [...snapshot.threads.keys()].filter((tid) => tid !== chosen);
          if (current !== null && current !== chosen && snapshot.threads.has(current)) {
            await request.ask(`pin ${core.otherMask} 0 ${current}`);
          }
          if (others.length) await request.ask(`keep ${core.otherMask} ${others.join(" ")}`);
          if (chosen !== current) {
            await request.ask(`pin ${core.emulationMask} 2 ${chosen}`);
            onPin(chosen);
          }
        }
        current = chosen;
      }
      await wait(SAMPLE_MS);
    }
  } finally {
    request.close();
  }
}

function startHelper() {
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encode(HELPER)],
    { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }
  );
  const lines = createInterface({ input: child.stdout });
  const waiting = [];
  let failure = null;
  const fail = (error) => {
    failure ??= error;
    while (waiting.length) waiting.shift().reject(failure);
  };
  lines.on("line", (line) => waiting.shift()?.resolve(line));
  child.on("error", fail);
  child.on("exit", () => fail(new Error("the core helper stopped")));
  child.stdin.on("error", fail);
  return {
    ask: (text) => new Promise((resolve, reject) => {
      if (failure) return reject(failure);
      waiting.push({ resolve, reject });
      child.stdin.write(`${text}\n`);
    }),
    close: () => child.stdin.end(),
  };
}

function encode(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}
