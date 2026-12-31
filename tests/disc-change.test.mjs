import assert from "node:assert/strict";
import test from "node:test";

import { EmulatorHost } from "../src/core-host.js";
import { UpstreamWorkerAdapter } from "../src/upstream-worker-adapter.js";
import { WiimoteHidBridge } from "../src/wiimote-hid.js";

// Opening a second disc used to boot it inside the running core, which froze.
// Every disc now gets its own worker, core and canvas.

class FakeCanvas {
  static live = null;
  constructor() {
    this.width = 640;
    this.height = 480;
    this.transferred = false;
    FakeCanvas.live ??= this;
  }
  cloneNode() { return new FakeCanvas(); }
  replaceWith(next) { if (FakeCanvas.live === this) FakeCanvas.live = next; }
  getContext() { return {}; }
  transferControlToOffscreen() {
    if (this.transferred) throw new Error("already transferred");
    this.transferred = true;
    return {};
  }
}

class FakeWorker extends EventTarget {
  static all = [];
  static holdMounts = false;
  static holdFlush = false;
  constructor() {
    super();
    this.types = [];
    this.terminated = false;
    FakeWorker.all.push(this);
  }
  postMessage({ id, type, payload }) {
    this.types.push(type);
    if (type === "load") this.load = payload;
    if (type === "flushSaves" && this.terminated) throw new Error("flushed after the core ended");
    if (id === undefined || (type === "flushSaves" && FakeWorker.holdFlush) || (type === "mountFile" && FakeWorker.holdMounts)) return;
    queueMicrotask(() => this.reply({ id, ok: true, saved: true, title: payload?.file?.name }));
  }
  reply(data) {
    const event = new Event("message");
    event.data = data;
    this.dispatchEvent(event);
  }
  terminate() { this.terminated = true; }
}

function setup(t, search = "") {
  const saved = {};
  const globals = {
    window: { location: { search, href: `http://127.0.0.1/${search}` } },
    document: { createElement: () => new FakeCanvas() },
    Worker: FakeWorker,
    fetch: async () => ({ ok: true })
  };
  for (const [name, value] of Object.entries(globals)) {
    saved[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  t.mock.method(console, "log", () => {});
  t.after(() => {
    for (const [name, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  FakeWorker.all = [];
  FakeWorker.holdMounts = false;
  FakeWorker.holdFlush = false;
  FakeCanvas.live = null;
  const statuses = [];
  const host = new EmulatorHost({ canvas: new FakeCanvas(), onStatus: (s) => statuses.push(s) });
  return { host, statuses };
}

const disc = (name) => ({ name, size: 1 });

test("a second disc gets a new worker and canvas, and the old core is ended", async (t) => {
  const { host } = setup(t);
  const firstCanvas = host.canvas;
  assert.equal(await host.releaseCore(), false, "nothing to replace before the first disc");
  assert.equal((await host.mountFile(disc("one"))).name, "one");
  assert.equal(host.canvas, firstCanvas, "the first disc uses the page's own canvas");

  assert.equal((await host.mountFile(disc("two"))).name, "two");
  const [first, second] = FakeWorker.all;
  assert.equal(FakeWorker.all.length, 2);
  assert.equal(first.terminated, true);
  assert.equal(second.terminated, false);
  assert.equal(first.types.filter((type) => type === "mountFile").length, 1);
  assert.equal(second.types.filter((type) => type === "mountFile").length, 1);
  assert.notEqual(host.canvas, firstCanvas);
  assert.equal(FakeCanvas.live, host.canvas, "the page shows the new canvas");
  assert.equal(host.canvas.transferred, true);
  assert.equal(host.mode, "dolphin");
});

test("opening a disc while another is loading leaves only the newest running", async (t) => {
  const { host, statuses } = setup(t);
  FakeWorker.holdMounts = true;
  const slow = host.mountFile(disc("slow"));
  while (!FakeWorker.all[0]?.types.includes("mountFile")) await new Promise(setImmediate);
  FakeWorker.holdMounts = false;
  const next = await host.mountFile(disc("next"));
  assert.equal(await slow, null);
  assert.equal(next.name, "next");
  assert.equal(host.mode, "dolphin");
  assert.equal(host.game.name, "next");
  assert.equal(FakeWorker.all[0].terminated, true);
  assert.ok(!statuses.some((s) => /fallback|disc was changed/i.test(s)), statuses.join("\n"));
});

test("one game's renderer choice does not carry over to the next disc", async (t) => {
  const { host } = setup(t);
  const initial = host.videoBackend;
  const other = initial === "WebGPU-Real" ? "Software Renderer" : "WebGPU-Real";
  assert.equal(host.applyVideoBackend(other), true);
  await host.mountFile(disc("one"));
  assert.equal(host.applyVideoBackend(initial), false, "fixed while a core is running");
  await host.releaseCore();
  assert.equal(host.videoBackend, initial);
  await host.mountFile(disc("two"));
  assert.deepEqual(FakeWorker.all.map((w) => w.load.videoBackend), [other, initial]);
});

test("saves are stored before the old core is ended", async (t) => {
  const { host, statuses } = setup(t);
  await host.mountFile(disc("one"));
  await host.mountFile(disc("two"));
  assert.equal(FakeWorker.all[0].types.at(-1), "flushSaves");
  assert.equal(FakeWorker.all[0].terminated, true);
  assert.ok(!statuses.includes("The last save may not have been kept"));
});

test("a core that never answers can't block a disc change", async (t) => {
  const { host } = setup(t);
  await host.mountFile(disc("one"));
  FakeWorker.holdFlush = true;
  assert.equal(await host.adapter.flushSaves(20), false);
});

test("nosaves=1 reaches the core and skips the wait", async (t) => {
  const { host } = setup(t, "?nosaves=1");
  await host.mountFile(disc("one"));
  await host.mountFile(disc("two"));
  assert.equal(FakeWorker.all[1].load.noSaves, true);
  assert.ok(!FakeWorker.all[0].types.includes("flushSaves"));
});

test("disposing a core rejects waiting requests and ignores its late messages", async (t) => {
  setup(t);
  const adapter = new UpstreamWorkerAdapter();
  await adapter.load();
  const worker = adapter.worker;
  FakeWorker.holdMounts = true;
  const waiting = adapter.request("mountFile", {});
  adapter.dispose();
  await assert.rejects(waiting, /disc was changed/);
  let closed = false;
  worker.reply({ type: "detachedWgpuFrame", bitmap: { close() { closed = true; } } });
  assert.equal(closed, true);
  assert.equal(adapter.detachedGpuFramesReceived, 0);
  await assert.rejects(adapter.load(), /disc was changed/);
  assert.equal(FakeWorker.all.length, 1, "a disposed adapter must not start a worker");
});

test("real Wii Remotes are attached again to the new core", () => {
  const calls = [];
  const host = { wiimoteHid: (op, slot) => { calls.push([op, slot]); return true; } };
  const bridge = new WiimoteHidBridge(host);
  bridge.entries.set({}, { slot: 0, attachedInCore: false });
  bridge.syncCore();
  bridge.syncCore();
  assert.deepEqual(calls, [["attach", 0]]);
  host.onCoreReleased();
  bridge.syncCore();
  assert.deepEqual(calls, [["attach", 0], ["attach", 0]]);
});
