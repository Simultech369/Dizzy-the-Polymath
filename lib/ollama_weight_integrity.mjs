/**
 * Local Ollama Model Weight Integrity & Digest Pinning Gate (Slice 5).
 *
 * Performs strictly non-executing static verification of local Ollama model
 * manifests, sha256 digests, and weight container format (GGUF / safetensors)
 * prior to local model invocation, emitting a canonical hash-backed receipt.
 *
 * Truth boundary: digest pinning proves artifact consistency against an
 * operator-approved hash and rejects unsafe serialization formats (e.g. pickle);
 * it does NOT claim weights are backdoor-free from hashes alone.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const OLLAMA_WEIGHT_PIN_SCHEMA = "dizzy.ollama_model_pins.v1";
export const OLLAMA_WEIGHT_VERIFICATION_SCHEMA = "dizzy.ollama_weight_integrity.v1";
export const WEIGHT_INTEGRITY_AUTHORITY = "weight_integrity_evidence_not_backdoor_proof";

export const SAFE_WEIGHT_FORMATS = Object.freeze(new Set(["gguf", "safetensors"]));
export const VALID_PIN_MODES = Object.freeze(new Set(["enforced", "pin_if_present", "advisory", "off"]));

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_REF_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const OLLAMA_MODEL_LAYER_MEDIA_TYPE = "application/vnd.ollama.image.model";
const OLLAMA_EMBEDDED_MANIFEST_MEDIA_TYPE = "application/vnd.docker.distribution.manifest.v2+json";

function env(name, fallback = "") {
  const v = process.env[name];
  return (v === undefined || v === null || String(v).trim() === "") ? fallback : String(v).trim();
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function nowIso(now = new Date()) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

export function normalizeSha256Digest(raw = "") {
  const value = String(raw || "").trim().toLowerCase().replace(/^sha256:/, "");
  if (!SHA256_HEX_RE.test(value)) return "";
  return value;
}

export function normalizePinMode(rawMode = "", { hasPins = false } = {}) {
  const raw = String(rawMode || "").trim().toLowerCase();
  if (raw) {
    if (VALID_PIN_MODES.has(raw)) return raw;
    return "enforced"; // Fail closed on unrecognized pin mode values.
  }
  return hasPins ? "pin_if_present" : "off";
}

export function isOllamaIntegrityGateConfigured({
  pins = null,
  pinsPath = "",
  pinMode = "",
} = {}) {
  if (pins && typeof pins === "object") return true;
  if (String(pinsPath || "").trim()) return true;
  if (env("DIZZY_OLLAMA_MODEL_PINS_PATH", "")) return true;
  const resolvedMode = String(pinMode || env("DIZZY_OLLAMA_PIN_MODE", "")).trim().toLowerCase();
  if (resolvedMode && resolvedMode !== "off") return true;
  return false;
}

export function defaultOllamaModelsDir() {
  return path.resolve(env("OLLAMA_MODELS", "") || path.join(os.homedir(), ".ollama", "models"));
}

/**
 * Parses an Ollama model reference (e.g. "qwen2.5-coder:7b", "user/model:latest",
 * "registry.example.com/org/model:q4") into validated path segments.
 * Rejects traversal sequences, control characters, and unsafe path separators.
 */
