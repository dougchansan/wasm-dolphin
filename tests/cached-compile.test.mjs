// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { compileCached } from "./native/cached-compile.mjs";

const compiler = process.platform === "win32"
  ? join(process.env.USERPROFILE ?? "", "emsdk/upstream/bin/clang++.exe")
  : "clang++";
const skip = spawnSync(compiler, ["--version"]).status === 0 ? false : "native clang++ is unavailable";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "wasm-dolphin-compile-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const include = join(root, "include"), late = join(root, "late"), directory = join(root, "cache");
  mkdirSync(include);
  mkdirSync(late);
  writeFileSync(join(late, "value.h"), "#define VALUE 1\n");
  let count = 0;
  // Each build uses a new source directory, as the real tests do.
  return {
    include, late, directory,
    build(body = "", { flags = [], env = {} } = {}) {
      const work = join(root, `work-${count++}`);
      mkdirSync(work);
      const source = join(work, "main.cpp"), program = join(work, "main.exe");
      writeFileSync(source, `#include <cassert>\n#include "value.h"\n${body}\nint main() { assert(VALUE); return VALUE; }\n`);
      const result = compileCached(compiler,
        ["-std=c++17", ...flags, "-I", include, "-I", late, source, "-o", program],
        { encoding: "utf8" }, { directory, env });
      return { ...result, exit: existsSync(program) ? spawnSync(program).status : null };
    },
  };
}

test("an unchanged program is reused and still runs", { skip }, (t) => {
  const { build } = fixture(t);
  assert.deepEqual([build(), build()].map(({ cache, exit }) => [cache, exit]), [["miss", 1], ["hit", 1]]);
});

test("a changed or newly shadowing header, source, flag or link setting recompiles", { skip }, (t) => {
  const { build, include, late } = fixture(t);
  const outcome = (...args) => { const { cache, exit } = build(...args); return [cache, exit]; };
  assert.deepEqual(outcome(), ["miss", 1]);
  writeFileSync(join(late, "value.h"), "#define VALUE 2\n");
  assert.deepEqual(outcome(), ["miss", 2]);
  // Nothing already read has changed, but this header now comes first.
  writeFileSync(join(include, "value.h"), "#define VALUE 3\n");
  assert.deepEqual(outcome(), ["miss", 3]);
  assert.deepEqual(outcome("int unused;"), ["miss", 3]);
  assert.deepEqual(outcome("", { flags: ["-O2"] }), ["miss", 3]);
  assert.deepEqual(outcome("", { env: { LIBRARY_PATH: "elsewhere" } }), ["miss", 3]);
  assert.deepEqual(outcome(), ["hit", 3]);
});

test("failed compiles are reported every time and never stored", { skip }, (t) => {
  const { build, directory } = fixture(t);
  for (let run = 0; run < 2; run++) {
    const result = build("not c++");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /error:/);
  }
  assert.equal(existsSync(directory), false);
});

test("warnings are repeated on reuse", { skip }, (t) => {
  const { build } = fixture(t);
  const [first, second] = [0, 1].map(() => build("#warning kept", {}));
  assert.equal(second.cache, "hit");
  assert.match(first.stderr, /kept/);
  assert.equal(second.stderr, first.stderr);
});

test("a damaged entry is recompiled, and the cache can be turned off", { skip }, (t) => {
  const { build, directory } = fixture(t);
  build();
  const [name] = readdirSync(directory);
  const bytes = readFileSync(join(directory, name));
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(join(directory, name), bytes);
  assert.deepEqual([build(), build()].map(({ cache, exit }) => [cache, exit]), [["miss", 1], ["hit", 1]]);
  const off = build("", { env: { NATIVE_COMPILE_CACHE: "0" } });
  assert.deepEqual([off.cache, off.exit], ["off", 1]);
});
