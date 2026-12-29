import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  snapshotDigest,
  createLockedPatchFixture,
  writeSnapshotFiles
} from "./helpers/provenance-fixtures.mjs";
import { applyPinnedPatches, classifyLockedCheckout } from "../tools/dolphin-provenance.mjs";

test("a patched checkout is rejected in every state but the locked snapshot", () => {
  const fixture = createLockedPatchFixture();
  // The result-tree checks below are reached only if this is the exact snapshot.
  writeSnapshotFiles(fixture);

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