export function parseOllamaModelRef(model = "") {
  const raw = String(model || "").trim();
  if (!raw || raw.includes("..") || raw.includes("\\") || raw.includes("\0")) {
    return { valid: false, error: "invalid_model_reference" };
  }
  const colonIdx = raw.lastIndexOf(":");
  const hasTag = colonIdx > raw.lastIndexOf("/");
  const namePart = hasTag ? raw.slice(0, colonIdx) : raw;
  const tag = hasTag ? raw.slice(colonIdx + 1) : "latest";
  if (!namePart || !tag || !SAFE_REF_SEGMENT_RE.test(tag)) {
    return { valid: false, error: "invalid_model_tag" };
  }

  const parts = namePart.split("/");
  let registry = "registry.ollama.ai";
  let namespace = "library";
  let name = "";

  if (parts.length === 1) {
    name = parts[0];
  } else if (parts.length === 2) {
    namespace = parts[0];
    name = parts[1];
  } else if (parts.length === 3) {
    registry = parts[0];
    namespace = parts[1];
    name = parts[2];
  } else {
    return { valid: false, error: "invalid_model_path_depth" };
  }

  for (const segment of [registry, namespace, name, tag]) {
    if (!segment || segment === "." || segment === ".." || !SAFE_REF_SEGMENT_RE.test(segment)) {
      return { valid: false, error: "unsafe_model_segment" };
    }
  }

  return {
    valid: true,
    registry,
    namespace,
    name,
    tag,
    canonical: `${namePart}:${tag}`,
  };
}

/**
 * Static, non-executing inspection of the first 8 bytes of a weight blob.
 * Recognizes GGUF magic ("GGUF") and flags Python pickle protocol headers
 * (0x80 0x02..0x05) or ZIP/PyTorch archives (PK\x03\x04) as unsafe.
 */
export function sniffWeightBlobHeader(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(8);
    const bytesRead = fs.readSync(fd, header, 0, 8, 0);
    if (bytesRead < 4) {
      return { format: "unknown_short_file", safe_format: false, magic_hex: header.subarray(0, bytesRead).toString("hex") };
    }
    const magicAscii4 = header.subarray(0, 4).toString("ascii");
    const magicHex = header.subarray(0, bytesRead).toString("hex");
    if (magicAscii4 === "GGUF") {
      return { format: "gguf", safe_format: true, magic_hex: magicHex };
    }
    if (header[0] === 0x80 && header[1] >= 0x02 && header[1] <= 0x05) {
      return { format: "pickle_unsafe", safe_format: false, magic_hex: magicHex };
    }
    if (header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04) {
      return { format: "zip_archive_unsafe", safe_format: false, magic_hex: magicHex };
    }
    // Safetensors begins with a little-endian uint64 JSON header length followed by '{'
    if (bytesRead === 8) {
      const headerLen = Number(header.readBigUInt64LE(0));
      if (headerLen > 0 && headerLen < 100 * 1024 * 1024) {
        const probe = Buffer.alloc(1);
        const readNext = fs.readSync(fd, probe, 0, 1, 8);
        if (readNext === 1 && probe[0] === 0x7b) {
          return { format: "safetensors", safe_format: true, magic_hex: magicHex };
        }
      }
    }
    return { format: "unknown_binary", safe_format: false, magic_hex: magicHex };
  } catch (err) {
    return { format: "unreadable", safe_format: false, error: err?.message || String(err) };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only descriptor.
      }
    }
  }
}

