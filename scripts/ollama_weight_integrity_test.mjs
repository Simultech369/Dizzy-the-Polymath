import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  OLLAMA_WEIGHT_PIN_SCHEMA,
  OLLAMA_WEIGHT_VERIFICATION_SCHEMA,
  WEIGHT_INTEGRITY_AUTHORITY,
  buildOllamaPinDocument,
  inspectLocalOllamaManifest,
  loadOllamaModelPins,
  normalizeSha256Digest,
  parseOllamaModelRef,
  scanLocalOllamaManifests,
  sniffWeightBlobHeader,
  verifyOllamaModelIntegrity,
} from "../lib/ollama_weight_integrity.mjs";
import { executeReviewerModelReview } from "../lib/review_model_runner.mjs";
import { buildReviewCyclePlan } from "../lib/review_cycle_orchestrator.mjs";
import {
  probeModel,
  summarizeInstalled,
  summarizeWeightIntegrity,
} from "./ollama_availability_check.mjs";

console.log("=== Slice 5: Local Ollama Model Weight Integrity & Digest Pinning Test Suite ===");

function sha256Buf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

// 1. Digest normalization & strict validation
const validHex = "a".repeat(64);
assert.equal(normalizeSha256Digest(`sha256:${validHex.toUpperCase()}`), validHex);
assert.equal(normalizeSha256Digest(validHex), validHex);
assert.equal(normalizeSha256Digest("sha256:short"), "");
assert.equal(normalizeSha256Digest("g".repeat(64)), "");
assert.equal(normalizeSha256Digest(""), "");

// 2. Model reference parsing & path traversal protection
assert.deepEqual(parseOllamaModelRef("qwen2.5-coder:7b"), {
  valid: true,
  registry: "registry.ollama.ai",
  namespace: "library",
  name: "qwen2.5-coder",
  tag: "7b",
  canonical: "qwen2.5-coder:7b",
});
assert.equal(parseOllamaModelRef("hf.co/org/model:q4_k_m").registry, "hf.co");
assert.equal(parseOllamaModelRef("../etc/passwd:latest").valid, false);
assert.equal(parseOllamaModelRef("foo\\bar:latest").valid, false);
assert.equal(parseOllamaModelRef("a/b/c/d:latest").valid, false);
assert.equal(parseOllamaModelRef("model:bad\0tag").valid, false);

