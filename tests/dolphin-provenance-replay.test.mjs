import assert from "node:assert/strict";
import test from "node:test";

import { createLockedPatchFixture } from "./helpers/provenance-fixtures.mjs";
import { applyPinnedPatches, classifyLockedCheckout } from "../tools/dolphin-provenance.mjs";

// These checks start git many times and wait for it each time. They are split
// over the dolphin-provenance-*.test.mjs files because Node runs files side by side.

test("locked patches replay exactly and are idempotent", () => {
  const fixture = createLockedPatchFixture();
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
});
