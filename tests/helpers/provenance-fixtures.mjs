import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  fileRecord,
  gitBlobSha,
  patchSeriesDigest,
  sha256Bytes
} from "../../tools/dolphin-provenance.mjs";

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function gitBuffer(cwd, ...args) {
  return execFileSync("git", args, { cwd });
}

export function initializeRepository(directory) {
  mkdirSync(directory, { recursive: true });
  git(directory, "init", "--quiet");
  // Starting git is most of what these tests cost, about 50 ms a time on
  // Windows, so write the settings in one go.
  appendFileSync(join(directory, ".git/config"), [
    "[user]",
    "\temail = provenance-test@example.invalid",
    "\tname = Provenance Test",
    "[core]",
    "\tautocrlf = false",
    ""
  ].join("\n"));
}

export function commitFile(directory, name, contents, message) {
  writeFileSync(join(directory, name), contents);
  git(directory, "add", name);
  git(directory, "commit", "--quiet", "-m", message);
  return git(directory, "rev-parse", "HEAD");
}

export function writeMinimalLock(root, { repository, commit }) {
  const patchPath = "patches/dolphin-wasm/test.patch";
  const absolutePatch = join(root, patchPath);
  mkdirSync(dirname(absolutePatch), { recursive: true });
  writeFileSync(absolutePatch, "diff --git a/a b/a\n");
  const patch = {
    order: 1,
    cwd: ".",
    path: patchPath,
    hashMode: "lf-normalized",
    ...fileRecord(patchPath, root, "lf-normalized")
  };
  const lock = {
    schemaVersion: 1,
    upstream: { repository, commit },
    repositories: { ".": { commit } },
    patches: [patch]
  };
  lock.patchSeriesSha256 = patchSeriesDigest(lock.patches);
  mkdirSync(join(root, "provenance"), { recursive: true });
  writeFileSync(join(root, "provenance/dolphin-source.lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  const snapshot = {
    schemaVersion: 1,
    normalization: "git-blob-lf",
    root: {
      baseCommit: commit,
      resultTree: git(repository, "rev-parse", `${commit}^{tree}`),
      changedPathCount: 0,
      records: []
    },
    submodules: []
  };
  snapshot.contentSha256 = sha256Bytes(JSON.stringify({
    root: snapshot.root,
    submodules: snapshot.submodules
  }));
  writeFileSync(
    join(root, "provenance/dolphin-vendor-snapshot-v1.json"),
    `${JSON.stringify(snapshot, null, 2)}\n`
  );
}

// Records for staged paths, given as [path, status] pairs in sorted order. Git
// supplies the modes, base blobs and contents, so they don't rest on the code
// under test.
export function stagedRecords(directory, baseCommit, entries) {
  const paths = entries.map(([path]) => path);
  const index = blobEntries(git(directory, "ls-files", "--stage", "--", ...paths),
    /^(\d{6}) ([0-9a-f]{40}) \d\t(.+)$/);
  const base = blobEntries(git(directory, "ls-tree", baseCommit, "--", ...paths),
    /^(\d{6}) blob ([0-9a-f]{40})\t(.+)$/);
  return entries.map(([path, status]) => {
    const staged = index.get(path);
    assert.ok(staged, `expected staged entry for ${path}`);
    const bytes = gitBuffer(directory, "cat-file", "blob", staged.blob);
    return {
      path,
      status,
      mode: staged.mode,
      baseBlob: base.get(path)?.blob ?? null,
      resultBlob: gitBlobSha(bytes),
      size: bytes.length,
      sha256: sha256Bytes(bytes)
    };
  });
}

function blobEntries(output, pattern) {
  return new Map(output.split("\n").filter(Boolean).map((line) => {
    const match = line.match(pattern);
    assert.ok(match, `expected a blob entry, got ${line}`);
    return [match[3], { mode: match[1], blob: match[2] }];
  }));
}

export function snapshotDigest(snapshot) {
  return sha256Bytes(JSON.stringify({ root: snapshot.root, submodules: snapshot.submodules }));
}

export function createLockedPatchFixture() {
  const root = mkdtempSync(join(tmpdir(), "dolphin-apply-"));
  const dolphin = join(root, "vendor/dolphin");
  const submodule = join(dolphin, "deps/sub");
  initializeRepository(dolphin);
  initializeRepository(submodule);
  const submoduleBase = commitFile(submodule, "sub.txt", "sub base\n", "sub base");

  writeFileSync(join(dolphin, ".gitignore"), "");
  writeFileSync(join(dolphin, "root.txt"), "root base\n");
  git(dolphin, "add", ".gitignore", "root.txt");
  git(dolphin, "update-index", "--add", "--cacheinfo", `160000,${submoduleBase},deps/sub`);
  git(dolphin, "commit", "--quiet", "-m", "root base");
  const rootBase = git(dolphin, "rev-parse", "HEAD");

  writeSnapshotFiles({ dolphin, submodule });
  git(submodule, "add", "sub.txt");
  const submoduleRecords = stagedRecords(submodule, submoduleBase, [["sub.txt", "M"]]);
  const submoduleTree = git(submodule, "write-tree");
  const submodulePatch = execFileSync(
    "git",
    ["diff", "--cached", "--binary", submoduleBase],
    { cwd: submodule, encoding: "utf8" }
  );
  git(submodule, "reset", "--hard", "--quiet", submoduleBase);

  git(dolphin, "add", "root.txt", "added.txt");
  const rootRecords = stagedRecords(dolphin, rootBase, [["added.txt", "A"], ["root.txt", "M"]]);
  const rootTree = git(dolphin, "write-tree");
  const rootPatch = execFileSync(
    "git",
    ["diff", "--cached", "--binary", rootBase],
    { cwd: dolphin, encoding: "utf8" }
  );
  git(dolphin, "reset", "--hard", "--quiet", rootBase);

  const rootPatchPath = "patches/dolphin-wasm/snapshot/root.patch";
  const submodulePatchPath = "patches/dolphin-wasm/submodules/sub.patch";
  mkdirSync(dirname(join(root, rootPatchPath)), { recursive: true });
  mkdirSync(dirname(join(root, submodulePatchPath)), { recursive: true });
  writeFileSync(join(root, rootPatchPath), rootPatch);
  writeFileSync(join(root, submodulePatchPath), submodulePatch);
  const patches = [
    {
      order: 1,
      cwd: ".",
      hashMode: "lf-normalized",
      ...fileRecord(rootPatchPath, root, "lf-normalized")
    },
    {
      order: 2,
      cwd: "deps/sub",
      hashMode: "lf-normalized",
      ...fileRecord(submodulePatchPath, root, "lf-normalized")
    }
  ];
  const lock = {
    schemaVersion: 1,
    upstream: { repository: dolphin, commit: rootBase },
    repositories: {
      ".": { commit: rootBase },
      "deps/sub": { commit: submoduleBase }
    },
    patches,
    patchSeriesSha256: patchSeriesDigest(patches)
  };
  const snapshot = {
    schemaVersion: 1,
    normalization: "git-blob-lf",
    root: {
      baseCommit: rootBase,
      resultTree: rootTree,
      changedPathCount: rootRecords.length,
      records: rootRecords
    },
    submodules: [{
      cwd: "deps/sub",
      baseCommit: submoduleBase,
      resultTree: submoduleTree,
      records: submoduleRecords
    }]
  };
  snapshot.contentSha256 = snapshotDigest(snapshot);
  mkdirSync(join(root, "provenance"), { recursive: true });
  writeFileSync(join(root, "provenance/dolphin-source.lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  writeFileSync(
    join(root, "provenance/dolphin-vendor-snapshot-v1.json"),
    `${JSON.stringify(snapshot, null, 2)}\n`
  );
  return { root, dolphin, submodule, snapshot };
}

// Leaves the files as the locked patches do, without running them.
export function writeSnapshotFiles({ dolphin, submodule }) {
  writeFileSync(join(dolphin, "root.txt"), "root snapshot\n");
  writeFileSync(join(dolphin, "added.txt"), "added snapshot\n");
  writeFileSync(join(submodule, "sub.txt"), "sub snapshot\n");
}

export function createDependentLockedPatchFixture() {
  const root = mkdtempSync(join(tmpdir(), "dolphin-dependent-apply-"));
  const dolphin = join(root, "vendor/dolphin");
  initializeRepository(dolphin);
  const baseCommit = commitFile(dolphin, "chain.txt", "base\n", "base");

  writeFileSync(join(dolphin, "chain.txt"), "base\nfirst\n");
  const firstPatch = execFileSync(
    "git",
    ["diff", "--binary", baseCommit, "--", "chain.txt"],
    { cwd: dolphin, encoding: "utf8" }
  );
  git(dolphin, "add", "chain.txt");

  writeFileSync(join(dolphin, "chain.txt"), "base\nfirst\nsecond\n");
  const secondPatch = execFileSync(
    "git",
    ["diff", "--binary", "--", "chain.txt"],
    { cwd: dolphin, encoding: "utf8" }
  );
  git(dolphin, "add", "chain.txt");
  const records = stagedRecords(dolphin, baseCommit, [["chain.txt", "M"]]);
  const resultTree = git(dolphin, "write-tree");
  git(dolphin, "reset", "--hard", "--quiet", baseCommit);

  const firstPatchPath = "patches/dolphin-wasm/dependent/01-first.patch";
  const secondPatchPath = "patches/dolphin-wasm/dependent/02-second.patch";
  mkdirSync(dirname(join(root, firstPatchPath)), { recursive: true });
  writeFileSync(join(root, firstPatchPath), firstPatch);
  writeFileSync(join(root, secondPatchPath), secondPatch);
  const patches = [firstPatchPath, secondPatchPath].map((path, index) => ({
    order: index + 1,
    cwd: ".",
    hashMode: "lf-normalized",
    ...fileRecord(path, root, "lf-normalized")
  }));
  const lock = {
    schemaVersion: 1,
    upstream: { repository: dolphin, commit: baseCommit },
    repositories: { ".": { commit: baseCommit } },
    patches,
    patchSeriesSha256: patchSeriesDigest(patches)
  };
  const snapshot = {
    schemaVersion: 1,
    normalization: "git-blob-lf",
    root: {
      baseCommit,
      resultTree,
      changedPathCount: 1,
      records
    },
    submodules: []
  };
  snapshot.contentSha256 = snapshotDigest(snapshot);
  const manifestPath = join(root, "provenance/dolphin-vendor-snapshot-v1.json");
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(join(root, "provenance/dolphin-source.lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  writeFileSync(manifestPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  return { root, dolphin, baseCommit, manifestPath, snapshot };
}