export async function sha256FileStream(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Inspects a local Ollama OCI manifest & model weight blob on disk without
 * loading or executing the model.
 */
export async function inspectLocalOllamaManifest(model, {
  modelsDir = defaultOllamaModelsDir(),
  verifyBlobContent = false,
} = {}) {
  const ref = parseOllamaModelRef(model);
  if (!ref.valid) {
    return { found: false, error: ref.error };
  }
  const resolvedModelsDir = path.resolve(modelsDir);
  const manifestPath = path.resolve(
    resolvedModelsDir,
    "manifests",
    ref.registry,
    ref.namespace,
    ref.name,
    ref.tag,
  );
  const relativeManifest = path.relative(resolvedModelsDir, manifestPath);
  if (!relativeManifest || relativeManifest.startsWith("..") || path.isAbsolute(relativeManifest)) {
    return { found: false, error: "manifest_path_outside_models_dir" };
  }
  if (!fs.existsSync(manifestPath)) {
    return { found: false, error: "manifest_not_found" };
  }

  let rawBytes;
  let parsed;
  try {
    rawBytes = fs.readFileSync(manifestPath);
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (err) {
    return { found: false, error: `manifest_parse_error: ${err?.message || err}` };
  }

  const manifestSha256 = sha256Buffer(rawBytes);
  const layers = Array.isArray(parsed?.layers) ? parsed.layers : [];
  const modelLayer = layers.find((layer) => String(layer?.mediaType || "") === OLLAMA_MODEL_LAYER_MEDIA_TYPE);
  const modelLayerDigest = normalizeSha256Digest(modelLayer?.digest || "");
  const embeddedManifestLayer = layers.find(
    (layer) => String(layer?.mediaType || "") === OLLAMA_EMBEDDED_MANIFEST_MEDIA_TYPE,
  );
  const embeddedManifestDigest = normalizeSha256Digest(embeddedManifestLayer?.digest || "");

  let blobHeader = null;
  let blobSha256Verified = null;
  let blobSha256Observed = "";
  let blobExists = false;

  if (modelLayerDigest) {
    const blobPath = path.resolve(resolvedModelsDir, "blobs", `sha256-${modelLayerDigest}`);
    const relativeBlob = path.relative(resolvedModelsDir, blobPath);
    if (relativeBlob && !relativeBlob.startsWith("..") && !path.isAbsolute(relativeBlob) && fs.existsSync(blobPath)) {
      blobExists = true;
      blobHeader = sniffWeightBlobHeader(blobPath);
      if (verifyBlobContent) {
        blobSha256Observed = await sha256FileStream(blobPath);
        blobSha256Verified = blobSha256Observed === modelLayerDigest;
      }
    }
  }

  return {
    found: true,
    canonical_model: ref.canonical,
    manifest_sha256: manifestSha256,
    embedded_manifest_digest: embeddedManifestDigest,
    model_layer_digest: modelLayerDigest,
    model_layer_size: Number.isFinite(Number(modelLayer?.size)) ? Number(modelLayer.size) : 0,
    blob_exists: blobExists,
    format: blobHeader?.format || "",
    safe_format: blobHeader ? Boolean(blobHeader.safe_format) : null,
    magic_hex: blobHeader?.magic_hex || "",
    blob_sha256_verified: blobSha256Verified,
    blob_sha256_observed: blobSha256Observed,
  };
}

/**
 * Recursively discovers all installed local Ollama manifests on disk without
 * starting `ollama serve` or executing model weights, returning static digest
 * and binary format summaries ready for `buildOllamaPinDocument`.
 */
export async function scanLocalOllamaManifests({
  modelsDir = defaultOllamaModelsDir(),
  verifyBlobContent = false,
} = {}) {
  const resolvedModelsDir = path.resolve(modelsDir);
  const manifestsRoot = path.join(resolvedModelsDir, "manifests");
  if (!fs.existsSync(manifestsRoot)) return [];

  const discovered = [];
  function walk(dir, depth = 0) {
    if (depth > 6) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const rel = path.relative(manifestsRoot, fullPath).split(path.sep);
        if (rel.length !== 4) continue;
        const [registry, namespace, name, tag] = rel;
        const modelRef = (registry === "registry.ollama.ai" && namespace === "library")
          ? `${name}:${tag}`
          : registry === "registry.ollama.ai"
            ? `${namespace}/${name}:${tag}`
            : `${registry}/${namespace}/${name}:${tag}`;
        discovered.push(modelRef);
      }
    }
  }

  walk(manifestsRoot);
  discovered.sort((a, b) => a.localeCompare(b));

  const out = [];
  for (const modelRef of discovered) {
    const info = await inspectLocalOllamaManifest(modelRef, {
      modelsDir: resolvedModelsDir,
      verifyBlobContent,
    });
    if (!info.found) continue;
    out.push({
      name: modelRef,
      digest: info.manifest_sha256,
      model_layer_digest: info.model_layer_digest,
      format: info.format,
      safe_format: info.safe_format,
      blob_exists: info.blob_exists,
      blob_sha256_verified: info.blob_sha256_verified,
      size_gb: Number((info.model_layer_size / (1024 ** 3)).toFixed(2)),
    });
  }
  return out;
}

