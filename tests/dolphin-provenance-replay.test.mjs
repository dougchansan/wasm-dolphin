import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { git, snapshotDigest, createLockedPatchFixture } from "./helpers/provenance-fixtures.mjs";
import { applyPinnedPatches, classifyLockedCheckout } from "../tools/dolphin-provenance.mjs";

test("locked patches replay exactly, are idempotent, and reject every third checkout state", () => {
  const fixture = createLockedPatchFixture();
  const hiddenIndexCases = [
    {
      directory: fixture.dolphin,
      path: ".gitignore",
      set: "--assume-unchanged",
      clear: "--no-assume-unchanged",
      expected: /assume-unchanged/,
      dirty: "hidden-root-assume.tmp\n",
      restore: ""
    },
    {
      directory: fixture.dolphin,
      path: ".gitignore",
      set: "--skip-worktree",
      clear: "--no-skip-worktree",
      expected: /skip-worktree\/sparse/,
      dirty: "hidden-root-skip.tmp\n",
      restore: ""
    },
    {
      directory: fixture.submodule,
      path: "sub.txt",
      set: "--assume-unchanged",
      clear: "--no-assume-unchanged",
      expected: /assume-unchanged/,
      dirty: "hidden submodule assume\n",
      restore: "sub base\n"
    },
    {
      directory: fixture.submodule,
      path: "sub.txt",
      set: "--skip-worktree",
      clear: "--no-skip-worktree",
      expected: /skip-worktree\/sparse/,
      dirty: "hidden submodule skip\n",
      restore: "sub base\n"
    }
  ];
  for (const item of hiddenIndexCases) {
    git(item.directory, "update-index", item.set, "--", item.path);
    writeFileSync(join(item.directory, item.path), item.dirty);
    try {
      assert.throws(
        () => applyPinnedPatches({ root: fixture.root, dolphinDir: fixture.dolphin }),
        item.expected
      );
    } finally {
      git(item.directory, "update-index", item.clear, "--", item.path);
      writeFileSync(join(item.directory, item.path), item.restore);
    }
    assert.match(git(item.directory, "ls-files", "-v", "--", item.path), /^H /);
    assert.match(git(item.directory, "ls-files", "-t", "--", item.path), /^H /);
  }
  const intentPath = join(fixture.dolphin, "intent-to-add.tmp");
  writeFileSync(intentPath, "intent\n");
  git(fixture.dolphin, "add", "--intent-to-add", "--", "intent-to-add.tmp");
  try {
    assert.throws(
      () => applyPinnedPatches({ root: fixture.root, dolphinDir: fixture.dolphin }),
      /intent-to-add/
    );
  } finally {
    git(fixture.dolphin, "reset", "--", "intent-to-add.tmp");
    rmSync(intentPath);
  }
  assert.equal(classifyLockedCheckout(fixture.dolphin, fixture.root).state, "pristine");
  const replay = applyPinnedPatches({ root: fixture.root, dolphinDir: fixture.dolphin });
  assert.equal(replay.status, "applied");
  assert.equal(replay.resultTree, fixture.snapshot.root.resultTree);
  const applied = classifyLockedCheckout(fixture.dolphin, fixture.root);
  assert.equal(applied.state, "snapshot");
  assert.equal(applied.rootTree, fixture.snapshot.root.resultTree);
  assert.equal(
    applied.submoduleTrees["deps/sub"],
    fixture.snapshot.submodules[0].resultTree
  );
  const idempotent = applyPinnedPatches({ root: fixture.root, dolphinDir: fixture.dolphin });
  assert.equal(idempotent.status, "already-applied");
  assert.equal(idempotent.resultTree, fixture.snapshot.root.resultTree);

  writeFileSync(join(fixture.dolphin, ".gitignore"), "hostile-sentinel.tmp\n");
  writeFileSync(join(fixture.dolphin, "hostile-sentinel.tmp"), "must not survive validation\n");
  assert.throws(
    () => applyPinnedPatches({ root: fixture.root, dolphinDir: fixture.dolphin }),
    /checkout status does not match.*\.gitignore/s
  );
  writeFileSync(join(fixture.dolphin, ".gitignore"), "");
  rmSync(join(fixture.dolphin, "hostile-sentinel.tmp"));

  writeFileSync(join(fixture.submodule, "extra.tmp"), "extra\n");
  assert.throws(
    () => classifyLockedCheckout(fixture.dolphin, fixture.root),
    /deps\/sub checkout status.*extra\.tmp/s
  );
  rmSync(join(fixture.submodule, "extra.tmp"));

  const manifestPath = join(fixture.root, "provenance/dolphin-vendor-snapshot-v1.json");
  const badTree = structuredClone(fixture.snapshot);
  badTree.root.resultTree = "0".repeat(40);
  badTree.contentSha256 = snapshotDigest(badTree);
  writeFileSync(manifestPath, `${JSON.stringify(badTree, null, 2)}\n`);
  assert.throws(
    () => classifyLockedCheckout(fixture.dolphin, fixture.root),
    /virtual result tree mismatch/
  );

  const badSubmoduleTree = structuredClone(fixture.snapshot);
  badSubmoduleTree.submodules[0].resultTree = "0".repeat(40);
  badSubmoduleTree.contentSha256 = snapshotDigest(badSubmoduleTree);
  writeFileSync(manifestPath, `${JSON.stringify(badSubmoduleTree, null, 2)}\n`);
  assert.throws(
    () => classifyLockedCheckout(fixture.dolphin, fixture.root),
    /deps\/sub virtual result tree mismatch/
  );

  writeFileSync(manifestPath, `${JSON.stringify(fixture.snapshot, null, 2)}\n`);
  writeFileSync(join(fixture.dolphin, "root.txt"), "tampered snapshot\n");
  assert.throws(
    () => classifyLockedCheckout(fixture.dolphin, fixture.root),
    /result blob mismatch/
  );
});
