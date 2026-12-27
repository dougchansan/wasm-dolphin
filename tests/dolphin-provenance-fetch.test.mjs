import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  git,
  initializeRepository,
  commitFile,
  writeMinimalLock,
  snapshotDigest,
  createDependentLockedPatchFixture
} from "./helpers/provenance-fixtures.mjs";
import {
  applyPinnedPatches,
  assertExactCommit,
  fetchPinnedDolphin,
  fetchPinnedExternalRepositories,
  loadSourceLock,
  verifyExternalRepositories
} from "../tools/dolphin-provenance.mjs";

test("locked patch replay applies dependent patches in order and rolls back failed attestation", () => {
  const fixture = createDependentLockedPatchFixture();
  try {
    const replay = applyPinnedPatches({ root: fixture.root, dolphinDir: fixture.dolphin });
    assert.equal(replay.status, "applied");
    assert.equal(replay.resultTree, fixture.snapshot.root.resultTree);
    assert.equal(readFileSync(join(fixture.dolphin, "chain.txt"), "utf8"), "base\nfirst\nsecond\n");

    git(fixture.dolphin, "reset", "--hard", "--quiet", fixture.baseCommit);
    const rejectedSnapshot = structuredClone(fixture.snapshot);
    rejectedSnapshot.root.resultTree = git(fixture.dolphin, "rev-parse", `${fixture.baseCommit}^{tree}`);
    rejectedSnapshot.contentSha256 = snapshotDigest(rejectedSnapshot);
    writeFileSync(fixture.manifestPath, `${JSON.stringify(rejectedSnapshot, null, 2)}\n`);

    assert.throws(
      () => applyPinnedPatches({ root: fixture.root, dolphinDir: fixture.dolphin }),
      /virtual result tree mismatch/
    );
    assert.equal(git(fixture.dolphin, "status", "--porcelain=v1", "--untracked-files=all"), "");
    assert.equal(readFileSync(join(fixture.dolphin, "chain.txt"), "utf8"), "base\n");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("pinned fetch ignores a moved default branch and checks out the locked commit", () => {
  const root = mkdtempSync(join(tmpdir(), "dolphin-fetch-"));
  const origin = join(root, "origin");
  initializeRepository(origin);
  writeFileSync(join(origin, ".gitignore"), "");
  writeFileSync(join(origin, "source.txt"), "pinned\n");
  git(origin, "add", ".gitignore", "source.txt");
  git(origin, "commit", "--quiet", "-m", "pinned");
  const pinned = git(origin, "rev-parse", "HEAD");
  const moved = commitFile(origin, "source.txt", "moved\n", "moved");
  assert.notEqual(pinned, moved);

  const harness = join(root, "harness");
  mkdirSync(harness);
  writeMinimalLock(harness, { repository: origin, commit: pinned });
  const destination = join(harness, "vendor/dolphin");
  const result = fetchPinnedDolphin({
    root: harness,
    destination,
    repository: origin,
    updateSubmodules: false
  });
  assert.equal(result.commit, pinned);
  assert.equal(git(destination, "rev-parse", "HEAD"), pinned);
  assert.equal(readFileSync(join(destination, "source.txt"), "utf8").trim(), "pinned");
  assert.throws(() => assertExactCommit(pinned, moved), /commit mismatch/);

  git(destination, "update-index", "--assume-unchanged", "--", ".gitignore");
  writeFileSync(join(destination, ".gitignore"), "hidden-fetch.tmp\n");
  try {
    assert.throws(
      () => fetchPinnedDolphin({
        root: harness,
        destination,
        repository: origin,
        updateSubmodules: false
      }),
      /Nonstandard Git index flags.*assume-unchanged/s
    );
  } finally {
    git(destination, "update-index", "--no-assume-unchanged", "--", ".gitignore");
    writeFileSync(join(destination, ".gitignore"), "");
  }
  assert.match(git(destination, "ls-files", "-v", "--", ".gitignore"), /^H /);

  writeFileSync(join(destination, ".gitignore"), "hostile-sentinel.tmp\n");
  writeFileSync(join(destination, "hostile-sentinel.tmp"), "hidden extra\n");
  assert.throws(
    () => fetchPinnedDolphin({
      root: harness,
      destination,
      repository: origin,
      updateSubmodules: false
    }),
    /checkout status does not match.*\.gitignore/s
  );
  assert.equal(git(destination, "rev-parse", "HEAD"), pinned);

  const beforeSwitch = join(harness, "vendor/before-switch");
  git(harness, "clone", "--quiet", origin, beforeSwitch);
  writeFileSync(join(beforeSwitch, "untracked-before-switch.tmp"), "extra\n");
  assert.throws(
    () => fetchPinnedDolphin({
      root: harness,
      destination: beforeSwitch,
      repository: origin,
      updateSubmodules: false
    }),
    /Refusing non-pristine Dolphin checkout/
  );
  assert.equal(git(beforeSwitch, "rev-parse", "HEAD"), moved);
});

test("pinned external source repositories are fetched and fail closed on drift", () => {
  const root = mkdtempSync(join(tmpdir(), "dolphin-external-fetch-"));
  const origin = join(root, "tool.git");
  initializeRepository(origin);
  const pinned = commitFile(origin, "tool.txt", "pinned tool\n", "pinned tool");

  const harness = join(root, "harness");
  const upstream = join(root, "upstream");
  initializeRepository(upstream);
  const upstreamCommit = commitFile(upstream, ".gitignore", "", "upstream");
  writeMinimalLock(harness, { repository: upstream, commit: upstreamCommit });
  const lockPath = join(harness, "provenance/dolphin-source.lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  lock.externalRepositories = {
    "External/tool": {
      repository: pathToFileURL(origin).href,
      commit: pinned
    }
  };
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);

  const dolphin = join(harness, "vendor/dolphin");
  mkdirSync(dolphin, { recursive: true });
  const fetched = fetchPinnedExternalRepositories(dolphin, loadSourceLock(harness));
  assert.equal(git(join(dolphin, "External/tool"), "rev-parse", "HEAD"), pinned);
  assert.match(fetched["External/tool"], /^[0-9a-f]{40}$/);

  writeFileSync(join(dolphin, "External/tool/drift.tmp"), "drift\n");
  assert.throws(
    () => verifyExternalRepositories(dolphin, loadSourceLock(harness)),
    /checkout status.*drift\.tmp/s
  );
});
