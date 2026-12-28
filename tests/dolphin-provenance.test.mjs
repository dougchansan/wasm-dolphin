import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  fileRecord,
  loadSourceLock,
  patchSeriesDigest,
  REQUIRED_WGPU_OWNERSHIP_TRACE_EXPORTS,
  validateVendorSnapshotManifest,
  verifyCoreAbiManifest,
  verifyDolphinProvenance,
  verifyPatchSeries
} from "../tools/dolphin-provenance.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

test("committed Dolphin provenance and ABI manifests verify", () => {
  const result = verifyDolphinProvenance(projectRoot);
  assert.equal(result.upstreamCommit, "e22551eae1c84a7e4d0b6a5c519ef4ed4ef69df1");
  assert.equal(result.patches.count, loadSourceLock(projectRoot).patches.length);
  assert.equal(Object.keys(result.externalRepositories).length, 2);
  // Tracks the patch series: 110 before the investigation diagnostics were
  // stripped out of 0059, which left TextureCacheBase.cpp untouched by any
  // patch, then 109. The cached-interpreter JIT patches added four paths no
  // earlier patch touched -- CachedInterpreterBlockCache.cpp/.h,
  // CachedInterpreterLink.h and WasmDeferredCompileQueue.h -- taking it to
  // 113. The WebHID Wii Remote scanner (0091) added WiimoteReal.cpp: 114.
  // The texture-hash patch (0092) added Common/Hash.cpp: 115.
  // Update deliberately when the series changes what it modifies.
  assert.equal(result.vendorSnapshot.rootPaths, 115);
  assert.equal(result.vendorSnapshot.submodulePaths, 2);
  assert.equal(result.core.abiVersion, 1);
  assert.equal(result.core.memoryContract.jsGlue.initialPages, 24576);
  assert.equal(result.core.memoryContract.activePatchSeries.initialPages, 24576);
  const coreAbi = JSON.parse(
    readFileSync(join(projectRoot, "provenance/dolphin-core-abi-v1.json"), "utf8")
  );
  assert.ok(
    coreAbi.contractSources.some(
      (source) => source.path === "src/wgpu-pass-package-projection.js"
    ),
    "pass-package projection must remain covered by the core ABI contract"
  );
  assert.ok(
    coreAbi.contractSources.some(
      (source) => source.path === "src/wgpu-ownership-trace.js"
    ),
    "ownership trace decoder must remain covered by the core ABI contract"
  );
  for (const path of [
    "src/incremental-sha256.js",
    "src/jit-cache-identity.js",
    "src/wgpu-consumer-reset-attestation.js",
    "src/wgpu-legacy-semantic-decoder.js",
    "src/wgpu-mapped-staging-pool.js",
    "src/wgpu-ownership-command-correlator.js",
    "src/wgpu-resource-generation-tracker.js",
    "src/wgpu-semantic-digest.js",
    "src/wgpu-semantic-parity-sink.js",
    "src/wgpu-semantic-runtime.js",
    "src/wgpu-semantic-v2-decoder.js",
    "src/wgpu-ubo-compute-projection.js",
    "src/wgpu-ubo-compute-codec.js",
    "src/wgpu-ubo-compute-reconstruction.js",
    "src/wgpu-upload-run-projection.js",
  ]) {
    assert.ok(
      coreAbi.contractSources.some((source) => source.path === path),
      `${path} must remain covered by the core ABI contract`
    );
  }
});

test("vendor snapshot manifest rejects changed per-path evidence", () => {
  const lock = loadSourceLock(projectRoot);
  const manifest = JSON.parse(
    readFileSync(join(projectRoot, "provenance/dolphin-vendor-snapshot-v1.json"), "utf8")
  );
  manifest.root.records[0].sha256 = "0".repeat(64);
  assert.throws(() => validateVendorSnapshotManifest(manifest, lock), /content digest mismatch/);
});

