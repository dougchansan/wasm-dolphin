// Keeps in-game saves across refreshes and disc changes.
//
// The core's filesystem lives in memory, so memory card files (GC/) and the
// Wii's internal storage (Wii/) used to vanish with it. This copies those two
// folders to IndexedDB whenever they change, and puts them back before the
// core starts. It runs in the core's worker, where filesystem calls from the
// core's threads arrive one at a time. See docs/saves.md.
// SPDX-License-Identifier: GPL-2.0-or-later

const DB_NAME = "dolphin-saves";
const DB_VERSION = 1;
const FILES = "files";

export const SAVE_ROOTS = ["/dolphin-user/GC", "/dolphin-user/Wii"];
// Scratch space the console itself treats as temporary.
const SKIPPED_DIRS = new Set(["/dolphin-user/Wii/tmp", "/dolphin-user/Wii/import"]);

// The core writes a file in several calls. Copy it only once it has been left
// alone this long, so a half-written save is never stored.
export const SETTLE_MS = 500;
// But don't let one constantly changing file hold the others back forever.
const MAX_HOLD_MS = 5000;
const POLL_MS = 500;
// The core itself waits for a second of quiet before writing a memory card.
const CORE_FLUSH_MS = 1300;

const isGameSave = (path) =>
  /\.(gci|raw)$/i.test(path) && !/\/SRAM\.raw$/i.test(path) ||
  /\/Wii\/title\/0001000[0-7]\/[^/]+\/data\//i.test(path);

export function openSaveDb(idb = globalThis.indexedDB) {
  return new Promise((resolve, reject) => {
    if (!idb) {
      reject(new Error("this browser has no IndexedDB"));
      return;
    }
    const request = idb.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => request.result.createObjectStore(FILES);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve({
        readAll: () => readAll(db),
        apply: (puts, deletes) => apply(db, puts, deletes)
      });
    };
    request.onerror = () => reject(request.error ?? new Error("could not open the save database"));
    request.onblocked = () => reject(new Error("the save database is in use by an older tab"));
  });
}

function readAll(db) {
  return new Promise((resolve, reject) => {
    const files = [];
    const tx = db.transaction(FILES, "readonly");
    tx.objectStore(FILES).openCursor().onsuccess = ({ target }) => {
      const cursor = target.result;
      if (!cursor) return;
      files.push([cursor.key, cursor.value]);
      cursor.continue();
    };
    tx.oncomplete = () => resolve(files);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("could not read the saves"));
  });
}

// One transaction: either every file of a save is stored, or none is.
function apply(db, puts, deletes) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FILES, "readwrite", { durability: "strict" });
    const store = tx.objectStore(FILES);
    for (const [path, bytes] of puts) store.put(bytes, path);
    for (const path of deletes) store.delete(path);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("could not store the saves"));
  });
}

export class SaveStore {
  // fs: the core's Emscripten FS. db: from openSaveDb().
  // onStored(paths): game saves that have just reached the database.
  // onError(message): shown to the player; called once per run of failures.
  constructor({ fs, db, onStored = () => {}, onError = () => {}, now = () => Date.now() }) {
    this.fs = fs;
    this.db = db;
    this.onStored = onStored;
    this.onError = onError;
    this.now = now;
    this.known = new Map(); // path -> stamp of the copy in the database
    this.dirtySince = 0;
    this.writing = null;
    this.failing = false;
    this.timer = 0;
  }

  // Put stored files back. Call before the core starts. If this throws, the
  // caller must not start(): the core would begin with blank saves, and
  // storing those would destroy the real ones.
  async restore() {
    const files = await this.db.readAll();
    for (const [path, bytes] of files) {
      if (!SAVE_ROOTS.some((root) => path.startsWith(`${root}/`)) || path.includes("/../")) continue;
      this.fs.mkdirTree(path.slice(0, path.lastIndexOf("/")));
      this.fs.writeFile(path, bytes);
    }
    // Anything already here before the core starts is what was just restored.
    for (const [path, file] of this.scan()) this.known.set(path, file.stamp);
    return files.length;
  }

  start() {
    this.timer ||= setInterval(() => {
      this.poll().catch((error) => console.warn("[saves]", error));
    }, POLL_MS);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = 0;
  }

  scan() {
    const found = new Map();
    const walk = (dir) => {
      let names;
      try { names = this.fs.readdir(dir); } catch { return; }
      for (const name of names) {
        // Dolphin keeps a deleted save as "<name>.gci.deleted".
        if (name === "." || name === ".." || name.endsWith(".deleted")) continue;
        const path = `${dir}/${name}`;
        const stat = this.fs.stat(path);
        if (this.fs.isDir(stat.mode)) {
          if (!SKIPPED_DIRS.has(path)) walk(path);
        } else if (this.fs.isFile(stat.mode)) {
          const mtime = Number(stat.mtime);
          found.set(path, { stamp: `${mtime}:${stat.size}`, mtime });
        }
      }
    };
    for (const root of SAVE_ROOTS) walk(root);
    return found;
  }

  // Store what has changed and settled. Resolves to true when nothing is left.
  async poll() {
    if (this.writing) await this.writing;
    const found = this.scan();
    const changed = [...found].filter(([path, file]) => this.known.get(path) !== file.stamp);
    const gone = [...this.known.keys()].filter((path) => !found.has(path));
    if (!changed.length && !gone.length) {
      this.dirtySince = 0;
      return true;
    }
    const now = this.now();
    this.dirtySince ||= now;
    const settled = changed.filter(([, file]) => now - file.mtime >= SETTLE_MS);
    if (settled.length < changed.length && now - this.dirtySince < MAX_HOLD_MS) return false;
    if (!changed.length && now - this.dirtySince < SETTLE_MS) return false; // may be mid-rename
    if (!settled.length && !gone.length) return false;

    const puts = settled.map(([path]) => [path, new Uint8Array(this.fs.readFile(path))]);
    this.writing = this.db.apply(puts, gone).then(() => {
      for (const [path, file] of settled) this.known.set(path, file.stamp);
      for (const path of gone) this.known.delete(path);
      this.dirtySince = 0;
      this.failing = false;
      const saves = puts.map(([path]) => path).filter(isGameSave);
      if (saves.length) this.onStored(saves);
      return settled.length === changed.length;
    }, (error) => {
      if (!this.failing) this.onError(`Your save could not be kept: ${error?.message || error}`);
      this.failing = true;
      return false;
    });
    const done = await this.writing;
    this.writing = null;
    return done;
  }

  // Before the core is thrown away: give it time to write the memory card,
  // then store everything. Resolves to false if something was still unsaved.
  async flush({ coreFlushMs = CORE_FLUSH_MS, timeoutMs = 4000 } = {}) {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const deadline = this.now() + timeoutMs;
    await wait(coreFlushMs);
    while (!(await this.poll())) {
      if (this.now() >= deadline) return false;
      await wait(100);
    }
    return true;
  }
}
