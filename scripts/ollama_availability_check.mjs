import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  buildOllamaPinDocument,
  normalizeSha256Digest,
  scanLocalOllamaManifests,
  verifyOllamaModelIntegrity,
} from "../lib/ollama_weight_integrity.mjs";

const SCHEMA_VERSION = "dizzy.ollama_availability.v1";
const DIRECT_RUN_PATH = process.argv[1] ? path.resolve(process.argv[1]) : "";

const LOCAL_REVIEWER_PROBES = Object.freeze([
  { role_key: "lfm3_local", model: "lfm3:1.7b" },
  { role_key: "gemma3_local", model: "gemma3:4b" },
  { role_key: "qwen_local", model: "qwen2.5-coder:7b" },
  { role_key: "glm4_local", model: "glm4:latest" },
  { role_key: "r1_local", model: "deepseek-r1:7b" },
  { role_key: "mistral_local", model: "mistral:latest" },
  { role_key: "local_security_auditor", model: "llama-audit:latest" },
  { role_key: "local_code_probe", model: "codegemma-7b" },
  { role_key: "fast_local_fallback", model: "deepseek-r1:1.5b" },
  { role_key: "muse_glimmer_local", model: "muse-glimmer:latest" },
]);

function argValue(args, name, fallback = "") {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

function boolArg(args, name) {
  return args.includes(name);
}

function numArg(args, name, fallback) {
  const raw = Number(argValue(args, name, ""));
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function nowIso() {
  return new Date().toISOString();
}

function clip(value = "", max = 500) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

function parseBaseUrl(raw) {
  const value = String(raw || "").trim();
  const url = new URL(value || "http://127.0.0.1:11434/v1");
  return {
    apiOrigin: url.origin,
    compatBaseUrl: url.href.replace(/\/$/, ""),
    ollamaHost: `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`,
    display: value || url.href,
  };
}

function defaultModelsDir() {
  return path.join(os.homedir(), ".ollama", "models");
}

function parseModelTargets(args) {
  const modelsArg = argValue(args, "--models", "");
  if (!modelsArg) return LOCAL_REVIEWER_PROBES.map((item) => ({ ...item }));
  return modelsArg
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean)
    .map((model) => ({ role_key: "", model }));
}

function startOllamaServer({ baseUrl, localAppData, modelsDir }) {
  const { ollamaHost } = parseBaseUrl(baseUrl);
  const env = {
    ...process.env,
    OLLAMA_HOST: ollamaHost,
    OLLAMA_MODELS: modelsDir,
    OLLAMA_NO_CLOUD: "true",
    OLLAMA_NOPRUNE: "true",
    OLLAMA_NUM_PARALLEL: "1",
    OLLAMA_MAX_LOADED_MODELS: "1",
  };
  if (localAppData) {
    fs.mkdirSync(localAppData, { recursive: true });
    env.LOCALAPPDATA = localAppData;
  }
  return spawn("ollama", ["serve"], {
    cwd: process.cwd(),
    windowsHide: true,
    env,
    stdio: ["ignore", "ignore", "ignore"],
  });
}

async function waitForExit(child, timeoutMs = 3000) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function stopOllamaServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await waitForExit(child, 3000);
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Best-effort cleanup only; the probe receipt records availability, not authority.
    }
  }
}