test("patch verification rejects changed content and ordering", () => {
  const lock = structuredClone(loadSourceLock(projectRoot));
  lock.patches[0].sha256 = "0".repeat(64);
  lock.patchSeriesSha256 = patchSeriesDigest(lock.patches);
  assert.throws(() => verifyPatchSeries(projectRoot, lock), /SHA-256 mismatch/);

  const reordered = structuredClone(loadSourceLock(projectRoot));
  reordered.patches[0].order = 2;
  assert.throws(() => verifyPatchSeries(projectRoot, reordered), /order must be contiguous/);
});

test("LF-normalized hashes are stable across Windows and Unix checkouts", () => {
  const root = mkdtempSync(join(tmpdir(), "dolphin-eol-"));
  writeFileSync(join(root, "unix.js"), "first\nsecond\n");
  writeFileSync(join(root, "windows.js"), "first\r\nsecond\r\n");
  const unix = fileRecord("unix.js", root, "lf-normalized");
  const windows = fileRecord("windows.js", root, "lf-normalized");
  assert.equal(windows.size, unix.size);
  assert.equal(windows.sha256, unix.sha256);
  assert.notEqual(fileRecord("windows.js", root).sha256, fileRecord("unix.js", root).sha256);
});

test("ABI verification rejects an artifact hash mismatch", () => {
  const root = mkdtempSync(join(tmpdir(), "dolphin-abi-"));
  const manifest = JSON.parse(readFileSync(join(projectRoot, "provenance/dolphin-core-abi-v1.json"), "utf8"));
  manifest.artifacts[1].sha256 = "0".repeat(64);
  const manifestPath = join(root, "tampered-abi.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyCoreAbiManifest(projectRoot, manifestPath), /SHA-256 mismatch/);
});

test("ABI verification rejects mutations to every declared contract", () => {
  const original = JSON.parse(
    readFileSync(join(projectRoot, "provenance/dolphin-core-abi-v1.json"), "utf8")
  );
  const mutations = [
    [(manifest) => { manifest.upstreamCommit = "0".repeat(40); }, /upstream commit/],
    [(manifest) => { manifest.runtimeMethods.pop(); }, /runtime methods/],
    [(manifest) => { manifest.runtimeContract.filesystemRegistry.push("WORKERFS"); }, /runtime\/filesystem contract/],
    [(manifest) => { manifest.workerProtocol.requestTypes.pop(); }, /Worker protocol fields/],
    [(manifest) => { manifest.memoryContractStatus = "mismatch"; }, /memory-contract status/],
    [
      (manifest) => {
        manifest.moduleExports = manifest.moduleExports.filter(
          (name) => name !== REQUIRED_WGPU_OWNERSHIP_TRACE_EXPORTS[0]
        );
        manifest.sourceOnlyExportsPendingRebuild =
          manifest.sourceOnlyExportsPendingRebuild.filter(
            (name) => name !== REQUIRED_WGPU_OWNERSHIP_TRACE_EXPORTS[0]
          );
      },
      /Generated core Module exports do not match ABI v1/
    ]
  ];
  const temporary = mkdtempSync(join(tmpdir(), "dolphin-abi-contract-"));
  for (const [mutate, pattern] of mutations) {
    const manifest = structuredClone(original);
    mutate(manifest);
    const manifestPath = join(temporary, `${Math.random()}.json`);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => verifyCoreAbiManifest(projectRoot, manifestPath), pattern);
  }
});

test("ABI verification rejects mapped staging source drift", () => {
  const manifest = JSON.parse(
    readFileSync(join(projectRoot, "provenance/dolphin-core-abi-v1.json"), "utf8")
  );
  const stagingSource = manifest.contractSources.find(
    (source) => source.path === "src/wgpu-mapped-staging-pool.js"
  );
  assert.ok(stagingSource, "mapped staging must be declared as an ABI contract source");
  stagingSource.sha256 = "0".repeat(64);
  const temporary = mkdtempSync(join(tmpdir(), "dolphin-abi-staging-"));
  const manifestPath = join(temporary, "tampered-staging.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(
    () => verifyCoreAbiManifest(projectRoot, manifestPath),
    /SHA-256 mismatch/
  );
});
