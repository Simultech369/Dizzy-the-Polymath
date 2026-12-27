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
import { openaiCompatGenerate } from "../lib/openai_compat_client.mjs";
import { handleIncomingMessage } from "../lib/dispatch.mjs";
import { UnifiedAuditLedger } from "../lib/unified_audit_ledger.mjs";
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

  // Newer multi-runner Ollama manifest (e.g. lfm3:1.7b) where /api/tags reports the
  // embedded application/vnd.docker.distribution.manifest.v2+json layer digest
  const embeddedTagDigest = "e".repeat(64);
  const lfmManifestDir = path.join(modelsDir, "manifests", "registry.ollama.ai", "library", "lfm3");
  fs.mkdirSync(lfmManifestDir, { recursive: true });
  const lfmManifestBytes = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    layers: [
      { mediaType: "application/vnd.ollama.image.model", digest: `sha256:${qwenFixture.blobDigest}`, size: ggufBytes.length },
      { mediaType: "application/vnd.docker.distribution.manifest.v2+json", digest: `sha256:${embeddedTagDigest}`, size: 776 },
    ],
    runner: "llamacpp",
    format: "gguf",
  }), "utf8");
  fs.writeFileSync(path.join(lfmManifestDir, "1.7b"), lfmManifestBytes);
  const lfmManifestDigest = sha256Buf(lfmManifestBytes);
  const lfmPinDoc = {
    schema_version: OLLAMA_WEIGHT_PIN_SCHEMA,
    models: {
      "lfm3:1.7b": {
        sha256: lfmManifestDigest,
        model_layer_sha256: qwenFixture.blobDigest,
        allowed_formats: ["gguf"],
      },
    },
  };
  const lfmVerified = await verifyOllamaModelIntegrity({
    model: "lfm3:1.7b",
    pins: lfmPinDoc,
    pinMode: "enforced",
    modelsDir,
    tags: {
      models: [{ name: "lfm3:1.7b", digest: embeddedTagDigest, details: { format: "gguf" } }],
    },
  });
  assert.equal(lfmVerified.status, "verified");
  assert.equal(lfmVerified.verified, true);
  assert.equal(lfmVerified.blocked, false);

  const lfmSplitBrain = await verifyOllamaModelIntegrity({
    model: "lfm3:1.7b",
    pins: lfmPinDoc,
    pinMode: "enforced",
    modelsDir,
    tags: {
      models: [{ name: "lfm3:1.7b", digest: "d".repeat(64), details: { format: "gguf" } }],
    },
  });
  assert.equal(lfmSplitBrain.status, "digest_mismatch");
  assert.equal(lfmSplitBrain.blocked, true);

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
  let verifiedGenerateOpts = null;
  const reviewerFetchUrls = [];
  const origFetchForReview = globalThis.fetch;
  let verifiedReview;
  try {
    globalThis.fetch = async (url) => {
      reviewerFetchUrls.push(String(url));
      throw new Error(`Unexpected network fetch during fetchOllamaTags: null review: ${url}`);
    };
    verifiedReview = await executeReviewerModelReview({
      plan,
      reviewer: { role_key: "qwen_local", primary_model: "qwen2.5-coder:7b", lens: "implementation" },
      diffText: "diff --git a/x b/x",
      ollamaPinsPath: pinfilePath,
      ollamaPinMode: "enforced",
      ollamaModelsDir: modelsDir,
      ollamaVerifyBlobContent: true,
      fetchOllamaTags: null,
      generateText: async (opts) => {
        verifiedGenerateCalled = true;
        verifiedGenerateOpts = opts;
        return JSON.stringify({ summary: "Pinned model verified.", findings: [], disagreements: [] });
      },
    });
  } finally {
    globalThis.fetch = origFetchForReview;
  }
  assert.equal(reviewerFetchUrls.length, 0, "fetchOllamaTags: null in executeReviewerModelReview must never fetch /api/tags");
  assert.equal(verifiedGenerateCalled, true);
  assert.equal(verifiedGenerateOpts?.skipOllamaIntegrityGate, true, "executeReviewerModelReview must set skipOllamaIntegrityGate: true after pre-verifying");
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

  // 6. End-to-end integration with lib/openai_compat_client.mjs (Dashboard Chat / general Ollama inference)
  const originalFetch = globalThis.fetch;
  try {
    const fetchedUrls = [];
    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url));
      return new Response(JSON.stringify({
        choices: [{ message: { content: "hi from verified ollama" } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    await assert.rejects(
      () => openaiCompatGenerate({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen2.5-coder:7b",
        messages: [{ role: "user", content: "hi" }],
        ollamaPins: wrongPin,
        ollamaPinMode: "enforced",
        ollamaModelsDir: modelsDir,
        fetchOllamaTags: null,
      }),
      (err) => err?.code === "OLLAMA_WEIGHT_INTEGRITY_BLOCKED"
        && err?.blocked_reason === "ollama_weight_integrity_blocked"
        && err?.weight_integrity?.status === "digest_mismatch",
    );
    assert.equal(fetchedUrls.length, 0, "openaiCompatGenerate must NEVER invoke Ollama fetch when weight integrity blocks");

    const chatOk = await openaiCompatGenerate({
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5-coder:7b",
      messages: [{ role: "user", content: "hi" }],
      ollamaPinsPath: pinfilePath,
      ollamaPinMode: "enforced",
      ollamaModelsDir: modelsDir,
      ollamaVerifyBlobContent: true,
      fetchOllamaTags: null,
    });
    assert.deepEqual(
      fetchedUrls,
      ["http://127.0.0.1:11434/v1/chat/completions"],
      "fetchOllamaTags: null must call only /v1/chat/completions and never /api/tags",
    );
    assert.equal(chatOk.text, "hi from verified ollama");
    assert.equal(chatOk.weight_integrity?.status, "verified");
    assert.equal(chatOk.weight_integrity?.verified, true);
    assert.equal(chatOk.weight_integrity?.blob_sha256_verified, true);

    // Pre-aborted caller signal must fail fast before running weight integrity verification or fetch
    const abortedController = new AbortController();
    abortedController.abort();
    let abortedVerifyCalled = false;
    let abortedFetchCalled = false;
    globalThis.fetch = async () => {
      abortedFetchCalled = true;
      return new Response("{}", { status: 200 });
    };
    await assert.rejects(
      () => openaiCompatGenerate({
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "qwen2.5-coder:7b",
        messages: [{ role: "user", content: "hi" }],
        ollamaPinsPath: pinfilePath,
        ollamaPinMode: "enforced",
        ollamaModelsDir: modelsDir,
        verifyOllamaIntegrity: async () => {
          abortedVerifyCalled = true;
          return { blocked: false, status: "verified" };
        },
        signal: abortedController.signal,
      }),
      (err) => err?.code === "REQUEST_ABORTED",
    );
    assert.equal(abortedVerifyCalled, false, "pre-aborted signal must not invoke verifyOllamaIntegrity");
    assert.equal(abortedFetchCalled, false, "pre-aborted signal must not invoke fetch");

    // 7. End-to-end integration through lib/dispatch.mjs (blocked + verified + UnifiedAuditLedger)
    const dispatchConvoDir = path.join(tmpDir, "dispatch_convo");
    const dispatchLedgerPath = path.join(tmpDir, "dispatch_audit.jsonl");
    const wrongPinPath = path.join(tmpDir, "wrong_pins.json");
    fs.writeFileSync(wrongPinPath, JSON.stringify(wrongPin, null, 2), "utf8");

    const envKeys = [
      "DIZZY_CHAT_BACKEND",
      "OLLAMA_BASE_URL",
      "OLLAMA_MODEL",
      "OPENAI_COMPAT_BASE_URL",
      "OPENAI_COMPAT_MODEL",
      "OPENAI_COMPAT_API_KEY",
      "OLLAMA_MODELS",
      "DIZZY_OLLAMA_PIN_MODE",
      "DIZZY_OLLAMA_MODEL_PINS_PATH",
      "DIZZY_CONVERSATION_DIR",
      "DIZZY_AUDIT_LEDGER_PATH",
      "DIZZY_CONTEXT_ASSEMBLER_ENABLED",
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    try {
      process.env.DIZZY_CHAT_BACKEND = "local";
      process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";
      process.env.OLLAMA_MODEL = "qwen2.5-coder:7b";
      delete process.env.OPENAI_COMPAT_BASE_URL;
      delete process.env.OPENAI_COMPAT_MODEL;
      delete process.env.OPENAI_COMPAT_API_KEY;
      process.env.OLLAMA_MODELS = modelsDir;
      process.env.DIZZY_OLLAMA_PIN_MODE = "enforced";
      process.env.DIZZY_OLLAMA_MODEL_PINS_PATH = wrongPinPath;
      process.env.DIZZY_CONVERSATION_DIR = dispatchConvoDir;
      process.env.DIZZY_AUDIT_LEDGER_PATH = dispatchLedgerPath;
      process.env.DIZZY_CONTEXT_ASSEMBLER_ENABLED = "0";

      const dispatchFetchUrls = [];
      globalThis.fetch = async (url) => {
        const u = String(url);
        dispatchFetchUrls.push(u);
        if (u.endsWith("/api/tags")) {
          return new Response(JSON.stringify(mockTags), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: "hi from verified dispatch" } }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      };

      const blockedDispatch = await handleIncomingMessage({
        channel: "dashboard_chat",
        senderId: "operator",
        conversationId: "weight_gate_blocked_test",
        trust_zone: "private_self",
        text: "hello",
      });
      assert.equal(blockedDispatch.execution_metadata?.chosen_model, "none:ollama_weight_integrity_blocked");
      assert.equal(blockedDispatch.execution_metadata?.reason, "no_model_execution:ollama_weight_integrity_blocked");
      assert.equal(blockedDispatch.execution_metadata?.fallback?.blocked_reason, "ollama_weight_integrity_blocked");
      assert.equal(
        blockedDispatch.execution_metadata?.routing_policy?.attempts?.[0]?.error,
        "ollama_weight_integrity_blocked",
      );
      assert.match(blockedDispatch.text, /weight integrity gate/i);
      assert.equal(
        dispatchFetchUrls.some((u) => u.includes("/chat/completions")),
        false,
        "dispatch must NOT call /chat/completions when weight integrity gate blocks",
      );

      // Now switch to the valid pinfile and confirm verified dispatch + audit ledger entry
      process.env.DIZZY_OLLAMA_MODEL_PINS_PATH = pinfilePath;
      const verifiedDispatch = await handleIncomingMessage({
        channel: "dashboard_chat",
        senderId: "operator",
        conversationId: "weight_gate_verified_test",
        trust_zone: "private_self",
        text: "hello",
      });
      assert.match(verifiedDispatch.text, /hi from verified dispatch/);
      assert.equal(
        dispatchFetchUrls.some((u) => u.endsWith("/v1/chat/completions")),
        true,
        "verified dispatch should call /v1/chat/completions",
      );

      const ledger = new UnifiedAuditLedger({ ledgerPath: dispatchLedgerPath });
      const verification = ledger.verifyChain();
      assert.equal(verification.valid, true, "dispatch audit ledger hash-chain must verify");
      const entries = ledger.readAll();
      const blockedAudit = entries.find((ev) => ev.event_type === "LOCAL_WEIGHT_INTEGRITY_BLOCKED");
      const verifiedAudit = entries.find((ev) => ev.event_type === "LOCAL_WEIGHT_INTEGRITY_VERIFIED");
      assert.ok(blockedAudit, "UnifiedAuditLedger must record LOCAL_WEIGHT_INTEGRITY_BLOCKED");
      assert.equal(blockedAudit.surface, "routing");
      assert.match(String(blockedAudit.linked_receipt_sha256 || ""), /^[0-9a-f]{64}$/);
      assert.ok(verifiedAudit, "UnifiedAuditLedger must record LOCAL_WEIGHT_INTEGRITY_VERIFIED");
      assert.equal(verifiedAudit.surface, "routing");
      assert.match(String(verifiedAudit.linked_receipt_sha256 || ""), /^[0-9a-f]{64}$/);
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log("OLLAMA_WEIGHT_INTEGRITY_TESTS_OK");
