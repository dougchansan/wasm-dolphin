// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function resolveEmxx() {
  const candidates = [
    process.env.EMXX,
    process.platform === "win32"
      ? join(process.env.USERPROFILE ?? "", "emsdk", "upstream", "emscripten", "em++.bat")
      : null,
    "em++",
  ].filter(Boolean);
  for (const candidate of candidates) {
    const isWinBat = process.platform === "win32" && /\.bat$/i.test(candidate);
    if (candidate.includes("/") || candidate.includes("\\")) {
      if (!existsSync(candidate)) continue;
    }
    const probe = isWinBat
      ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", candidate, "--version"], { encoding: "utf8" })
      : spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const compiler = resolveNativeCompiler();
const emxx = resolveEmxx();

test("WASM SIMD128 texture hash patch preserves sparse sampling and dispatches under __wasm_simd128__", async () => {
  const patch = await readFile(new URL(
    "../patches/dolphin-wasm/snapshot/0092-common-wasm-simd128-texture-hash.patch",
    import.meta.url
  ), "utf8");

  assert.match(patch, /#elif defined\(__wasm_simd128__\)\r?\n\+#include <wasm_simd128\.h>/);
  assert.match(patch, /static u64 GetHash64_WasmSimd128\(const u8\* src, u32 len, u32 samples\)/);
  assert.match(patch, /if \(samples != 0 && \(len \/ 8\) > samples\)\r?\n\+\s*return GetMurmurHash3\(src, len, samples\);/);
  assert.match(patch, /wasm_v128_load\(p \+ 48\)/);
  assert.match(patch, /if \(len >= 1024\)\r?\n\+\s*return GetHash64_WasmSimd128Wide\(src, len\);/);
  assert.match(patch, /#if defined\(__wasm_simd128__\)\r?\n\+\s*s_texture_hash_func = &GetHash64_WasmSimd128;/);

  const hashCppPath = join(root, "vendor", "dolphin", "Source", "Core", "Common", "Hash.cpp");
  if (existsSync(hashCppPath)) {
    const hashCpp = await readFile(hashCppPath, "utf8");
    assert.match(hashCpp, /#include <wasm_simd128\.h>/);
    assert.match(hashCpp, /s_texture_hash_func = &GetHash64_WasmSimd128;/);
  }
});

test("WASM SIMD128 hash mixing algorithm handles all tail lengths, single-bit flips, and sparse sampling", {
  skip: !compiler,
}, () => {
  const directory = mkdtempSync(join(tmpdir(), "wasm-simd128-hash-ref-"));
  const source = join(directory, "main.cpp");
  const executable = join(directory, process.platform === "win32" ? "test.exe" : "test");
  writeFileSync(source, String.raw`
#include <array>
#include <bit>
#include <cstdint>
#include <cstring>
#include <unordered_set>
#include <vector>

using u8 = uint8_t;
using u32 = uint32_t;
using u64 = uint64_t;

// Exact scalar reference of the 4-way 128-bit lane math in GetHash64_WasmSimd128.
struct Lane4 { std::array<u32, 4> w; };

static inline Lane4 Load128(const u8* p)
{
  Lane4 r{};
  std::memcpy(r.w.data(), p, 16);
  return r;
}

static inline Lane4 Step(Lane4 acc, Lane4 v, u32 prime)
{
  for (int i = 0; i < 4; ++i)
  {
    acc.w[i] = (acc.w[i] ^ v.w[i]) * prime;
    acc.w[i] ^= acc.w[i] >> 13;
  }
  return acc;
}

static inline u64 Lane64(const Lane4& a, int idx)
{
  return static_cast<u64>(a.w[idx * 2]) | (static_cast<u64>(a.w[idx * 2 + 1]) << 32);
}

static inline u64 MixHash64Final(u64 k)
{
  k ^= k >> 33;
  k *= 0xff51afd7ed558ccdu;
  k ^= k >> 33;
  k *= 0xc4ceb9fe1a85ec53u;
  k ^= k >> 33;
  return k;
}

static u64 RefHash(const u8* src, u32 len)
{
  constexpr u32 prime1 = 0x9e3779b1u;
  constexpr u32 prime2 = 0x85ebca77u;
  Lane4 acc0{{0x9e3779b1u ^ len, 0x85ebca77u, 0xc2b2ae3du, 0x27d4eb2fu}};
  Lane4 acc1{{0x165667b1u, 0xd6e8feb9u, 0xa5a3564fu, 0x7f4a7c15u}};
  Lane4 acc2{{0x632be59bu, 0xb492b66fu, 0x94d049bbu, 0xbf58476du}};
  Lane4 acc3{{0x517cc1b7u, 0x2545f491u, 0x3c6ef373u, 0xbb67ae85u}};

  const u8* p = src;
  const u8* const end64 = src + (len & ~63u);
  while (p < end64)
  {
    acc0 = Step(acc0, Load128(p + 0), prime1);
    acc1 = Step(acc1, Load128(p + 16), prime1);
    acc2 = Step(acc2, Load128(p + 32), prime1);
    acc3 = Step(acc3, Load128(p + 48), prime1);
    p += 64;
  }
  const u8* const end16 = src + (len & ~15u);
  while (p < end16)
  {
    acc0 = Step(acc0, Load128(p), prime2);
    p += 16;
  }

  u64 h1 = static_cast<u64>(len) * 0x9e3779b185ebca87u;
  u64 h2 = 0xc2b2ae3d27d4eb4fu ^ static_cast<u64>(len);
  const auto mix_lane = [&](u64 lane_val, u64 key) {
    h1 = MixHash64Final(h1 ^ (lane_val * key));
    h2 = std::rotl(h2 + h1, 27) * 0x9e3779b185ebca87u;
  };
  mix_lane(Lane64(acc0, 0), 0x9e3779b185ebca87u);
  mix_lane(Lane64(acc0, 1), 0xc2b2ae3d27d4eb4fu);
  mix_lane(Lane64(acc1, 0), 0x165667b19e3779f9u);
  mix_lane(Lane64(acc1, 1), 0x85ebca77c2b2ae63u);
  mix_lane(Lane64(acc2, 0), 0x27d4eb2f165667c5u);
  mix_lane(Lane64(acc2, 1), 0xd6e8feb86659fd93u);
  mix_lane(Lane64(acc3, 0), 0xa5a3564e27f8862du);
  mix_lane(Lane64(acc3, 1), 0xbf58476d1ce4e5b9u);

  const u32 rem = static_cast<u32>((src + len) - p);
  if (rem > 0)
  {
    u64 t0 = 0, t1 = 0;
    if (rem >= 8)
    {
      std::memcpy(&t0, p, 8);
      if (rem > 8)
        std::memcpy(&t1, p + 8, rem - 8);
    }
    else
    {
      std::memcpy(&t0, p, rem);
    }
    mix_lane(t0, 0x94d049bb133111ebu);
    if (rem > 8)
      mix_lane(t1, 0x369dea0f31a53f85u);
  }
  return MixHash64Final(h1 ^ h2);
}

int main()
{
  // Distinct hashes across lengths 0..160 of zero-filled buffers.
  std::unordered_set<u64> zero_hashes;
  std::vector<u8> zeros(160, 0);
  for (u32 len = 0; len <= 160; ++len)
  {
    const u64 h = RefHash(zeros.data(), len);
    if (h != RefHash(zeros.data(), len)) return 1;
    if (!zero_hashes.insert(h).second) return 2;
  }

  // Every byte position (64B main loop, 16B mid loop, 1..15B tail) changes the hash.
  std::vector<u8> buf(143);
  for (size_t i = 0; i < buf.size(); ++i) buf[i] = static_cast<u8>((i * 37u + 11u) & 0xffu);
  const u64 base = RefHash(buf.data(), static_cast<u32>(buf.size()));
  for (size_t i = 0; i < buf.size(); ++i)
  {
    buf[i] ^= 0x01u;
    if (RefHash(buf.data(), static_cast<u32>(buf.size())) == base) return 3;
    buf[i] ^= 0x01u;
  }
  return 0;
}
`);
  try {
    const compile = compileCached(compiler, ["-std=c++20", "-O2", source, "-o", executable], {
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

test("actual wasm32-simd128 GetHash64_WasmSimd128 executes in V8 across all tail lengths", {
  skip: !emxx || !existsSync(join(root, "vendor", "dolphin", "Source", "Core", "Common", "Hash.cpp")),
}, async () => {
  const hashSrc = await readFile(join(root, "vendor", "dolphin", "Source", "Core", "Common", "Hash.cpp"), "utf8");
  const start = hashSrc.lastIndexOf("#elif defined(__wasm_simd128__)");
  const end = hashSrc.indexOf("#endif", start);
  assert.ok(start > 0 && end > start, "Expected GetHash64_WasmSimd128 section in Hash.cpp");
  const body = hashSrc.slice(start + "#elif defined(__wasm_simd128__)".length, end);

  const directory = mkdtempSync(join(tmpdir(), "wasm-simd128-hash-v8-"));
  const source = join(directory, "hash_v8.cpp");
  const wasmOut = join(directory, "hash_v8.wasm");
  writeFileSync(source, `
#include <bit>
#include <cstdint>
#include <cstring>
#include <wasm_simd128.h>

using u8 = uint8_t;
using u32 = uint32_t;
using u64 = uint64_t;

static u32 g_murmur_calls = 0;
static u64 GetMurmurHash3(const u8*, u32 len, u32 samples)
{
  ++g_murmur_calls;
  return (static_cast<u64>(len) << 32) | static_cast<u64>(samples);
}

${body}

static u8 g_buf[4096];

extern "C" {
u8* get_buf() { return g_buf; }
u32 get_murmur_calls() { return g_murmur_calls; }
u64 run_hash(u32 len, u32 samples) { return GetHash64_WasmSimd128(g_buf, len, samples); }
}
`);
  try {
    const args = [
      "-std=c++20", "-O3", "-msimd128", "-Wl,--no-entry",
      "-Wl,--export=get_buf", "-Wl,--export=get_murmur_calls", "-Wl,--export=run_hash",
      "--no-standard-libraries", source, "-o", wasmOut,
    ];
    const compile = process.platform === "win32" && /\.bat$/i.test(emxx)
      ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", emxx, ...args], { encoding: "utf8" })
      : spawnSync(emxx, args, { encoding: "utf8" });
    assert.equal(compile.status, 0, compile.stderr || compile.stdout);

    const wasmBytes = readFileSync(wasmOut);
    const { instance } = await WebAssembly.instantiate(wasmBytes, {});
    const { memory, get_buf, get_murmur_calls, run_hash } = instance.exports;
    const ptr = get_buf();
    const mem = new Uint8Array(memory.buffer, ptr, 4096);

    // Determinism + uniqueness across lengths 0..160
    const seen = new Set();
    mem.fill(0);
    for (let len = 0; len <= 160; len += 1) {
      const h = run_hash(len, 0);
      assert.equal(h, run_hash(len, 0));
      assert.equal(seen.has(h), false, `collision at length ${len}`);
      seen.add(h);
    }

    // Single-bit flip sensitivity across 64B loop, 16B loop, and 1..15B tail (len=143)
    for (let i = 0; i < 143; i += 1) mem[i] = (i * 37 + 11) & 0xff;
    const base = run_hash(143, 0);
    for (let i = 0; i < 143; i += 1) {
      mem[i] ^= 1;
      assert.notEqual(run_hash(143, 0), base, `bit flip at byte ${i} did not change hash`);
      mem[i] ^= 1;
    }

    // Long buffers take the eight-lane loop: 128B blocks, 16B blocks and the tail
    // each change the hash, and so do the length and the order of two blocks.
    for (let i = 0; i < 4096; i += 1) mem[i] = (i * 37 + (i >> 7) * 11 + 5) & 0xff;
    const wide = run_hash(2015, 0);
    for (let i = 0; i < 2015; i += 1) {
      mem[i] ^= 1;
      assert.notEqual(run_hash(2015, 0), wide, `bit flip at byte ${i} did not change the long hash`);
      mem[i] ^= 1;
    }
    const longHashes = new Set();
    for (let len = 1000; len <= 1300; len += 1) longHashes.add(run_hash(len, 0));
    assert.equal(longHashes.size, 301);
    const first = mem.slice(0, 128);
    mem.copyWithin(0, 128, 256);
    mem.set(first, 128);
    assert.notEqual(run_hash(2015, 0), wide);
    // Clearing a frame-sized run of zeros still depends on its length.
    mem.fill(0);
    assert.notEqual(run_hash(2048, 0), run_hash(4096, 0));

    // Sparse sampling delegates to GetMurmurHash3 when (len / 8) > samples
    assert.equal(get_murmur_calls(), 0);
    const sampled = run_hash(256, 8);
    assert.equal(get_murmur_calls(), 1);
    assert.equal(sampled, (256n << 32n) | 8n);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
