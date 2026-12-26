// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Reuse a native test program when nothing that went into it has changed. The
// caller still runs the program every time.
//
// The key is the fully preprocessed source, so every included header counts,
// plus the flags and the toolchain's own description of how it compiles and
// links. Anything unexpected falls back to a plain compile.
// NATIVE_COMPILE_CACHE=0 turns the cache off.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FORMAT = 1;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PREPROCESSED_BYTES = 256 * 1024 * 1024;
const LINK_ENVIRONMENT = ["LIB", "LIBPATH", "LIBRARY_PATH", "LINK", "_LINK_", "CCC_OVERRIDE_OPTIONS"];
const DEFAULT_DIRECTORY = resolve(
  dirname(fileURLToPath(import.meta.url)), "../../build/native-test-cache");

const sha256 = (...parts) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${Buffer.byteLength(part)}:`).update(part);
  return hash.digest("hex");
};

// Takes the arguments of a compile that end in: <source> -o <program>. Returns
// the spawnSync result, with `cache` set to "hit", "miss" or "off".
export function compileCached(compiler, args, options = {}, {
  directory = DEFAULT_DIRECTORY,
  env = process.env,
} = {}) {
  const compile = (extra = []) => spawnSync(compiler, [...extra, ...args], options);
  const [source, output, program] = args.slice(-3);
  if (env.NATIVE_COMPILE_CACHE === "0" || output !== "-o") return { ...compile(), cache: "off" };

  // Tests write generated source to a new temporary directory each run. Keep
  // that name out of assert() messages, or no two runs would ever match.
  const sourceDirectory = dirname(resolve(options.cwd ?? ".", source));
  const mapping = [`-fmacro-prefix-map=${dirname(source)}=.`];
  const flags = args.slice(0, -3);
  const key = () => {
    const toolchain = describeToolchain(compiler, flags, options);
    const text = spawnSync(compiler, [...mapping, ...flags, "-E", "-P", source],
      { ...options, encoding: "buffer", maxBuffer: MAX_PREPROCESSED_BYTES });
    if (!toolchain || text.status !== 0) return null;
    return sha256(JSON.stringify([
      FORMAT, process.platform, toolchain,
      flags.map((flag) => flag.replaceAll(sourceDirectory, ".")),
      LINK_ENVIRONMENT.map((name) => (options.env ?? env)[name] ?? null),
    ]), text.stdout);
  };

  const before = key();
  if (!before) return { ...compile(), cache: "off" };
  const entry = join(directory, `${before}.bin`);
  const stored = readEntry(entry);
  if (stored) {
    writeFileSync(resolve(options.cwd ?? ".", program), stored.program, { mode: 0o755 });
    try { utimesSync(entry, new Date(), new Date()); } catch { /* only delays cleanup */ }
    return { status: 0, signal: null, stdout: stored.stdout, stderr: stored.stderr, cache: "hit" };
  }

  const result = compile(mapping);
  // A source edited while the compiler ran must not be stored under the old key.
  if (result.status === 0 && key() === before) {
    try {
      writeEntry(directory, entry, result, readFileSync(resolve(options.cwd ?? ".", program)));
    } catch { /* an unwritable cache only costs time */ }
  }
  return { ...result, cache: "miss" };
}

// The driver's dry run names the compiler version, target, linker and library
// paths. The binary's size and time catch a rebuild that kept its version.
function describeToolchain(compiler, flags, options) {
  const dryRun = spawnSync(compiler, [...flags, "-###", "-x", "c++", devNull, "-o", "program"],
    { ...options, encoding: "utf8" });
  if (dryRun.status !== 0) return null;
  const installed = /^InstalledDir: (.+)$/m.exec(dryRun.stderr)?.[1].trim();
  const name = /[^\\/]+$/.exec(compiler)[0];
  let binary = null;
  for (const path of [compiler, installed && join(installed, name)]) {
    try {
      const { size, mtimeMs } = statSync(path);
      binary = [size, mtimeMs];
      break;
    } catch { /* a bare name is looked up in the install directory */ }
  }
  if (!binary) return null;
  // The dry run invents a new object file name each time.
  return [binary, dryRun.stderr.replace(/[^"\\/]*-[0-9a-f]+\.o\b/g, "object.o")];
}

// One file per entry, so a rename publishes it whole: a JSON line, then the program.
function readEntry(path) {
  try {
    const bytes = readFileSync(path);
    const split = bytes.indexOf(10);
    const { digest, stdout, stderr } = JSON.parse(bytes.subarray(0, split).toString("utf8"));
    const program = bytes.subarray(split + 1);
    return digest === sha256(program) ? { program, stdout, stderr } : null;
  } catch {
    return null;
  }
}

function writeEntry(directory, path, { stdout, stderr }, program) {
  mkdirSync(directory, { recursive: true });
  const header = JSON.stringify({
    digest: sha256(program), stdout: String(stdout ?? ""), stderr: String(stderr ?? ""),
  });
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, Buffer.concat([Buffer.from(`${header}\n`), program]));
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  for (const name of readdirSync(directory)) {
    if (!/^([0-9a-f]{64}\.bin|[0-9a-f-]{36}\.tmp)$/.test(name)) continue;
    const file = join(directory, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > MAX_AGE_MS) rmSync(file, { force: true });
    } catch { /* another test process removed it */ }
  }
}

// node cached-compile.mjs <compiler> <arguments>, for the Python fixtures.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [compiler, ...args] = process.argv.slice(2);
  const result = compileCached(compiler, args, { encoding: "utf8" });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.error) process.stderr.write(`${result.error.message}\n`);
  process.exitCode = result.status ?? 1;
}