export function loadOllamaModelPins({ pins = null, pinsPath = "" } = {}) {
  let rawDoc = null;
  let source = "none";

  if (pins && typeof pins === "object") {
    rawDoc = pins;
    source = "inline";
  } else {
    const targetPath = String(pinsPath || env("DIZZY_OLLAMA_MODEL_PINS_PATH", "")).trim();
    if (!targetPath) {
      return { loaded: false, source: "none", pinsPath: "", models: {}, error: "" };
    }
    const absPath = path.resolve(process.cwd(), targetPath);
    if (!fs.existsSync(absPath)) {
      return { loaded: false, source: "missing_file", pinsPath: targetPath, models: {}, error: `pinfile not found: ${targetPath}` };
    }
    try {
      rawDoc = JSON.parse(fs.readFileSync(absPath, "utf8"));
      source = "file";
    } catch (err) {
      return { loaded: false, source: "invalid_file", pinsPath: targetPath, models: {}, error: `invalid pinfile JSON: ${err?.message || err}` };
    }
  }

  const rawModels = rawDoc?.models && typeof rawDoc.models === "object" && !Array.isArray(rawDoc.models)
    ? rawDoc.models
    : null;
  if (!rawModels) {
    return { loaded: false, source: "invalid_schema", pinsPath: String(pinsPath || ""), models: {}, error: "pinfile requires a models object" };
  }

  const normalized = {};
  for (const [modelName, entry] of Object.entries(rawModels)) {
    const key = String(modelName || "").trim();
    if (!key) continue;
    const rawDigest = typeof entry === "string" ? entry : (entry?.sha256 || entry?.digest || "");
    const sha256 = normalizeSha256Digest(rawDigest);
    if (!sha256) {
      return {
        loaded: false,
        source: "invalid_digest",
        pinsPath: String(pinsPath || ""),
        models: {},
        error: `invalid sha256 digest in pinfile for model: ${key}`,
      };
    }
    const modelLayerSha256 = typeof entry === "object" && entry?.model_layer_sha256
      ? normalizeSha256Digest(entry.model_layer_sha256)
      : "";
    if (typeof entry === "object" && entry?.model_layer_sha256 && !modelLayerSha256) {
      return {
        loaded: false,
        source: "invalid_digest",
        pinsPath: String(pinsPath || ""),
        models: {},
        error: `invalid model_layer_sha256 in pinfile for model: ${key}`,
      };
    }
    const allowedFormats = Array.isArray(entry?.allowed_formats) && entry.allowed_formats.length > 0
      ? entry.allowed_formats.map((f) => String(f || "").trim().toLowerCase()).filter(Boolean)
      : ["gguf", "safetensors"];
    normalized[key] = {
      sha256,
      model_layer_sha256: modelLayerSha256,
      allowed_formats: allowedFormats,
      note: typeof entry === "object" ? String(entry?.note || "").slice(0, 240) : "",
    };
  }

  return {
    loaded: true,
    source,
    pinsPath: String(pinsPath || env("DIZZY_OLLAMA_MODEL_PINS_PATH", "")),
    schema_version: String(rawDoc.schema_version || OLLAMA_WEIGHT_PIN_SCHEMA),
    models: normalized,
    error: "",
  };
}

export function buildOllamaPinDocument(installedModels = [], { now = new Date() } = {}) {
  const models = {};
  for (const item of Array.isArray(installedModels) ? installedModels : []) {
    const name = String(item?.name || "").trim();
    const digest = normalizeSha256Digest(item?.digest || "");
    if (!name || !digest) continue;
    const format = String(item?.format || "").trim().toLowerCase();
    models[name] = {
      sha256: digest,
      ...(item?.model_layer_digest ? { model_layer_sha256: normalizeSha256Digest(item.model_layer_digest) } : {}),
      allowed_formats: SAFE_WEIGHT_FORMATS.has(format) ? [format] : ["gguf", "safetensors"],
      size_gb: Number.isFinite(Number(item?.size_gb)) ? Number(item.size_gb) : 0,
    };
  }
  const doc = {
    schema_version: OLLAMA_WEIGHT_PIN_SCHEMA,
    generated_at: nowIso(now),
    authority: WEIGHT_INTEGRITY_AUTHORITY,
    backdoor_free_claim: false,
    models,
  };
  return {
    ...doc,
    pinfile_sha256: sha256Text(stableStringify(doc)),
  };
}

