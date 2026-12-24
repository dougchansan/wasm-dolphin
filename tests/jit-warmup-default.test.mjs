// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from "node:assert/strict";
import test from "node:test";

import { requestedPpcWasmJitWarmupFrames } from "../src/core-host.js";

function warmup(search, backend) {
  const previous = globalThis.window;
  globalThis.window = { location: { search } };
  try {
    return requestedPpcWasmJitWarmupFrames(backend);
  } finally {
    globalThis.window = previous;
  }
}

test("the hardware renderer engages the JIT early by default", () => {
  assert.equal(warmup("", "WebGPU-Real"), 60);
  assert.equal(warmup("?jitwarmup=700", "WebGPU-Real"), 700);
  assert.equal(warmup("?forcejit=1", "WebGPU-Real"), 60);
});

test("other renderers keep their longer warmup", () => {
  assert.equal(warmup("", "Software Renderer"), 3600);
  assert.equal(warmup("?forcejit=1", "Software Renderer"), 700);
  assert.equal(warmup("", "OGL"), 5000);
  assert.equal(warmup("?jitwarmup=60", "OGL"), 5000);
});