async function fetchJson(url, {
  method = "GET",
  body,
  timeoutMs = 5000,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}: ${clip(text, 400)}`);
      error.status = response.status;
      error.body = parsed;
      throw error;
    }
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForTags(apiOrigin, {
  timeoutMs = 30000,
  serverProcess,
} = {}) {
  const started = Date.now();
  let lastError = "";
  while (Date.now() - started < timeoutMs) {
    if (serverProcess?.exitCode !== null && serverProcess?.exitCode !== undefined) {
      throw new Error(`ollama serve exited before readiness with code ${serverProcess.exitCode}`);
    }
    try {
      return await fetchJson(`${apiOrigin}/api/tags`, { timeoutMs: 2500 });
    } catch (err) {
      lastError = err?.message || String(err);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`ollama tags endpoint not ready: ${lastError}`);
}

export function summarizeInstalled(tags) {
  return (Array.isArray(tags?.models) ? tags.models : [])
    .map((item) => ({
      name: String(item.name || ""),
      digest: normalizeSha256Digest(item.digest || ""),
      format: String(item?.details?.format || "").trim().toLowerCase(),
      family: String(item?.details?.family || "").trim(),
      parameter_size: String(item?.details?.parameter_size || "").trim(),
      quantization_level: String(item?.details?.quantization_level || "").trim(),
      size_gb: Number.isFinite(Number(item.size)) ? Number((Number(item.size) / (1024 ** 3)).toFixed(2)) : 0,
    }))
    .filter((item) => item.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function responseTextFromCompat(response) {
  const choice = Array.isArray(response?.choices) ? response.choices[0] : null;
  return String(choice?.message?.content || choice?.text || "");
}

function responseAuxiliaryTextFromCompat(response) {
  const choice = Array.isArray(response?.choices) ? response.choices[0] : null;
  const message = choice?.message || {};
  return String(message.reasoning_content || message.reasoning || message.thinking || "");
}

function responseMessageFieldsFromCompat(response) {
  const choice = Array.isArray(response?.choices) ? response.choices[0] : null;
  const message = choice?.message || {};
  return Object.keys(message).sort();
}

export async function probeModel({
  compatBaseUrl,
  target,
  installedNames,
  tags = null,
  modelsDir = "",
  pins = null,
  pinsPath = "",
  pinMode = "",
  verifyBlobContent = false,
  timeoutMs,
  numPredict,
  requestJson = fetchJson,
}) {
  const started = Date.now();
  if (!installedNames.has(target.model)) {
    return {
      role_key: target.role_key,
      model: target.model,
      status: "missing_manifest",
      runnable: false,
      seconds: 0,
      note: "model not present in local Ollama manifest; skipped to avoid network pull",
    };
  }
  const weightIntegrity = await verifyOllamaModelIntegrity({
    model: target.model,
    baseUrl: compatBaseUrl,
    tags,
    modelsDir,
    pins,
    pinsPath,
    pinMode,
    verifyBlobContent,
  });
  if (weightIntegrity.blocked) {
    return {
      role_key: target.role_key,
      model: target.model,
      status: "integrity_blocked",
      runnable: false,
      review_usable: false,
      seconds: Number(((Date.now() - started) / 1000).toFixed(2)),
      weight_integrity: weightIntegrity,
      note: weightIntegrity.reason || "blocked by Ollama weight integrity gate",
    };
  }
  try {
    const body = {
      model: target.model,
      messages: [{ role: "user", content: "Reply with exactly LOCAL_OK." }],
      stream: false,
      temperature: 0,
      max_tokens: numPredict,
    };
    const response = await requestJson(`${compatBaseUrl}/chat/completions`, {
      method: "POST",
      body,
      timeoutMs,
    });
    const text = responseTextFromCompat(response);
    const auxiliaryText = responseAuxiliaryTextFromCompat(response);
    const messageFields = responseMessageFieldsFromCompat(response);
    const reviewUsable = Boolean(text.trim());
    const hasAuxiliary = Boolean(auxiliaryText.trim());
    return {
      role_key: target.role_key,
      model: target.model,
      status: reviewUsable ? "ok" : (hasAuxiliary ? "ok_auxiliary_only" : "ok_empty_content"),
      runnable: true,
      review_usable: reviewUsable,
      seconds: Number(((Date.now() - started) / 1000).toFixed(2)),
      contains_marker: /LOCAL_OK/i.test(text),
      message_fields: messageFields,
      sample: clip(text, 200),
      auxiliary_present: hasAuxiliary,
      weight_integrity: weightIntegrity,
      note: hasAuxiliary && !reviewUsable ? "auxiliary reasoning was present but is not counted as review-usable content" : "",
    };
  } catch (err) {
    return {
      role_key: target.role_key,
      model: target.model,
      status: "failed",
      runnable: false,
      seconds: Number(((Date.now() - started) / 1000).toFixed(2)),
      weight_integrity: weightIntegrity,
      error: clip(err?.message || err, 700),
    };
  }
}

export function summarizeWeightIntegrity(results = []) {
  return results.reduce((acc, result) => {
    const status = result?.weight_integrity?.status;
    if (!status) return acc;
    acc[status] = (acc[status] || 0) + 1;
    return acc;
  }, {});
}

function summarizeResults(results) {
  return results.reduce((acc, result) => {
    const status = result.status || "unknown";
    acc[status] = (acc[status] || 0) + 1;
    return acc;
  }, {});
}

function writeJson(outPath, data) {
  const abs = path.resolve(process.cwd(), outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return abs;
}

async function main() {
  const args = process.argv.slice(2);
  const baseUrl = argValue(args, "--base-url", "http://127.0.0.1:11434/v1");
  const startServer = boolArg(args, "--start-server");
  const writeReceipt = boolArg(args, "--write");
  const outPath = argValue(args, "--out", "reviews/ollama_availability_latest.json");
  const timeoutMs = numArg(args, "--timeout-ms", 120000);
  const readyTimeoutMs = numArg(args, "--ready-timeout-ms", 30000);
  const numPredict = numArg(args, "--num-predict", 8);
  const localAppData = argValue(args, "--localappdata", "");
  const modelsDir = path.resolve(argValue(args, "--models-dir", process.env.OLLAMA_MODELS || defaultModelsDir()));
  const pinsPath = argValue(args, "--pins", process.env.DIZZY_OLLAMA_MODEL_PINS_PATH || "");
  const pinMode = argValue(args, "--pin-mode", process.env.DIZZY_OLLAMA_PIN_MODE || (pinsPath ? "enforced" : "pin_if_present"));
  const verifyBlobContent = boolArg(args, "--verify-blobs");
  const exportPinsPath = argValue(args, "--export-pins", "");
  const offlineExportPinsPath = argValue(args, "--offline-export-pins", "");
  const targets = parseModelTargets(args);
  const { apiOrigin, compatBaseUrl } = parseBaseUrl(baseUrl);

  if (offlineExportPinsPath) {
    const scanned = await scanLocalOllamaManifests({ modelsDir, verifyBlobContent });
    const pinDoc = buildOllamaPinDocument(scanned);
    const absPinsPath = writeJson(offlineExportPinsPath, pinDoc);
    const verified = [];
    for (const item of scanned) {
      const check = await verifyOllamaModelIntegrity({
        model: item.name,
        pinsPath: absPinsPath,
        pinMode: "enforced",
        modelsDir,
        verifyBlobContent,
        fetchTags: null,
      });
      verified.push({
        model: item.name,
        status: check.status,
        format: check.format,
        safe_format: check.safe_format,
        size_gb: item.size_gb,
        observed_digest: check.observed_digest,
      });
    }
    console.log(JSON.stringify({
      schema_version: "dizzy.ollama_offline_pin_export.v1",
      created_at: nowIso(),
      models_dir: modelsDir,
      exported_pins_path: absPinsPath,
      pinfile_sha256: pinDoc.pinfile_sha256,
      pinned_count: Object.keys(pinDoc.models).length,
      verified,
      authority: pinDoc.authority,
      backdoor_free_claim: false,
    }, null, 2));
    return;
  }

  let serverProcess = null;
  let receiptPath = "";
  try {
    if (startServer) {
      serverProcess = startOllamaServer({ baseUrl, localAppData, modelsDir });
    }

    let tags = null;
    try {
      tags = await waitForTags(apiOrigin, { timeoutMs: readyTimeoutMs, serverProcess });
    } catch (err) {
      const offlineReceipt = {
        schema_version: SCHEMA_VERSION,
        created_at: nowIso(),
        base_url_host: new URL(baseUrl).host,
        server_started_by_probe: startServer,
        server_online: false,
        error: err?.message || String(err),
        installed_count: 0,
        installed_models: [],
        probe_count: targets.length,
        summary: { server_offline: targets.length },
        results: targets.map((t) => ({
          role_key: t.role_key,
          model: t.model,
          status: "server_offline",
          runnable: false,
          seconds: 0,
          note: `local Ollama server not reachable at ${baseUrl}`,
        })),
        authority: "availability_probe_is_evidence_not_authority",
      };
      if (writeReceipt) receiptPath = writeJson(outPath, offlineReceipt);
      console.log(JSON.stringify({ ...offlineReceipt, receipt_path: receiptPath }, null, 2));
      return;
    }

    const installedModels = summarizeInstalled(tags);
    const installedNames = new Set(installedModels.map((item) => item.name));
    let exportedPinsPath = "";
    if (exportPinsPath) {
      const pinDoc = buildOllamaPinDocument(installedModels);
      exportedPinsPath = writeJson(exportPinsPath, pinDoc);
    }
    const results = [];

    for (const target of targets) {
      results.push(await probeModel({
        compatBaseUrl,
        target,
        installedNames,
        tags,
        modelsDir,
        pinsPath,
        pinMode,
        verifyBlobContent,
        timeoutMs,
        numPredict,
      }));
    }

    const receipt = {
      schema_version: SCHEMA_VERSION,
      created_at: nowIso(),
      base_url_host: new URL(baseUrl).host,
      server_started_by_probe: startServer,
      server_online: true,
      localappdata: localAppData ? path.relative(process.cwd(), localAppData).replace(/\\/g, "/") : "",
      models_dir: modelsDir,
      pin_mode: pinMode,
      pins_path: pinsPath,
      exported_pins_path: exportedPinsPath,
      installed_count: installedModels.length,
      installed_models: installedModels,
      probe_count: results.length,
      summary: summarizeResults(results),
      weight_integrity_summary: summarizeWeightIntegrity(results),
      results,
      authority: "availability_probe_is_evidence_not_authority",
    };
    if (writeReceipt) receiptPath = writeJson(outPath, receipt);
    console.log(JSON.stringify({ ...receipt, receipt_path: receiptPath }, null, 2));
  } finally {
    await stopOllamaServer(serverProcess);
  }
}

if (DIRECT_RUN_PATH === fileURLToPath(import.meta.url)) {
  await main();
}
