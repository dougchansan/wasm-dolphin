import assert from "node:assert/strict";
import test from "node:test";

import { SETTLE_MS, SaveStore } from "../src/save-store.js";

const GCI = "/dolphin-user/GC/USA/Card A/01-GALE-Melee.gci";
const RKSYS = "/dolphin-user/Wii/title/00010004/524d4345/data/rksys.dat";
const bytes = (...values) => new Uint8Array(values);

// The parts of Emscripten's FS that SaveStore uses. Folders are implied.
class FakeFs {
  files = new Map();
  constructor(clock) { this.clock = clock; }
  mkdirTree() {}
  writeFile(path, data) { this.files.set(path, { data: Uint8Array.from(data), mtime: this.clock.now }); }
  readFile(path) { return this.files.get(path).data.slice(); }
  readdir(dir) {
    const names = new Set();
    for (const path of this.files.keys()) {
      if (path.startsWith(`${dir}/`)) names.add(path.slice(dir.length + 1).split("/")[0]);
    }
    if (!names.size) throw new Error("ENOENT");
    return [".", "..", ...names];
  }
  stat(path) {
    const file = this.files.get(path);
    return file ? { mode: "file", size: file.data.length, mtime: new Date(file.mtime) } : { mode: "dir" };
  }
  isDir(mode) { return mode === "dir"; }
  isFile(mode) { return mode === "file"; }
}

class FakeDb {
  rows = new Map();
  writes = 0;
  fail = null;
  async readAll() { if (this.fail) throw this.fail; return [...this.rows]; }
  async apply(puts, deletes) {
    if (this.fail) throw this.fail;
    this.writes += 1;
    for (const [path, data] of puts) this.rows.set(path, data);
    for (const path of deletes) this.rows.delete(path);
  }
}

function session(db = new FakeDb(), options = {}) {
  const clock = { now: 1_000_000 };
  const fs = new FakeFs(clock);
  const store = new SaveStore({ fs, db, now: () => clock.now, ...options });
  return { clock, fs, db, store };
}

test("a save comes back in the next session, and an unchanged one is not rewritten", async () => {
  const stored = [];
  const first = session(undefined, { onStored: (paths) => stored.push(...paths) });
  await first.store.restore();
  first.fs.writeFile(GCI, bytes(1, 2, 3));
  first.fs.writeFile(RKSYS, bytes(4));
  first.clock.now += SETTLE_MS;
  assert.equal(await first.store.poll(), true);
  assert.deepEqual(stored.sort(), [GCI, RKSYS].sort());

  const second = session(first.db);
  assert.equal(await second.store.restore(), 2);
  assert.deepEqual(second.fs.readFile(GCI), bytes(1, 2, 3));
  assert.equal(await second.store.poll(), true);
  assert.equal(first.db.writes, 1);
});

test("a save still being written is not stored until it settles", async () => {
  const { clock, fs, db, store } = session();
  await store.restore();
  fs.writeFile(GCI, bytes(1));
  clock.now += SETTLE_MS - 1;
  fs.writeFile(GCI, bytes(1, 2));
  clock.now += SETTLE_MS - 1;
  assert.equal(await store.poll(), false);
  assert.equal(db.writes, 0);
  clock.now += 1;
  assert.equal(await store.poll(), true);
  assert.deepEqual(db.rows.get(GCI), bytes(1, 2));
});

test("one file that never settles does not hold back the others forever", async () => {
  const { clock, fs, db, store } = session();
  await store.restore();
  fs.writeFile(GCI, bytes(1));
  for (let i = 0; i < 20; i++) {
    fs.writeFile("/dolphin-user/Wii/busy.log", bytes(i));
    clock.now += 400;
    await store.poll();
  }
  assert.deepEqual(db.rows.get(GCI), bytes(1));
  assert.equal(db.rows.has("/dolphin-user/Wii/busy.log"), false);
});

test("a save deleted in the game is deleted here, but another tab's save is not", async () => {
  const { clock, fs, db, store } = session();
  await store.restore();
  fs.writeFile(GCI, bytes(1));
  clock.now += SETTLE_MS;
  await store.poll();
  db.rows.set(RKSYS, bytes(9)); // stored by another tab
  fs.files.set(`${GCI}.deleted`, fs.files.get(GCI)); // how Dolphin deletes
  fs.files.delete(GCI);
  await store.poll();
  clock.now += SETTLE_MS;
  assert.equal(await store.poll(), true);
  assert.deepEqual([...db.rows.keys()], [RKSYS]);
});

test("temporary Wii files are ignored", async () => {
  const { clock, fs, db, store } = session();
  await store.restore();
  fs.writeFile("/dolphin-user/Wii/tmp/scratch", bytes(1));
  clock.now += SETTLE_MS;
  assert.equal(await store.poll(), true);
  assert.equal(db.writes, 0);
});

test("a failed write is reported once and tried again", async () => {
  const errors = [];
  const { clock, fs, db, store } = session(undefined, { onError: (message) => errors.push(message) });
  await store.restore();
  fs.writeFile(GCI, bytes(1));
  clock.now += SETTLE_MS;
  db.fail = new Error("disk full");
  assert.equal(await store.poll(), false);
  assert.equal(await store.poll(), false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /disk full/);
  db.fail = null;
  assert.equal(await store.poll(), true);
  assert.deepEqual(db.rows.get(GCI), bytes(1));
});

test("unreadable saves stop the session from starting, so they can't be overwritten", async () => {
  const db = new FakeDb();
  db.fail = new Error("disk error");
  await assert.rejects(session(db).store.restore(), /disk error/);
});

test("flush waits for a late write and gives up in time", async () => {
  const db = new FakeDb();
  const fs = new FakeFs({ get now() { return Date.now(); } });
  const store = new SaveStore({ fs, db });
  await store.restore();
  setTimeout(() => fs.writeFile(GCI, bytes(7)), 10); // the core's own delayed write
  assert.equal(await store.flush({ coreFlushMs: 50, timeoutMs: 3000 }), true);
  assert.deepEqual(db.rows.get(GCI), bytes(7));
  db.fail = new Error("disk full");
  fs.writeFile(GCI, bytes(8));
  assert.equal(await store.flush({ coreFlushMs: 1, timeoutMs: 700 }), false);
});
