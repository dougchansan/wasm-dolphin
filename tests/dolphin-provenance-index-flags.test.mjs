import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { git, createLockedPatchFixture } from "./helpers/provenance-fixtures.mjs";
import { applyPinnedPatches, classifyLockedCheckout } from "../tools/dolphin-provenance.mjs";

test("locked patches refuse a checkout whose index hides changes", () => {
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
  // Nothing was left behind, so the refusals above came from the index flags alone.
  assert.equal(classifyLockedCheckout(fixture.dolphin, fixture.root).state, "pristine");
});