// 3. Synthetic local Ollama store (manifests + blobs) in isolated temp directory
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dizzy_ollama_integrity_"));
try {
  const modelsDir = path.join(tmpDir, "models");
  const blobsDir = path.join(modelsDir, "blobs");
  fs.mkdirSync(blobsDir, { recursive: true });

  function writeSyntheticModel(modelRef, blobBytes) {
    const parsed = parseOllamaModelRef(modelRef);
    assert.equal(parsed.valid, true);
    const layerDigest = sha256Buf(blobBytes);
    const blobPath = path.join(blobsDir, `sha256-${layerDigest}`);
    fs.writeFileSync(blobPath, blobBytes);

    const manifestObj = {
      schemaVersion: 2,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: {
        mediaType: "application/vnd.docker.container.image.v1+json",
        digest: `sha256:${"0".repeat(64)}`,
        size: 128,
      },
      layers: [
        {
          mediaType: "application/vnd.ollama.image.model",
          digest: `sha256:${layerDigest}`,
          size: blobBytes.length,
        },
      ],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestDigest = sha256Buf(manifestBytes);
    const manifestPath = path.join(
      modelsDir,
      "manifests",
      parsed.registry,
      parsed.namespace,
      parsed.name,
      parsed.tag,
    );
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, manifestBytes);
    return { manifestDigest, layerDigest, blobPath, manifestPath };
  }

  // GGUF valid fixture ("GGUF" + version 3 header bytes)
  const ggufBytes = Buffer.concat([Buffer.from("GGUF", "ascii"), Buffer.from([3, 0, 0, 0, 1, 2, 3, 4])]);
  const qwenFixture = writeSyntheticModel("qwen2.5-coder:7b", ggufBytes);

  // Pickle unsafe fixture (Python pickle protocol 4 header: 0x80 0x04)
  const pickleBytes = Buffer.from([0x80, 0x04, 0x95, 0x10, 0x00, 0x00, 0x00, 0x00]);
  const pickleFixture = writeSyntheticModel("evil-pickle:latest", pickleBytes);

  // ZIP / PyTorch archive unsafe fixture (PK\x03\x04)
  const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const zipFixture = writeSyntheticModel("evil-zip:latest", zipBytes);

  // Safetensors valid fixture (little-endian uint64 header len = 16 followed by '{')
  const stHeader = Buffer.alloc(8);
  stHeader.writeBigUInt64LE(16n, 0);
  const stFile = path.join(tmpDir, "model.safetensors");
  fs.writeFileSync(stFile, Buffer.concat([stHeader, Buffer.from("{\"__metadata__\":{}}", "utf8")]));
  assert.equal(sniffWeightBlobHeader(stFile).format, "safetensors");
  assert.equal(sniffWeightBlobHeader(stFile).safe_format, true);

  // Inspect valid GGUF on disk with full streaming sha256 verification
  const diskInspection = await inspectLocalOllamaManifest("qwen2.5-coder:7b", {
    modelsDir,
    verifyBlobContent: true,
  });
  assert.equal(diskInspection.found, true);
  assert.equal(diskInspection.manifest_sha256, qwenFixture.manifestDigest);
  assert.equal(diskInspection.model_layer_digest, qwenFixture.layerDigest);
  assert.equal(diskInspection.format, "gguf");
  assert.equal(diskInspection.safe_format, true);
  assert.equal(diskInspection.blob_sha256_verified, true);

  // Offline recursive manifest scanner discovers all local models without ollama serve
  const scanned = await scanLocalOllamaManifests({ modelsDir });
  assert.equal(scanned.length, 3);
  assert.deepEqual(scanned.map((item) => item.name), [
    "evil-pickle:latest",
    "evil-zip:latest",
    "qwen2.5-coder:7b",
  ]);
  assert.equal(scanned.find((item) => item.name === "qwen2.5-coder:7b").format, "gguf");
  assert.equal(scanned.find((item) => item.name === "evil-pickle:latest").safe_format, false);

  // Write valid pinfile
  const pinfilePath = path.join(tmpDir, "ollama_model_pins.json");
  const pinDoc = buildOllamaPinDocument([
    {
      name: "qwen2.5-coder:7b",
      digest: qwenFixture.manifestDigest,
      model_layer_digest: qwenFixture.layerDigest,
      format: "gguf",
      size_gb: 4.7,
    },
    {
      name: "evil-pickle:latest",
      digest: pickleFixture.manifestDigest,
      format: "gguf",
      size_gb: 1.0,
    },
  ], { now: new Date("2026-12-24T00:00:00.000Z") });
  assert.equal(pinDoc.schema_version, OLLAMA_WEIGHT_PIN_SCHEMA);
  assert.equal(pinDoc.authority, WEIGHT_INTEGRITY_AUTHORITY);
  assert.equal(pinDoc.backdoor_free_claim, false);
  assert.match(pinDoc.pinfile_sha256, /^[a-f0-9]{64}$/);
  fs.writeFileSync(pinfilePath, JSON.stringify(pinDoc, null, 2), "utf8");

  const loadedPins = loadOllamaModelPins({ pinsPath: pinfilePath });
  assert.equal(loadedPins.loaded, true);
  assert.equal(loadedPins.models["qwen2.5-coder:7b"].sha256, qwenFixture.manifestDigest);

  // Malformed pinfile fails closed
  const badPinfilePath = path.join(tmpDir, "bad_pins.json");
  fs.writeFileSync(badPinfilePath, JSON.stringify({ models: { "qwen2.5-coder:7b": { sha256: "not-hex" } } }), "utf8");
  const badPinReceipt = await verifyOllamaModelIntegrity({
    model: "qwen2.5-coder:7b",
    pinsPath: badPinfilePath,
    pinMode: "enforced",
    modelsDir,
    fetchTags: null,
  });
  assert.equal(badPinReceipt.status, "pinfile_invalid");
  assert.equal(badPinReceipt.blocked, true);
  assert.equal(badPinReceipt.ok, false);

  // Verified receipt on matching GGUF model (deterministic sha256)
  const fixedNow = new Date("2026-12-24T08:00:00.000Z");
  const verifiedReceipt1 = await verifyOllamaModelIntegrity({
    model: "qwen2.5-coder:7b",
    pinsPath: pinfilePath,
    pinMode: "enforced",
    modelsDir,
    verifyBlobContent: true,
    fetchTags: null,
    now: fixedNow,
  });
  const verifiedReceipt2 = await verifyOllamaModelIntegrity({
    model: "qwen2.5-coder:7b",
    pinsPath: pinfilePath,
    pinMode: "enforced",
    modelsDir,
    verifyBlobContent: true,
    fetchTags: null,
    now: fixedNow,
  });
  assert.equal(verifiedReceipt1.schema_version, OLLAMA_WEIGHT_VERIFICATION_SCHEMA);
  assert.equal(verifiedReceipt1.status, "verified");
  assert.equal(verifiedReceipt1.ok, true);
  assert.equal(verifiedReceipt1.verified, true);
  assert.equal(verifiedReceipt1.blocked, false);
  assert.equal(verifiedReceipt1.format, "gguf");
  assert.equal(verifiedReceipt1.safe_format, true);
  assert.equal(verifiedReceipt1.blob_sha256_verified, true);
  assert.equal(verifiedReceipt1.static_scan_only, true);
  assert.equal(verifiedReceipt1.authority, WEIGHT_INTEGRITY_AUTHORITY);
  assert.equal(verifiedReceipt1.backdoor_free_claim, false);
  assert.match(verifiedReceipt1.receipt_sha256, /^[a-f0-9]{64}$/);
  assert.equal(verifiedReceipt1.receipt_sha256, verifiedReceipt2.receipt_sha256);

  // Unsafe pickle format is rejected fail-closed EVEN IF digest is pinned
  const pickleReceipt = await verifyOllamaModelIntegrity({
    model: "evil-pickle:latest",
    pinsPath: pinfilePath,
    pinMode: "enforced",
    modelsDir,
    fetchTags: null,
  });
  assert.equal(pickleReceipt.status, "format_rejected");
  assert.equal(pickleReceipt.format, "pickle_unsafe");
  assert.equal(pickleReceipt.safe_format, false);
  assert.equal(pickleReceipt.blocked, true);
  assert.equal(pickleReceipt.ok, false);

  // Unsafe zip archive format is also rejected
  const zipReceipt = await verifyOllamaModelIntegrity({
    model: "evil-zip:latest",
    pinsPath: pinfilePath,
    pinMode: "pin_if_present",
    modelsDir,
    fetchTags: null,
  });
  assert.equal(zipReceipt.status, "format_rejected");
  assert.equal(zipReceipt.format, "zip_archive_unsafe");
  assert.equal(zipReceipt.blocked, true);

  // Digest mismatch blocks fail-closed in pin_if_present and enforced, advises in advisory
  const wrongPin = {
    schema_version: OLLAMA_WEIGHT_PIN_SCHEMA,
    models: {
      "qwen2.5-coder:7b": { sha256: "f".repeat(64), allowed_formats: ["gguf"] },
    },
  };
  const mismatchBlocked = await verifyOllamaModelIntegrity({
    model: "qwen2.5-coder:7b",
    pins: wrongPin,
    pinMode: "pin_if_present",
    modelsDir,
    fetchTags: null,
  });
  assert.equal(mismatchBlocked.status, "digest_mismatch");
  assert.equal(mismatchBlocked.blocked, true);
  assert.equal(mismatchBlocked.ok, false);

  const mismatchAdvisory = await verifyOllamaModelIntegrity({
    model: "qwen2.5-coder:7b",
    pins: wrongPin,
    pinMode: "advisory",
    modelsDir,
    fetchTags: null,
  });
  assert.equal(mismatchAdvisory.status, "digest_mismatch");
  assert.equal(mismatchAdvisory.blocked, false);
  assert.equal(mismatchAdvisory.verified, false);
  assert.equal(mismatchAdvisory.ok, true);

  // Split-brain between /api/tags digest and on-disk manifest digest fails closed
  const splitBrain = await verifyOllamaModelIntegrity({
    model: "qwen2.5-coder:7b",
    pinsPath: pinfilePath,
    pinMode: "enforced",
    modelsDir,
    tags: {
      models: [
        {
          name: "qwen2.5-coder:7b",
          digest: "b".repeat(64),
          details: { format: "gguf" },
        },
      ],
    },
  });
  assert.equal(splitBrain.status, "digest_mismatch");
  assert.equal(splitBrain.blocked, true);
  assert.match(splitBrain.reason, /disagreed with on-disk manifest/);

  // Unpinned model: blocked in enforced, allowed with unpinned_advisory in pin_if_present
  const unpinnedEnforced = await verifyOllamaModelIntegrity({
    model: "gemma3:4b",
    pinsPath: pinfilePath,
    pinMode: "enforced",
    modelsDir,
    tags: {
      models: [{ name: "gemma3:4b", digest: "c".repeat(64), details: { format: "gguf" } }],
    },
  });
  assert.equal(unpinnedEnforced.status, "unpinned_blocked");
  assert.equal(unpinnedEnforced.blocked, true);

  const unpinnedSoft = await verifyOllamaModelIntegrity({
    model: "gemma3:4b",
    pinsPath: pinfilePath,
    pinMode: "pin_if_present",
    modelsDir,
    tags: {
      models: [{ name: "gemma3:4b", digest: "c".repeat(64), details: { format: "gguf" } }],
    },
  });
  assert.equal(unpinnedSoft.status, "unpinned_advisory");
  assert.equal(unpinnedSoft.blocked, false);
  assert.equal(unpinnedSoft.ok, true);

  // Tampered blob content on disk is caught by verifyBlobContent: true
  fs.writeFileSync(qwenFixture.blobPath, Buffer.concat([ggufBytes, Buffer.from("TAMPERED")]));
  const tamperedBlobReceipt = await verifyOllamaModelIntegrity({
    model: "qwen2.5-coder:7b",
    pinsPath: pinfilePath,
    pinMode: "enforced",
    modelsDir,
    verifyBlobContent: true,
    fetchTags: null,
  });
  assert.equal(tamperedBlobReceipt.status, "blob_digest_mismatch");
  assert.equal(tamperedBlobReceipt.blob_sha256_verified, false);
  assert.equal(tamperedBlobReceipt.blocked, true);
  // Restore valid blob bytes for downstream integration checks
  fs.writeFileSync(qwenFixture.blobPath, ggufBytes);

  // 4. End-to-end integration with lib/review_model_runner.mjs
  const plan = buildReviewCyclePlan({
    changedFiles: ["lib/ollama_weight_integrity.mjs"],
    packageJson: { scripts: { test: "node ./scripts/ollama_weight_integrity_test.mjs" } },
    candidateId: "slice5-pin-gate-fixture",
    maxReviewers: 1,
    maxHarnesses: 1,
  });

  let blockedGenerateCalled = false;
  const blockedReview = await executeReviewerModelReview({
    plan,
    reviewer: { role_key: "qwen_local", primary_model: "qwen2.5-coder:7b", lens: "implementation" },
    diffText: "diff --git a/x b/x",
    ollamaPins: wrongPin,
    ollamaPinMode: "enforced",
    ollamaModelsDir: modelsDir,
    fetchOllamaTags: null,
    generateText: async () => {
      blockedGenerateCalled = true;
      return JSON.stringify({ summary: "must never run", findings: [] });
    },
  });
  assert.equal(blockedGenerateCalled, false, "generateText must NEVER be called when weight integrity gate blocks");
  assert.equal(blockedReview.status, "failed");
  assert.equal(blockedReview.failure_stage, "weight_integrity_gate");
  assert.equal(blockedReview.weight_integrity.status, "digest_mismatch");
  assert.equal(blockedReview.weight_integrity.blocked, true);

  let verifiedGenerateCalled = false;
  const verifiedReview = await executeReviewerModelReview({
    plan,
    reviewer: { role_key: "qwen_local", primary_model: "qwen2.5-coder:7b", lens: "implementation" },
    diffText: "diff --git a/x b/x",
    ollamaPinsPath: pinfilePath,
    ollamaPinMode: "enforced",
    ollamaModelsDir: modelsDir,
    ollamaVerifyBlobContent: true,
    fetchOllamaTags: null,
    generateText: async () => {
      verifiedGenerateCalled = true;
      return JSON.stringify({ summary: "Pinned model verified.", findings: [], disagreements: [] });
    },
  });
  assert.equal(verifiedGenerateCalled, true);
  assert.equal(verifiedReview.status, "submitted");
  assert.equal(verifiedReview.weight_integrity.status, "verified");
  assert.equal(verifiedReview.weight_integrity.verified, true);
  assert.equal(verifiedReview.weight_integrity.authority, WEIGHT_INTEGRITY_AUTHORITY);

  // 5. End-to-end integration with scripts/ollama_availability_check.mjs
  const mockTags = {
    models: [
      {
        name: "qwen2.5-coder:7b",
        digest: `sha256:${qwenFixture.manifestDigest}`,
        size: 4_700_000_000,
        details: { format: "gguf", family: "qwen2", parameter_size: "7.6B", quantization_level: "Q4_K_M" },
      },
    ],
  };
  const summarized = summarizeInstalled(mockTags);
  assert.equal(summarized.length, 1);
  assert.equal(summarized[0].digest, qwenFixture.manifestDigest);
  assert.equal(summarized[0].format, "gguf");
  assert.equal(summarized[0].quantization_level, "Q4_K_M");

  let blockedProbeHttpCalled = false;
  const blockedProbe = await probeModel({
    compatBaseUrl: "http://127.0.0.1:11434/v1",
    target: { role_key: "qwen_local", model: "qwen2.5-coder:7b" },
    installedNames: new Set(["qwen2.5-coder:7b"]),
    tags: mockTags,
    modelsDir,
    pins: wrongPin,
    pinMode: "enforced",
    timeoutMs: 2000,
    numPredict: 8,
    requestJson: async () => {
      blockedProbeHttpCalled = true;
      return { choices: [{ message: { content: "LOCAL_OK" } }] };
    },
  });
  assert.equal(blockedProbeHttpCalled, false, "probeModel must not invoke /chat/completions when integrity gate blocks");
  assert.equal(blockedProbe.status, "integrity_blocked");
  assert.equal(blockedProbe.runnable, false);
  assert.equal(blockedProbe.weight_integrity.status, "digest_mismatch");

  const verifiedProbe = await probeModel({
    compatBaseUrl: "http://127.0.0.1:11434/v1",
    target: { role_key: "qwen_local", model: "qwen2.5-coder:7b" },
    installedNames: new Set(["qwen2.5-coder:7b"]),
    tags: mockTags,
    modelsDir,
    pinsPath: pinfilePath,
    pinMode: "enforced",
    verifyBlobContent: true,
    timeoutMs: 2000,
    numPredict: 8,
    requestJson: async () => ({ choices: [{ message: { content: "LOCAL_OK" } }] }),
  });
  assert.equal(verifiedProbe.status, "ok");
  assert.equal(verifiedProbe.runnable, true);
  assert.equal(verifiedProbe.weight_integrity.status, "verified");
  assert.deepEqual(summarizeWeightIntegrity([blockedProbe, verifiedProbe]), {
    digest_mismatch: 1,
    verified: 1,
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("OLLAMA_WEIGHT_INTEGRITY_TESTS_OK");