export function buildWeightIntegrityReceipt(fields = {}, { now = new Date() } = {}) {
  const core = {
    schema_version: OLLAMA_WEIGHT_VERIFICATION_SCHEMA,
    verified_at: fields.verified_at || nowIso(now),
    model: String(fields.model || ""),
    pin_mode: String(fields.pin_mode || "off"),
    status: String(fields.status || "not_enforced"),
    ok: Boolean(fields.ok),
    verified: Boolean(fields.verified),
    blocked: Boolean(fields.blocked),
    enforced: Boolean(fields.enforced),
    pinned_digest: String(fields.pinned_digest || ""),
    observed_digest: String(fields.observed_digest || ""),
    model_layer_digest: String(fields.model_layer_digest || ""),
    blob_sha256_verified: fields.blob_sha256_verified ?? null,
    format: String(fields.format || ""),
    safe_format: fields.safe_format ?? null,
    static_scan_only: true,
    source: String(fields.source || "none"),
    reason: String(fields.reason || ""),
    authority: WEIGHT_INTEGRITY_AUTHORITY,
    backdoor_free_claim: false,
  };
  return {
    ...core,
    receipt_sha256: sha256Text(stableStringify(core)),
  };
}

function findTagModel(tags, modelName) {
  const list = Array.isArray(tags?.models) ? tags.models : [];
  const target = String(modelName || "").trim();
  const targetWithLatest = target.includes(":") ? target : `${target}:latest`;
  return list.find((item) => {
    const name = String(item?.name || item?.model || "").trim();
    return name === target || name === targetWithLatest;
  }) || null;
}

function parseApiOrigin(baseUrl = "") {
  const url = new URL(String(baseUrl || "http://127.0.0.1:11434/v1").trim());
  return url.origin;
}

