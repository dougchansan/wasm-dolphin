// Copyright 2026 wasm-dolphin contributors
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const directory = dirname(fileURLToPath(import.meta.url));
let root = directory;
while (!existsSync(join(root, "package.json")) && dirname(root) !== root) root = dirname(root);
assert.ok(existsSync(join(root, "package.json")), "repository root exists");
const assets = join(directory, "native/static-exit-links");
const sourceDirectory = join(root, "vendor/dolphin/Source/Core/Core/PowerPC/CachedInterpreter");

const compiler = process.env.CXX || (process.platform === "win32"
  ? join(process.env.USERPROFILE ?? "", "emsdk/upstream/bin/clang++.exe")
  : "clang++");
const compilerProbe = spawnSync(compiler, ["--version"], { encoding: "utf8", timeout: 10000 });
const pythonCandidates = [process.env.PYTHON, "python3", "python"].filter(Boolean);
const emsdk = process.env.EMSDK || join(process.env.USERPROFILE ?? "", "emsdk");
const emsdkPythonDirectory = join(emsdk, "python");
if (process.platform === "win32" && existsSync(emsdkPythonDirectory)) {
  for (const entry of readdirSync(emsdkPythonDirectory, { withFileTypes: true })) {
    const executable = join(emsdkPythonDirectory, entry.name, "python.exe");
    if (entry.isDirectory() && existsSync(executable)) pythonCandidates.push(executable);
  }
}
const python = pythonCandidates.find((candidate) => {
  const probe = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 10000 });
  return probe.status === 0 && /^Python 3\./.test((probe.stdout + probe.stderr).trim());
});
const nativeSkip = !existsSync(join(sourceDirectory, "CachedInterpreter.cpp"))
  ? "patched Dolphin vendor sources are unavailable; 55 native groups were not run"
  : compilerProbe.status !== 0
    ? "native clang++/CXX toolchain is unavailable; 55 native groups were not run"
    : !python
      ? "existing Python 3/emsdk runtime is unavailable; 55 native groups were not run"
      : false;

test("bit 25 gates 0080-0090 together and both sequence exits honor faults", {
  skip: !existsSync(join(sourceDirectory, "CachedInterpreter.cpp")),
}, async () => {
  const cpp = (await readFile(join(sourceDirectory, "CachedInterpreter.cpp"), "utf8")).replaceAll("\r\n", "\n");
  const flags = [...cpp.matchAll(/^constexpr u32 DOLPHIN_WEB_DISABLE_(\w+)\s*=\s*1u << 25;/gm)].map((m) => m[1]);
  const added = [
    "LARGE_BATCH_GROUPS", "LWZ_SEQUENCES", "WASM_BODY_SHARING", "WASM_FP_ADDRESS_REUSE",
    "WASM_INT_MEM_SELECT", "WASM_XOR_SWAP",
  ];
  assert.deepEqual(flags.sort(), [
    "COMPACT_DISPATCH", "EARLY_BATCH", "FUSED_DISPATCH", "FUSED_INTEGER", "INT_DFORM", "INT_SEQUENCES",
    "WASM_BATCH_GROUPS", "WASM_COMPACT_CR", "WASM_FP_MEM_SELECT", "WASM_SLOT_ARGUMENT", ...added,
  ].sort());
  for (const name of added) assert.ok(cpp.includes('DolphinWebHelperDisabled(DOLPHIN_WEB_DISABLE_' + name + ')'), name);
  assert.match(cpp, /if \(ApplyIntSequence\(ppc_state, seq\)\)\s+end = &seq\.end;/);
  assert.match(cpp, /if \(!ApplyIntSequence\(ppc_state, seq\)\)\s+return 0;\s+return EndBlock<false>/);
});

test("integer RAM selection keeps the six helper imports and the guarded slow exits", {
  skip: !existsSync(join(sourceDirectory, "CachedInterpreter.cpp")),
}, async () => {
  const cpp = (await readFile(join(sourceDirectory, "CachedInterpreter.cpp"), "utf8")).replaceAll("\r\n", "\n");
  const ram = cpp.slice(cpp.indexOf("bool TryEmitSharedIntRam("), cpp.indexOf("void EmitReadU32MaybeDirect("));
  assert.match(ram, /!UseMem2Direct\(layout, size\) \|\| layout\.ram_size_real < size \|\|\s+layout\.exram_base < layout\.ram_base/);
  assert.match(ram, /EmitMem2Offset\(body\);\s+EmitI32Const\(body, layout\.exram_size_real - size\);/);
  assert.match(ram, /EmitIntStoreSlowPath\(body, layout, size, import_index\);\s+else\s+EmitReadSlowCall\(body, import_index\);/);
  for (const [i, width] of [32, 8, 16].entries()) {
    for (const [store, op] of ["Read", "Write"].entries()) {
      const start = cpp.indexOf('void Emit' + op + 'U' + width + 'MaybeDirect(');
      const body = cpp.slice(start, cpp.indexOf("\n}", start));
      const args = 'sizeof(u' + width + '), ' + Boolean(store) + ', ' + (2 * i + store);
      assert.ok(body.includes('TryEmitSharedIntRam(body, layout, ' + args + ')'), op + width);
    }
  }
});

