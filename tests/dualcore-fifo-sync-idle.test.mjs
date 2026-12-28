// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { compileCached } from "./native/cached-compile.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pinnedClang = join(process.env.USERPROFILE ?? "", "emsdk", "upstream", "bin", "clang++.exe");

function resolveNativeCompiler() {
  if (process.platform === "win32") {
    return existsSync(pinnedClang) ? pinnedClang : null;
  }
  for (const candidate of [process.env.CXX, "clang++", "g++"].filter(Boolean)) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const compiler = resolveNativeCompiler();

test("SyncOnSkipIdle and dual-core GPReadEnable FIFO drain invariants hold in source and patch", async () => {
  const [patch, wrapper] = await Promise.all([
    readFile(new URL(
      "../patches/dolphin-wasm/snapshot/0091-video-common-dualcore-fifo-sync.patch",
      import.meta.url
    ), "utf8"),
    readFile(new URL("../core/upstream/dolphin_web_core.cpp", import.meta.url), "utf8"),
  ]);

  assert.match(
    wrapper,
    /Config::SetBase\(Config::MAIN_SYNC_ON_SKIP_IDLE,\s*s_video_backend != "Software Renderer"\);/,
    "dolphin_web_core.cpp must enable MAIN_SYNC_ON_SKIP_IDLE on hardware backends while keeping Software Renderer unchanged"
  );
  assert.doesNotMatch(
    wrapper,
    /Config::SetBase\(Config::MAIN_SYNC_ON_SKIP_IDLE,\s*false\);/,
    "MAIN_SYNC_ON_SKIP_IDLE must not be unconditionally forced false"
  );

  // Patch 0091 must publish and observe bFF_GPReadEnable with seq_cst ordering,
  // wake + flush the dual-core non-deterministic GPU loop on 1->0 transitions,
  // and guard RunGpu() wakeups on GPReadEnable.
  assert.match(patch, /bFF_GPReadEnable\.store\(m_cp_ctrl_reg\.GPReadEnable, std::memory_order_seq_cst\)/);
  assert.match(patch, /bFF_GPReadEnable\.load\(std::memory_order_seq_cst\)/);
  assert.match(patch, /if \(disabling_gp_read && m_system\.IsDualCoreMode\(\) &&[\s\S]*?!m_system\.GetFifo\(\)\.UseDeterministicGPUThread\(\)\)[\s\S]*?m_system\.GetFifo\(\)\.RunGpu\(\);[\s\S]*?m_system\.GetFifo\(\)\.FlushGpu\(\);/);
  assert.match(patch, /\+\s+if \(cp\.m_cp_ctrl_reg\.GPReadEnable\)\r?\n\+\s+system_\.GetFifo\(\)\.RunGpu\(\);/);
  assert.match(patch, /\+\s+if \(fifo_\.bFF_GPReadEnable\.load\(std::memory_order_relaxed\)\)\r?\n\+\s+system_\.GetFifo\(\)\.RunGpu\(\);/);

  const cpPath = join(root, "vendor", "dolphin", "Source", "Core", "VideoCommon", "CommandProcessor.cpp");
  const fifoPath = join(root, "vendor", "dolphin", "Source", "Core", "VideoCommon", "Fifo.cpp");
  if (existsSync(cpPath) && existsSync(fifoPath)) {
    const [cp, fifo] = await Promise.all([readFile(cpPath, "utf8"), readFile(fifoPath, "utf8")]);
    assert.match(cp, /bFF_GPReadEnable\.store\(m_cp_ctrl_reg\.GPReadEnable, std::memory_order_seq_cst\)/);
    assert.match(cp, /m_system\.GetFifo\(\)\.RunGpu\(\);\s*m_system\.GetFifo\(\)\.FlushGpu\(\);/);
    assert.match(fifo, /fifo\.bFF_GPReadEnable\.load\(std::memory_order_seq_cst\)/);
  }
});

test("native dual-core Idle() FlushGpu and GPReadEnable 1->0 drain preserve FIFO register consistency", {
  skip: !compiler,
}, () => {
  const directory = mkdtempSync(join(tmpdir(), "dualcore-fifo-sync-"));
  const source = join(directory, "main.cpp");
  const executable = join(directory, process.platform === "win32" ? "test.exe" : "test");
  writeFileSync(source, String.raw`
#include <atomic>
#include <cstdint>
#include <condition_variable>
#include <mutex>
#include <thread>

namespace
{
struct FakeFifo
{
  bool dual_core = true;
  bool deterministic_gpu = false;
  std::atomic<uint32_t> gp_read_enable{1};
  std::atomic<uint32_t> cp_read_ptr{0x1000};
  std::atomic<uint32_t> cp_rw_distance{64};
  std::atomic<int> flush_calls{0};
  std::atomic<int> run_calls{0};

  std::mutex mu;
  std::condition_variable cv;
  bool gpu_busy = false;
  bool stop_gpu = false;
  bool need_exec = false;

  void RunGpu()
  {
    run_calls.fetch_add(1, std::memory_order_relaxed);
    std::lock_guard<std::mutex> lk(mu);
    need_exec = true;
    cv.notify_all();
  }

  void FlushGpu()
  {
    flush_calls.fetch_add(1, std::memory_order_relaxed);
    if (!dual_core || deterministic_gpu)
      return;
    std::unique_lock<std::mutex> lk(mu);
    cv.wait(lk, [&] { return !gpu_busy && !need_exec; });
  }
};

struct FakeCoreTiming
{
  FakeFifo& fifo;
  bool sync_on_skip_idle = false;
  int downcount = 1000;
  int64_t idled_cycles = 0;

  void Idle()
  {
    if (sync_on_skip_idle)
      fifo.FlushGpu();
    idled_cycles += downcount;
    downcount = 0;
  }
};
}  // namespace

int main()
{
  // Part 1: CoreTiming::Idle() calls FlushGpu() iff SyncOnSkipIdle is enabled.
  {
    FakeFifo fifo;
    FakeCoreTiming ct{fifo, false, 500, 0};
    ct.Idle();
    if (fifo.flush_calls.load() != 0 || ct.downcount != 0 || ct.idled_cycles != 500)
      return 1;

    ct.sync_on_skip_idle = true;
    ct.downcount = 750;
    ct.Idle();
    if (fifo.flush_calls.load() != 1 || ct.downcount != 0 || ct.idled_cycles != 1250)
      return 2;
  }

  // Part 2: Disabling GPReadEnable (1 -> 0) in dual-core non-deterministic mode
  // publishes seq_cst 0, wakes + flushes the GPU loop so any in-flight chunk
  // finishes its CPReadPointer / CPReadWriteDistance writeback before the CPU
  // reprograms FIFO registers.
  {
    FakeFifo fifo;
    std::thread gpu([&] {
      std::unique_lock<std::mutex> lk(fifo.mu);
      while (!fifo.stop_gpu)
      {
        fifo.cv.wait(lk, [&] { return fifo.need_exec || fifo.stop_gpu; });
        if (fifo.stop_gpu)
          break;
        fifo.need_exec = false;
        fifo.gpu_busy = true;
        lk.unlock();

        while (fifo.gp_read_enable.load(std::memory_order_seq_cst) &&
               fifo.cp_rw_distance.load(std::memory_order_relaxed) >= 32)
        {
          uint32_t read_ptr = fifo.cp_read_ptr.load(std::memory_order_relaxed);
          read_ptr += 32;
          fifo.cp_read_ptr.store(read_ptr, std::memory_order_relaxed);
          fifo.cp_rw_distance.fetch_sub(32, std::memory_order_relaxed);
        }

        lk.lock();
        fifo.gpu_busy = false;
        fifo.cv.notify_all();
      }
    });

    for (int iter = 0; iter < 100; ++iter)
    {
      fifo.cp_read_ptr.store(0x2000, std::memory_order_relaxed);
      fifo.cp_rw_distance.store(64, std::memory_order_relaxed);
      fifo.gp_read_enable.store(1, std::memory_order_seq_cst);
      fifo.RunGpu();

      // Simulate SetCpControlRegister() disabling GPReadEnable.
      const bool disabling = fifo.gp_read_enable.load(std::memory_order_relaxed) != 0;
      fifo.gp_read_enable.store(0, std::memory_order_seq_cst);
      if (disabling && fifo.dual_core && !fifo.deterministic_gpu)
      {
        fifo.RunGpu();
        fifo.FlushGpu();
      }

      // Now reprogram FIFO registers; no stale GPU writeback may clobber them.
      const uint32_t fresh_ptr = 0x8000u + static_cast<uint32_t>(iter * 32);
      fifo.cp_read_ptr.store(fresh_ptr, std::memory_order_relaxed);
      fifo.cp_rw_distance.store(0, std::memory_order_relaxed);
      std::this_thread::yield();
      if (fifo.cp_read_ptr.load(std::memory_order_relaxed) != fresh_ptr ||
          fifo.cp_rw_distance.load(std::memory_order_relaxed) != 0)
      {
        {
          std::lock_guard<std::mutex> lk(fifo.mu);
          fifo.stop_gpu = true;
          fifo.cv.notify_all();
        }
        gpu.join();
        return 3;
      }
    }

    {
      std::lock_guard<std::mutex> lk(fifo.mu);
      fifo.stop_gpu = true;
      fifo.cv.notify_all();
    }
    gpu.join();
  }

  return 0;
}
`);
  try {
    const flags = process.platform === "win32" ? ["-std=c++17"] : ["-std=c++17", "-pthread"];
    const compile = compileCached(compiler, [...flags, source, "-o", executable], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(compile.status, 0, compile.stderr || compile.stdout);
    const run = spawnSync(executable, [], { cwd: root, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr || run.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
