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

test("WebGPU async background shader translation and async GX pipeline invariants hold", async () => {
  const [patch, wrapper, worker] = await Promise.all([
    readFile(new URL(
      "../patches/dolphin-wasm/snapshot/0091-webgpu-async-shader-pipeline.patch",
      import.meta.url
    ), "utf8"),
    readFile(new URL("../core/upstream/dolphin_web_core.cpp", import.meta.url), "utf8"),
    readFile(new URL("../src/upstream-discio-worker.js", import.meta.url), "utf8"),
  ]);

  // C++ runtime config: SetVideoBackend("WebGPU-Real") sets s_video_backend = "WebGPU".
  assert.match(wrapper, /const bool async_webgpu_shaders = \(s_video_backend == "WebGPU"\);/);
  assert.match(wrapper, /ShaderCompilationMode::AsynchronousSkipRendering/);
  assert.match(wrapper, /Config::GFX_SHADER_COMPILER_THREADS,\s*async_webgpu_shaders \? 2 : 0/);

  // C++ patch invariants: background compiling flag, mutex-guarded glslang & error state,
  // off-thread pure-CPU translation/serialization, video-thread-only emission, WPL3 GX bit.
  assert.match(patch, /g_backend_info\.bSupportsBackgroundCompiling = true;/);
  assert.match(patch, /if \(!g_backend_info\.bSupportsBackgroundCompiling\)\r?\n[ +]\s*return true;/);
  assert.match(patch, /static std::mutex s_glslang_init_mutex;/);
  assert.match(patch, /static std::mutex s_xlat_err_mutex;/);
  assert.match(patch, /thread_local bool t_in_webgpu_async_compiler = false;/);
  assert.match(patch, /bool translated = false;/);
  assert.match(patch, /void PrepareAsyncPipeline\(const AbstractPipeline\* pipeline\) override;/);
  assert.match(patch, /EnsureShaderEmitted\(/);
  assert.match(patch, /EnsurePipelineEmitted\(/);
  assert.match(patch, /AbstractPipelineUsage::GX \? 0x2u : 0u/);

  // Worker consumer invariants: parse WPL3 word 6 bit 1, compile GX pipelines via
  // createRenderPipelineAsync, keep Utility pipelines synchronous, skip draws while pending.
  assert.match(worker, /const WGPU_PIPELINE_PENDING = Symbol\("wgpu-pipeline-pending"\);/);
  assert.match(worker, /const isGx = \(pcfgFlags & 2\) !== 0;/);
  assert.match(worker, /tpl\.isGx && typeof renderGpu\.device\.createRenderPipelineAsync === "function"/);
  assert.match(worker, /deviceAtLaunch\.createRenderPipelineAsync\(d\)/);
  assert.match(worker, /passPipePending = true;/);
  assert.match(worker, /if \(passHasPipe \|\| passPipePending\)/);
});

test("native multi-threaded async shader/pipeline emission keeps SPSC cmd stream video-thread-only", {
  skip: !compiler,
}, () => {
  const directory = mkdtempSync(join(tmpdir(), "webgpu-async-shader-"));
  const source = join(directory, "main.cpp");
  const executable = join(directory, process.platform === "win32" ? "test.exe" : "test");
  writeFileSync(source, String.raw`
#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace
{
thread_local bool t_in_async_worker = false;
std::thread::id g_video_thread_id;
std::atomic<int> g_off_thread_stream_writes{0};
std::atomic<int> g_shader_emissions{0};
std::atomic<int> g_pipeline_emissions{0};
std::atomic<int> g_fail_emissions{0};

struct ShaderState
{
  std::string wgsl;
  bool translated = false;
  uint32_t bridge_id = 0;
  bool emit_attempted = false;
};

struct Pipeline
{
  std::shared_ptr<ShaderState> vs;
  std::shared_ptr<ShaderState> ps;
  std::vector<uint32_t> deferred_blob;
  uint32_t id = 0;
  bool is_gx = false;
  bool emitted = false;
};

struct MockWebGPUGfx
{
  uint32_t next_id = 1;

  void WriteCmdStream()
  {
    if (std::this_thread::get_id() != g_video_thread_id)
      g_off_thread_stream_writes.fetch_add(1, std::memory_order_relaxed);
  }

  std::shared_ptr<ShaderState> CreateShaderFromSource(bool should_succeed, const std::string& body)
  {
    auto st = std::make_shared<ShaderState>();
    if (should_succeed)
    {
      st->wgsl = body;
      st->translated = true;
    }
    if (!t_in_async_worker)
      EnsureShaderEmitted(st.get());
    return st;
  }

  uint32_t EnsureShaderEmitted(ShaderState* st)
  {
    if (!st)
      return 0;
    if (st->bridge_id != 0)
      return st->bridge_id;
    if (!st->translated || st->emit_attempted)
      return 0;
    st->emit_attempted = true;
    WriteCmdStream();
    st->bridge_id = next_id++;
    st->wgsl.clear();
    st->wgsl.shrink_to_fit();
    g_shader_emissions.fetch_add(1, std::memory_order_relaxed);
    return st->bridge_id;
  }

  std::unique_ptr<Pipeline> CreatePipeline(std::shared_ptr<ShaderState> vs,
                                           std::shared_ptr<ShaderState> ps, bool is_gx)
  {
    if (!vs || !ps || !vs->translated || !ps->translated)
    {
      g_fail_emissions.fetch_add(1, std::memory_order_relaxed);
      return nullptr;
    }
    auto p = std::make_unique<Pipeline>();
    p->vs = std::move(vs);
    p->ps = std::move(ps);
    p->is_gx = is_gx;
    // Canonical 26-word WPL3 header with word 6 bit 1 = GX flag.
    p->deferred_blob.assign(26, 0);
    p->deferred_blob[0] = 0x57504C33u;
    p->deferred_blob[6] = is_gx ? 0x2u : 0x0u;
    if (!t_in_async_worker)
      EnsurePipelineEmitted(p.get());
    return p;
  }

  void EnsurePipelineEmitted(Pipeline* p)
  {
    if (!p || p->emitted)
      return;
    p->emitted = true;
    const uint32_t vs_id = EnsureShaderEmitted(p->vs.get());
    const uint32_t ps_id = EnsureShaderEmitted(p->ps.get());
    if (vs_id == 0 || ps_id == 0)
    {
      p->deferred_blob.clear();
      return;
    }
    p->deferred_blob[1] = vs_id;
    p->deferred_blob[2] = ps_id;
    WriteCmdStream();
    p->id = next_id++;
    p->deferred_blob.clear();
    p->deferred_blob.shrink_to_fit();
  }

  void PrepareAsyncPipeline(Pipeline* p)
  {
    EnsurePipelineEmitted(p);
    g_pipeline_emissions.fetch_add(1, std::memory_order_relaxed);
  }
};
}  // namespace

int main()
{
  g_video_thread_id = std::this_thread::get_id();
  MockWebGPUGfx gfx;

  // Shared vertex shaders reused across 64 concurrent GX pipelines on 2 worker threads.
  std::shared_ptr<ShaderState> shared_vs[4];
  for (int i = 0; i < 4; ++i)
    shared_vs[i] = gfx.CreateShaderFromSource(true, "@vertex fn main() {}");
  if (g_shader_emissions.load() != 4)
    return 1;

  // 2 synchronous Utility pipelines on the video thread.
  auto util_ps = gfx.CreateShaderFromSource(true, "@fragment fn main() {}");
  auto util0 = gfx.CreatePipeline(shared_vs[0], util_ps, false);
  auto util1 = gfx.CreatePipeline(shared_vs[1], util_ps, false);
  if (!util0 || !util1 || util0->id == 0 || util1->id == 0 || util0->is_gx || util1->is_gx)
    return 2;

  std::mutex completed_mu;
  std::vector<std::unique_ptr<Pipeline>> completed;

  auto worker_fn = [&](int start, int end) {
    t_in_async_worker = true;
    for (int i = start; i < end; ++i)
    {
      auto ps = gfx.CreateShaderFromSource(true, "@fragment fn ps_" + std::to_string(i) + "() {}");
      auto p = gfx.CreatePipeline(shared_vs[i % 4], ps, true);
      if (p)
      {
        std::lock_guard<std::mutex> lk(completed_mu);
        completed.push_back(std::move(p));
      }
    }
    // Failed shader translation must return nullptr without emitting.
    auto bad_ps = gfx.CreateShaderFromSource(false, "");
    auto bad_p = gfx.CreatePipeline(shared_vs[0], bad_ps, true);
    if (bad_p != nullptr)
      g_off_thread_stream_writes.fetch_add(100, std::memory_order_relaxed);
  };

  std::thread t0(worker_fn, 0, 32);
  std::thread t1(worker_fn, 32, 64);
  t0.join();
  t1.join();

  if (g_off_thread_stream_writes.load() != 0)
    return 3;
  if (completed.size() != 64 || g_fail_emissions.load() != 2)
    return 4;

  // Video thread drains completed async pipelines and verifies WPL3 bit 1 before emission.
  for (auto& p : completed)
  {
    if (p->deferred_blob.size() != 26 || p->deferred_blob[0] != 0x57504C33u ||
        (p->deferred_blob[6] & 0x2u) == 0)
      return 5;
    gfx.PrepareAsyncPipeline(p.get());
    if (p->id == 0 || !p->deferred_blob.empty())
      return 6;
  }

  // 4 shared VS + 1 util PS + 64 unique GX PS = 69 unique shader emissions (no duplicates).
  if (g_shader_emissions.load() != 69)
    return 7;
  if (g_pipeline_emissions.load() != 64)
    return 8;
  if (g_off_thread_stream_writes.load() != 0)
    return 9;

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