test("bit 25 gates FP address reuse and the slow arm reconstructs the guest EA", {
  skip: !existsSync(join(sourceDirectory, "CachedInterpreter.cpp")),
}, async () => {
  const cpp = (await readFile(join(sourceDirectory, "CachedInterpreter.cpp"), "utf8")).replaceAll("\r\n", "\n");
  assert.match(cpp, /constexpr u32 DOLPHIN_WEB_DISABLE_WASM_FP_ADDRESS_REUSE = 1u << 25;/);
  assert.match(cpp, /s_gpr_rc\.active && s_fp_state_locals\.active && layout\.exram_size_real <= 0x08000000/);
  assert.match(cpp, /!DolphinWebHelperDisabled\(DOLPHIN_WEB_DISABLE_WASM_FP_ADDRESS_REUSE\)\)\s+s_fp_state_locals\.addresses\.Plan/);
  const paths = cpp.slice(cpp.indexOf("void EmitFpRamPaths("), cpp.indexOf("void EmitAlignedFloatFastPathCondition("));
  assert.match(paths, /if \(!reuse\)\s+emit_ea\(\);/);
  assert.match(paths, /layout.ram_size_real - bytes[\s\S]+layout.exram_size_real - bytes[\s\S]+if \(reuse\)\s+emit_ea\(\);\s+slow\(\);/);
});

function checkFpGuards(bytes) {
  const module = new WebAssembly.Module(Uint8Array.from(bytes));
  const memory = new WebAssembly.Memory({ initial: 64, maximum: 64, shared: true });
  const env = { memory };
  for (const { kind, name } of WebAssembly.Module.imports(module)) {
    if (kind === "function") env[name] = () => assert.fail(name);
  }
  const funcs = new WebAssembly.Instance(module, { env }).exports;
  assert.equal(Object.keys(funcs).length, 24);
  for (let i = 0; i < 24; i += 2) {
    const before = funcs[i === 0 ? "f" : "f" + i];
    const after = funcs["f" + (i + 1)];
    for (const edge of [0, 0x1800000, 0x10000000, 0x14000000, 0x20000000, 0x40000000]) {
      for (const delta of [-32768, -8, -4, -1, 0, 1, 4, 32768]) {
        const ea = (0x80000000 + edge + delta) >>> 0;
        const address = (ea + [4, -32768, 0, -2048][Math.floor(i / 6)]) >>> 0;
        const offset = address & 0x3fffffff;
        const width = i >= 12 && i < 18 ? 8 : 4;
        let expected = address;
        if (i % 6 === 0 && (i >= 12 || !(address & 3))) {
          if (offset <= 0x1800000 - width) expected = 0x4000000 + offset;
          else if (offset >= 0x10000000 && offset <= 0x14000000 - width)
            expected = 0x8000000 + offset - 0x10000000;
        }
        assert.equal(before(ea) >>> 0, expected);
        assert.equal(after(ea) >>> 0, expected, "probe " + i + " base " + ea.toString(16));
      }
    }
  }
}

test("actual promoted static-exit links preserve native behavior across all 55 groups", {
  skip: nativeSkip,
  timeout: 600000,
}, async (t) => {
  // Missing new source in an existing vendor checkout is an error, not a reason
  // to silently fall back to private experiment files or skip regression coverage.
  assert.ok(existsSync(join(sourceDirectory, "CachedInterpreterLink.h")), "promoted link header exists");
  const temporaryRoot = resolve(tmpdir());
  const work = mkdtempSync(join(temporaryRoot, "wasm-dolphin-static-links-"));
  try {
    const run = spawnSync(python, [join(assets, "run.py"), "--root", root, "--work", work, "--compiler", compiler], {
      cwd: root, encoding: "utf8", timeout: 570000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, DOLPHIN_STATIC_LINK_TEST_NODE: process.execPath },
    });
    assert.equal(run.status, 0, [run.error?.message, run.stderr, run.stdout].filter(Boolean).join("\n"));
    const result = JSON.parse(await readFile(join(work, "result.json"), "utf8"));
    assert.equal(result.source, sourceDirectory);
    assert.equal(result.passingGroups, 55);
    const gates = JSON.parse(await readFile(join(work, "gates-result.json"), "utf8"));
    checkFpGuards(gates.results.fpModule);
    assert.equal(result.referenceMode, "explicit macro-0 view of actual promoted vendor source");
    assert.notEqual(result.referenceViewSha256, result.candidateViewSha256,
      "original/candidate differential must not compare the enabled source against itself");
    const manifest = JSON.parse(await readFile(join(assets, "cases.json"), "utf8"));
    for (const phase of result.phases) {
      assert.deepEqual([...phase.groups].sort(), [...manifest[phase.phase]].sort());
      for (const name of phase.groups) await t.test(`${phase.phase}: ${name}`, () => {});
    }
    t.diagnostic(`Vendor source ${result.sourceSha256}; header ${result.headerSha256}; reference is the explicit macro-0 view.`);
  } finally {
    assert.equal(dirname(resolve(work)), temporaryRoot, "cleanup stays in the temporary directory");
    assert.ok(basename(work).startsWith("wasm-dolphin-static-links-"));
    rmSync(work, { recursive: true, force: true });
  }
});
