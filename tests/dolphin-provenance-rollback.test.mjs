import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  git,
  snapshotDigest,
  createDependentLockedPatchFixture
} from "./helpers/provenance-fixtures.mjs";
import { applyPinnedPatches } from "../tools/dolphin-provenance.mjs";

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