async function defaultFetchTags(apiOrigin, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${apiOrigin}/api/tags`, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from /api/tags`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies a local Ollama model's sha256 digest and container format against an
 * operator pinfile before model execution. Always returns a hash-backed receipt.
 */
export async function verifyOllamaModelIntegrity({
  model = "",
  baseUrl = "http://127.0.0.1:11434/v1",
  tags = null,
  modelsDir = "",
  pins = null,
  pinsPath = "",
  pinMode = "",
  verifyBlobContent = false,
  fetchTags = defaultFetchTags,
  now = new Date(),
} = {}) {
  const modelName = String(model || "").trim();
  const loadedPins = loadOllamaModelPins({ pins, pinsPath });
  const mode = normalizePinMode(pinMode || env("DIZZY_OLLAMA_PIN_MODE", ""), {
    hasPins: loadedPins.loaded || loadedPins.source === "missing_file" || loadedPins.source.startsWith("invalid"),
  });

  if (mode === "off") {
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: "off",
      status: "not_enforced",
      ok: true,
      verified: false,
      blocked: false,
      enforced: false,
      source: "none",
      reason: "ollama weight digest pinning is disabled (mode=off)",
    }, { now });
  }

  if (loadedPins.error) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "pinfile_invalid",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      source: loadedPins.source,
      reason: loadedPins.error,
    }, { now });
  }

  if (!loadedPins.loaded) {
    if (mode === "enforced") {
      return buildWeightIntegrityReceipt({
        model: modelName,
        pin_mode: mode,
        status: "pinfile_missing",
        ok: false,
        verified: false,
        blocked: true,
        enforced: true,
        source: "none",
        reason: "enforced mode requires a configured Ollama model pinfile (DIZZY_OLLAMA_MODEL_PINS_PATH)",
      }, { now });
    }
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "no_pinfile_configured",
      ok: true,
      verified: false,
      blocked: false,
      enforced: false,
      source: "none",
      reason: "no Ollama model pinfile configured; running unpinned",
    }, { now });
  }

  const ref = parseOllamaModelRef(modelName);
  if (!ref.valid) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "invalid_model_reference",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      source: "ref_validation",
      reason: ref.error,
    }, { now });
  }

  const pinEntry = loadedPins.models[modelName] || loadedPins.models[ref.canonical] || null;

  // Gather observed digest & format from /api/tags and/or on-disk Ollama manifest.
  let observedDigest = "";
  let observedFormat = "";
  let observedSafeFormat = null;
  let modelLayerDigest = "";
  let blobSha256Verified = null;
  const sources = [];

  let tagPayload = tags;
  if (!tagPayload && typeof fetchTags === "function" && baseUrl) {
    try {
      tagPayload = await fetchTags(parseApiOrigin(baseUrl));
    } catch {
      tagPayload = null;
    }
  }

  const tagEntry = tagPayload ? findTagModel(tagPayload, modelName) : null;
  if (tagEntry) {
    const tagDigest = normalizeSha256Digest(tagEntry.digest || "");
    if (tagDigest) observedDigest = tagDigest;
    const tagFormat = String(tagEntry?.details?.format || "").trim().toLowerCase();
    if (tagFormat) {
      observedFormat = tagFormat;
      observedSafeFormat = SAFE_WEIGHT_FORMATS.has(tagFormat);
    }
    sources.push("ollama_api_tags");
  }

  const shouldInspectDisk = Boolean(
    String(modelsDir || "").trim()
    || !tagEntry
    || verifyBlobContent
    || pinEntry?.model_layer_sha256,
  );
  const diskDir = shouldInspectDisk
    ? (String(modelsDir || "").trim() || defaultOllamaModelsDir())
    : "";
  let diskManifestDigest = "";
  let diskEmbeddedManifestDigest = "";
  if (diskDir) {
    const disk = await inspectLocalOllamaManifest(modelName, {
      modelsDir: diskDir,
      verifyBlobContent,
    });
    if (disk.found) {
      sources.push("local_ollama_manifest");
      diskManifestDigest = disk.manifest_sha256 || "";
      diskEmbeddedManifestDigest = disk.embedded_manifest_digest || "";
      if (!observedDigest && disk.manifest_sha256) {
        observedDigest = disk.manifest_sha256;
      }
      if (disk.model_layer_digest) {
        modelLayerDigest = disk.model_layer_digest;
      }
      if (disk.format) {
        observedFormat = disk.format;
        observedSafeFormat = Boolean(disk.safe_format);
      }
      if (disk.blob_sha256_verified !== null) {
        blobSha256Verified = disk.blob_sha256_verified;
      }
    }
  }

  const sourceLabel = sources.join("+") || "none";

  // Reject split-brain if both /api/tags and on-disk manifest are observed and disagree.
  // Newer multi-runner Ollama manifests (e.g. lfm3:1.7b) embed the upstream
  // application/vnd.docker.distribution.manifest.v2+json layer digest reported by /api/tags.
  const tagMatchesDisk = Boolean(
    diskManifestDigest
    && (observedDigest === diskManifestDigest
      || (diskEmbeddedManifestDigest && observedDigest === diskEmbeddedManifestDigest)),
  );
  if (tagEntry && observedDigest && diskManifestDigest && !tagMatchesDisk) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "digest_mismatch",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: pinEntry?.sha256 || "",
      observed_digest: observedDigest,
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: blobSha256Verified,
      format: observedFormat,
      safe_format: observedSafeFormat,
      source: sourceLabel,
      reason: `Ollama /api/tags digest disagreed with on-disk manifest digest (${diskManifestDigest.slice(0, 12)})`,
    }, { now });
  }

  // Check static format safety first: explicitly reject unsafe formats (e.g. pickle).
  if (observedFormat && observedSafeFormat === false) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "format_rejected",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: pinEntry?.sha256 || "",
      observed_digest: observedDigest,
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: blobSha256Verified,
      format: observedFormat,
      safe_format: false,
      source: sourceLabel,
      reason: `unsafe or disallowed weight format detected: ${observedFormat} (allowed: gguf, safetensors)`,
    }, { now });
  }

  if (blobSha256Verified === false) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "blob_digest_mismatch",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: pinEntry?.sha256 || "",
      observed_digest: observedDigest,
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: false,
      format: observedFormat,
      safe_format: observedSafeFormat,
      source: sourceLabel,
      reason: "on-disk model weight blob sha256 did not match its Ollama manifest layer digest",
    }, { now });
  }

  if (!pinEntry) {
    const blocked = mode === "enforced";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: blocked ? "unpinned_blocked" : "unpinned_advisory",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: "",
      observed_digest: observedDigest,
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: blobSha256Verified,
      format: observedFormat,
      safe_format: observedSafeFormat,
      source: sourceLabel,
      reason: blocked
        ? `model ${modelName} is not pinned in Ollama pinfile under enforced mode`
        : `model ${modelName} is not listed in Ollama pinfile; proceeding under ${mode} mode`,
    }, { now });
  }

  if (!observedDigest) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "model_not_found",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: pinEntry.sha256,
      observed_digest: "",
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: blobSha256Verified,
      format: observedFormat,
      safe_format: observedSafeFormat,
      source: sourceLabel,
      reason: `could not resolve local Ollama digest for pinned model ${modelName}`,
    }, { now });
  }

  const pinDigestMatched = observedDigest === pinEntry.sha256
    || Boolean(diskManifestDigest && diskManifestDigest === pinEntry.sha256 && (!tagEntry || tagMatchesDisk));
  if (!pinDigestMatched) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "digest_mismatch",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: pinEntry.sha256,
      observed_digest: observedDigest,
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: blobSha256Verified,
      format: observedFormat,
      safe_format: observedSafeFormat,
      source: sourceLabel,
      reason: `pinned sha256 mismatch for ${modelName}`,
    }, { now });
  }

  if (pinEntry.model_layer_sha256 && modelLayerDigest !== pinEntry.model_layer_sha256) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: modelLayerDigest ? "layer_digest_mismatch" : "layer_digest_unverified",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: pinEntry.sha256,
      observed_digest: observedDigest,
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: blobSha256Verified,
      format: observedFormat,
      safe_format: observedSafeFormat,
      source: sourceLabel,
      reason: modelLayerDigest
        ? `pinned model layer sha256 mismatch for ${modelName}`
        : `could not verify pinned model_layer_sha256 for ${modelName} from local manifest`,
    }, { now });
  }

  if (observedFormat && Array.isArray(pinEntry.allowed_formats) && !pinEntry.allowed_formats.includes(observedFormat)) {
    const blocked = mode !== "advisory";
    return buildWeightIntegrityReceipt({
      model: modelName,
      pin_mode: mode,
      status: "format_rejected",
      ok: !blocked,
      verified: false,
      blocked,
      enforced: blocked,
      pinned_digest: pinEntry.sha256,
      observed_digest: observedDigest,
      model_layer_digest: modelLayerDigest,
      blob_sha256_verified: blobSha256Verified,
      format: observedFormat,
      safe_format: observedSafeFormat,
      source: sourceLabel,
      reason: `observed format ${observedFormat} is not in pinfile allowed_formats`,
    }, { now });
  }

  return buildWeightIntegrityReceipt({
    model: modelName,
    pin_mode: mode,
    status: "verified",
    ok: true,
    verified: true,
    blocked: false,
    enforced: mode !== "advisory",
    pinned_digest: pinEntry.sha256,
    observed_digest: observedDigest,
    model_layer_digest: modelLayerDigest,
    blob_sha256_verified: blobSha256Verified,
    format: observedFormat,
    safe_format: observedSafeFormat,
    source: sourceLabel,
    reason: "observed local Ollama digest matched pinned sha256",
  }, { now });
}
