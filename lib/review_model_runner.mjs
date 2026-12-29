import crypto from "crypto";
import fs from "fs";
import path from "path";
import { openaiCompatGenerateText } from "./openai_compat_client.mjs";
import {
  isRemoteCloudBackend,
  normalizeOpenAICompatModelForBaseUrl,
  resolveDivisionModelRoute,
} from "./model_router.mjs";
import {
  classifyConnectionFailure,
} from "./backend_connection_rca.mjs";
import {
  redactReviewLoopText,
  summarizeHarnessOutput,
} from "./review_cycle_runner.mjs";
import {
  isOllamaIntegrityGateConfigured,
  verifyOllamaModelIntegrity,
} from "./ollama_weight_integrity.mjs";

export const MODEL_REVIEW_BATCH_SCHEMA = "dizzy.model_review_batch.v1";
export const MODEL_REVIEW_PACKET_SCHEMA = "dizzy.model_review_packet.v1";

const NON_LOCAL_TAGS = new Set(["free", "batch"]);
const TERMINAL_REVIEW_STATUSES = new Set(["submitted", "failed", "skipped"]);
const COMPACT_JSON_REVIEW_PROFILES = new Set(["local_fast", "groq_fast", "provider_fast"]);

export const MODEL_EXECUTION_PROFILES = Object.freeze({
  "gemma3:4b": {
    review_usable: true,
    json_reliability: "medium",
    expected_latency_band: "local_cpu_slow",
    preferred_lens: ["local/offline sanity", "governance bounds", "regression triage"],
    avoid_for: ["large diff review", "high-token council waves"],
  },
  "gemma3:12b": {
    review_usable: true,
    json_reliability: "medium",
    expected_latency_band: "local_cpu_very_slow",
    preferred_lens: ["deeper local synthesis"],
    avoid_for: ["fast loop rotation", "large council waves"],
  },
  "qwen2.5-coder:7b": {
    review_usable: true,
    json_reliability: "medium",
    expected_latency_band: "local_cpu_slow",
    preferred_lens: ["implementation review", "fixture adequacy", "small diff critique"],
    avoid_for: ["broad governance synthesis"],
  },
  "llama-audit:latest": {
    review_usable: true,
    json_reliability: "medium",
    expected_latency_band: "local_cpu_slow",
    preferred_lens: ["security review", "policy/risk matrix", "adversarial checks"],
    avoid_for: ["long-context synthesis"],
  },
  "lfm3:1.7b": {
    review_usable: true,
    json_reliability: "medium",
    expected_latency_band: "local_cpu_fast",
    preferred_lens: ["fast local triage", "structured JSON", "small-diff sanity"],
    avoid_for: ["deep multi-file security proof"],
  },
  "lfm3:latest": {
    review_usable: true,
    json_reliability: "medium",
    expected_latency_band: "local_cpu_fast",
    preferred_lens: ["fast local triage", "structured JSON", "small-diff sanity"],
    avoid_for: ["deep multi-file security proof"],
  },
  "mistral:latest": {
    review_usable: true,
    json_reliability: "medium",
    expected_latency_band: "local_cpu_slow",
    preferred_lens: ["instruction following", "wording sanity", "small review packets"],
    avoid_for: ["deep code proof"],
  },
  "deepseek-r1:7b": {
    review_usable: true,
    json_reliability: "reasoning_adapter_enabled",
    expected_latency_band: "local_cpu_very_slow",
    preferred_lens: ["reasoning adapter critique", "step-by-step logic review"],
    avoid_for: ["fast loop rotation", "large council waves"],
  },
  "deepseek-r1:1.5b": {
    review_usable: true,
    json_reliability: "experimental",
    expected_latency_band: "local_cpu_medium",
    preferred_lens: ["small reasoning smoke tests"],
    avoid_for: ["authoritative proof review", "large diff review"],
  },
  "glm4:latest": {
    review_usable: true,
    json_reliability: "experimental",
    expected_latency_band: "local_cpu_slow",
    preferred_lens: ["alternate local synthesis", "general critique"],
    avoid_for: ["unverified release gates"],
  },
  "llama-3.1-8b-instant": {
    review_usable: true,
    json_reliability: "high",
    expected_latency_band: "groq_fast",
    preferred_lens: ["fast JSON review", "triage", "small-diff sanity"],
    avoid_for: ["deep architecture proof", "long-context synthesis"],
  },
  "llama-3.3-70b-versatile": {
    review_usable: true,
    json_reliability: "high",
    expected_latency_band: "groq_fast_to_medium",
    preferred_lens: ["broad critique", "policy/risk matrix", "alternate reasoning"],
    avoid_for: ["private-self local-only review"],
  },
  "qwen/qwen3.6-27b": {
    review_usable: true,
    json_reliability: "high",
    expected_latency_band: "groq_fast_to_medium",
    preferred_lens: ["implementation review", "fixture adequacy", "code-path critique"],
    avoid_for: ["private-self local-only review"],
  },
  "openai/gpt-oss-20b": {
    review_usable: true,
    json_reliability: "high",
    expected_latency_band: "groq_fast",
    preferred_lens: ["fast generalist review", "governance wording", "small-diff critique"],
    avoid_for: ["private-self local-only review"],
  },
  "openai/gpt-oss-120b": {
    review_usable: true,
    json_reliability: "high",
    expected_latency_band: "groq_medium",
    preferred_lens: ["deeper open-weight review", "reasoning checks"],
    avoid_for: ["private-self local-only review", "low-latency loops"],
  },
});

function env(name, fallback = "") {
  const v = process.env[name];
  return (v === undefined || v === null || String(v).trim() === "") ? fallback : String(v);
}

function sha256Short(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex").slice(0, 12);
}

function nowIso(now = new Date()) {
  return now instanceof Date ? now.toISOString() : new Date(now).toISOString();
}

function atomicWriteText(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.unlinkSync(tmp);
  }
}

function clipText(value = "", maxChars = 12000) {
  const text = redactReviewLoopText(value);
  if (text.length <= maxChars) return text;
  return `[truncated ${text.length - maxChars} chars]\n${text.slice(-maxChars)}`;
}

export function stripReasoningContent(text = "") {
  let raw = String(text || "").trim();
  if (!raw) return "";
  raw = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (raw.toLowerCase().includes("<think>")) {
    const idx = raw.toLowerCase().indexOf("<think>");
    const after = raw.slice(idx + 7);
    if (after.toLowerCase().includes("</think>")) {
      const endIdx = after.toLowerCase().indexOf("</think>");
      raw = (raw.slice(0, idx) + after.slice(endIdx + 8)).trim();
    } else {
      raw = raw.slice(0, idx).trim();
    }
  }
  return raw;
}

function compactJsonInstructionLines({ maxFindings = 2, reviewProfile = "local_fast" } = {}) {
  const limit = Math.max(1, Number(maxFindings) || 2);
  const label = String(reviewProfile || "").trim().toLowerCase() === "groq_fast"
    ? "Groq-fast"
    : String(reviewProfile || "").trim().toLowerCase() === "provider_fast"
      ? "Provider-fast"
      : "Local-fast";
  return [
    `${label} profile: return one compact JSON object and no markdown fence.`,
    `Report at most ${limit} total findings.`,
    "Keep summary <= 160 chars, each claim <= 180 chars, and each evidence entry <= 90 chars so JSON fits cleanly within max_tokens.",
    "Use empty findings and disagreements arrays when no concrete defect is visible.",
  ];
}

function shouldUseCompactJsonProfile(reviewProfile = "") {
  return COMPACT_JSON_REVIEW_PROFILES.has(String(reviewProfile || "").trim().toLowerCase());
}

function normalizeReviewFinding(finding = {}) {
  return {
    kind: String(finding.kind || finding.type || "").slice(0, 80),
    disposition: String(finding.disposition || "new").slice(0, 80),
    severity: String(finding.severity || "medium").slice(0, 40),
    category: String(finding.category || "").slice(0, 80),
    claim: summarizeHarnessOutput(finding.claim || finding.summary || "", 700),
    evidence: Array.isArray(finding.evidence)
      ? finding.evidence.map((item) => summarizeHarnessOutput(item, 240)).slice(0, 5)
      : [],
  };
}

export function isLocalOllamaModelName(model = "") {
  const raw = String(model || "").trim();
  if (!raw) return false;
  const tagMatch = raw.match(/:([^:/]+)$/);
  if (!tagMatch) return false;
  const tag = tagMatch[1].toLowerCase();
  if (NON_LOCAL_TAGS.has(tag)) return false;
  return true;
}

export function getModelExecutionProfile(model = "") {
  const raw = String(model || "").trim();
  const key = raw.toLowerCase();
  const exact = MODEL_EXECUTION_PROFILES[key];
  if (exact) return { model: raw, ...exact };
  if (key.includes("kimi") || key.includes("moonshot")) {
    return {
      model: raw,
      review_usable: true,
      json_reliability: "unknown_cloud",
      expected_latency_band: "cloud_unknown",
      preferred_lens: ["long-context contradiction mining", "document review"],
      avoid_for: ["private-self local-only review"],
    };
  }
  if (key.includes("nemotron") || key.includes("nvidia/")) {
    return {
      model: raw,
      review_usable: true,
      json_reliability: "unknown_cloud",
      expected_latency_band: "cloud_unknown",
      preferred_lens: ["security review", "policy/risk matrix"],
      avoid_for: ["private-self local-only review"],
    };
  }
  return {
    model: raw,
    review_usable: "unknown",
    json_reliability: "unknown",
    expected_latency_band: "unknown",
    preferred_lens: [],
    avoid_for: [],
  };
}

export function isReviewUsableLocalOllamaModelName(model = "") {
  return isLocalOllamaModelName(model) && getModelExecutionProfile(model).review_usable !== false;
}

function firstLocalOllamaModel(models = []) {
  return models.find((model) => isReviewUsableLocalOllamaModelName(model)) || "";
}

function extractJsonObject(text) {
  const raw = stripReasoningContent(text);
  if (!raw) throw new Error("empty model review response");
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1);
  if (!candidate || !candidate.startsWith("{")) throw new Error("model review response did not contain a JSON object");
  return JSON.parse(candidate);
}

export function parseReviewerResponseText(text, reviewer = {}) {
  const parsed = extractJsonObject(text);
  const findings = Array.isArray(parsed.findings) ? parsed.findings.map(normalizeReviewFinding) : [];
  const disagreements = Array.isArray(parsed.disagreements) ? parsed.disagreements.map((item) => normalizeReviewFinding({
    ...item,
    kind: "disagreement",
    category: item.category || "disagreement",
    disposition: item.disposition || "new",
  })) : [];
  return {
    source: reviewer.role_key || parsed.source || "model_review",
    role_key: reviewer.role_key || "",
    status: "submitted",
    summary: summarizeHarnessOutput(parsed.summary || "", 700),
    proposed_state_transition: parsed.state_transition || parsed.proposed_state_transition || "",
    findings: [...findings, ...disagreements],
  };
}

export function resolveReviewerExecutionTarget(reviewer = {}, {
  allowCloud = false,
  trustZone = "private_self",
  preferLocalFallbacks = false,
  cloudProvider = "",
  cloudBaseUrl = "",
  cloudApiKey = "",
  allowProviderEnv = true,
} = {}) {
  if (reviewer.execution_target && typeof reviewer.execution_target === "object") {
    const target = reviewer.execution_target;
    const model = String(target.model || target.model_id || reviewer.primary_model || "").trim();
    const baseUrl = String(target.baseUrl || target.base_url || "").trim();
    return {
      executable: target.executable !== false,
      backend: target.backend || "openai_compat",
      route: target.route || { backend: target.backend || "openai_compat", primary_model: model },
      baseUrl,
      apiKey: target.apiKey || target.api_key || "",
      model,
      model_profile: target.model_profile || getModelExecutionProfile(model),
      selected_reason: target.selected_reason || "operator_resolved_review_selection",
      original_model: target.original_model || reviewer.primary_model || model,
      isLocalIsolationRequired: target.isLocalIsolationRequired !== false,
      base_url_host: target.base_url_host || safeHost(baseUrl),
    };
  }

  const route = resolveDivisionModelRoute(reviewer.role_key);
  const primaryModel = reviewer.primary_model || route.primary_model || "";
  const localFallbackModel = preferLocalFallbacks
    ? firstLocalOllamaModel([primaryModel, ...(Array.isArray(route.fallbacks) ? route.fallbacks : [])])
    : "";
  if (localFallbackModel && route.backend !== "ollama") {
    const baseUrl = env("OLLAMA_BASE_URL", "http://127.0.0.1:11434/v1");
    const model = normalizeOpenAICompatModelForBaseUrl({
      baseUrl,
      model: localFallbackModel,
      localFallbackModel: env("OLLAMA_MODEL", "gemma3:4b"),
    });
    return {
      executable: true,
      backend: "openai_compat",
      route,
      baseUrl,
      apiKey: env("OLLAMA_API_KEY", ""),
      model,
      model_profile: getModelExecutionProfile(model),
      selected_reason: "local_free_fallback",
      original_model: primaryModel,
      isLocalIsolationRequired: true,
      base_url_host: safeHost(baseUrl),
    };
  }

  const provider = String(cloudProvider || "").trim().toLowerCase();
  if (!provider && route.backend === "framework") {
    return {
      executable: false,
      skipped_reason: "framework_backend_requires_operator_tool",
      route,
      model: primaryModel,
      model_profile: getModelExecutionProfile(primaryModel),
    };
  }
  if (!provider && route.backend === "gemini") {
    return {
      executable: false,
      skipped_reason: "gemini_review_backend_not_yet_wired",
      route,
      model: primaryModel,
      model_profile: getModelExecutionProfile(primaryModel),
    };
  }

  const isGroq = provider === "groq";
  const isOllama = route.backend === "ollama" && !provider;
  const baseUrl = isOllama
    ? env("OLLAMA_BASE_URL", "http://127.0.0.1:11434/v1")
    : String(cloudBaseUrl || (isGroq ? env("GROQ_BASE_URL", "https://api.groq.com/openai/v1") : env("OPENAI_COMPAT_BASE_URL", ""))).trim();
  const apiKey = isOllama
    ? env("OLLAMA_API_KEY", "")
    : String(cloudApiKey || (allowProviderEnv ? (isGroq ? env("GROQ_API_KEY", "") : env("OPENAI_COMPAT_API_KEY", "")) : "")).trim();
  const model = normalizeOpenAICompatModelForBaseUrl({
    baseUrl,
    model: primaryModel,
    localFallbackModel: env("OLLAMA_MODEL", "gemma3:4b"),
  });

  if (!baseUrl) {
    return { executable: false, skipped_reason: "openai_compat_base_url_missing", route, model, model_profile: getModelExecutionProfile(model), backend: "openai_compat", baseUrl };
  }
  const remote = isRemoteCloudBackend("openai_compat", baseUrl);
  if (remote && trustZone === "private_self" && !isOllama) {
    return { executable: false, skipped_reason: "private_zone_cloud_disallowed", route, model, model_profile: getModelExecutionProfile(model), backend: "openai_compat", baseUrl, base_url_host: safeHost(baseUrl), isLocalIsolationRequired: true };
  }
  if ((remote || trustZone === "private_self") && !allowCloud && !isOllama) {
    return { executable: false, skipped_reason: "cloud_review_blocked_without_allow_cloud", route, model, model_profile: getModelExecutionProfile(model), backend: "openai_compat", baseUrl, base_url_host: safeHost(baseUrl) };
  }
  if (!isOllama && !apiKey) {
    return { executable: false, skipped_reason: "openai_compat_api_key_missing", route, model, model_profile: getModelExecutionProfile(model), backend: "openai_compat", baseUrl, base_url_host: safeHost(baseUrl) };
  }

  return {
    executable: true,
    backend: "openai_compat",
    route,
    baseUrl,
    apiKey,
    model,
    model_profile: getModelExecutionProfile(model),
    selected_reason: isGroq ? "groq_cloud_provider" : "",
    isLocalIsolationRequired: isOllama || trustZone === "private_self",
    base_url_host: safeHost(baseUrl),
  };
}

function safeHost(baseUrl = "") {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "";
  }
}

function buildConnectionDiagnosis({
  target = {},
  reviewer = {},
  error = "",
  allowCloud = false,
  trustZone = "private_self",
} = {}) {
  const reason = String(target.skipped_reason || error || "");
  const shouldDiagnose = /openai_compat_|cloud_review_blocked|local_review_backend|fetch failed|ECONNREFUSED|Unable to connect|connect|TIMEOUT|timed out|HTTP|401|403/i.test(reason);
  if (!shouldDiagnose) return null;
  return classifyConnectionFailure({
    error: error || reason,
    baseUrl: target.baseUrl || "",
    backend: target.backend || target.route?.backend || "openai_compat",
    model: target.model || reviewer.primary_model || "",
    trustZone,
    allowCloud,
    isLocalIsolationRequired: Boolean(target.isLocalIsolationRequired),
  });
}

function reviewKey(review = {}) {
  return String(review.role_key || review.source || "").trim();
}

function buildBatchEnvelope({
  plan,
  now,
  packets,
  reviews,
  executeModels,
  allowCloud,
  preferLocalFallbacks,
  reviewProfile,
  completionStatus,
  resumedReviewCount = 0,
} = {}) {
  return {
    schema_version: MODEL_REVIEW_BATCH_SCHEMA,
    batch_id: `model_reviews_${sha256Short(JSON.stringify({
      candidate_id: plan?.candidate_id,
      created_at: nowIso(now),
      reviewers: (packets || []).map((packet) => packet.reviewer.role_key),
    }))}`,
    candidate_id: plan?.candidate_id || "",
    created_at: nowIso(now),
    execute_models: Boolean(executeModels),
    allow_cloud: Boolean(allowCloud),
    prefer_local_fallbacks: Boolean(preferLocalFallbacks),
    review_profile: reviewProfile || "standard",
    completion_status: completionStatus || "completed",
    expected_reviews: Array.isArray(packets) ? packets.length : 0,
    completed_reviews: Array.isArray(reviews) ? reviews.length : 0,
    resumed_review_count: resumedReviewCount,
    authority: "model_output_is_claims_only_local_evidence_decides",
    packets: packets || [],
    reviews: reviews || [],
  };
}

function writePartialModelReviewBatch(partialOutPath, batch, { rootDir = process.cwd() } = {}) {
  if (!partialOutPath) return "";
  const absPath = path.resolve(rootDir, partialOutPath);
  atomicWriteText(absPath, `${JSON.stringify(batch, null, 2)}\n`);
  return absPath;
}

export function buildReviewerPacket({
  plan,
  reviewer,
  diffText = "",
  maxDiffChars = 12000,
  allowCloud = false,
  trustZone = "private_self",
  preferLocalFallbacks = false,
  cloudProvider = "",
  cloudBaseUrl = "",
  cloudApiKey = "",
  allowProviderEnv = true,
  reviewProfile = "standard",
  maxFindings = 0,
} = {}) {
  const target = resolveReviewerExecutionTarget(reviewer, { allowCloud, trustZone, preferLocalFallbacks, cloudProvider, cloudBaseUrl, cloudApiKey, allowProviderEnv });
  const profileLines = shouldUseCompactJsonProfile(reviewProfile) ? compactJsonInstructionLines({ maxFindings, reviewProfile }) : [];
  const systemPrompt = [
    "You are a bounded code reviewer for Dizzy/clawd.",
    "Your output is claims-only evidence, not authority.",
    "Find real defects, disagreement points, missing fixtures, overclaims, and scope splits.",
    "Return only JSON. Do not request external actions. Do not claim approval authority.",
    ...profileLines,
  ].join(" ");
  const userPrompt = [
    `Candidate: ${plan?.candidate_id || "unknown"}`,
    `Domains: ${(plan?.domains || []).join(", ") || "unknown"}`,
    `Blast radius: ${plan?.blast_radius || "unknown"}`,
    `Reviewer role: ${reviewer?.role_key || "unknown"} (${reviewer?.lens || "general review"})`,
    `Review profile: ${reviewProfile || "standard"}`,
    `Allowed state transitions: ${(plan?.allowed_state_transitions || []).join(", ")}`,
    "",
    "Return JSON with this shape:",
    "{\"summary\":\"...\",\"findings\":[{\"severity\":\"low|medium|high|critical\",\"category\":\"security|fixture|scope_split|governance|correctness|test_gap|disagreement\",\"claim\":\"...\",\"evidence\":[\"file or observed output\"],\"disposition\":\"new\"}],\"disagreements\":[{\"claim\":\"...\",\"evidence\":[\"...\"]}],\"state_transition\":\"ready-for-review|fixture-required|quarantine|split|reject\"}",
    "",
    "Changed files:",
    (plan?.changed_files || []).join("\n"),
    "",
    "Diff/context:",
    clipText(diffText, maxDiffChars),
  ].join("\n");
  return {
    schema_version: MODEL_REVIEW_PACKET_SCHEMA,
    candidate_id: plan?.candidate_id || "",
    reviewer: {
      role_key: reviewer?.role_key || "",
      division_key: reviewer?.division_key || "",
      primary_model: reviewer?.primary_model || "",
      lens: reviewer?.lens || "",
    },
    target: {
      executable: target.executable,
      skipped_reason: target.skipped_reason || "",
      backend: target.backend || target.route?.backend || "",
      model: target.model || "",
      model_profile: target.model_profile || getModelExecutionProfile(target.model || ""),
      selected_reason: target.selected_reason || "",
      original_model: target.original_model || "",
      base_url_host: target.base_url_host || "",
    },
    review_profile: reviewProfile || "standard",
    autonomy_boundary: plan?.autonomy_boundary,
    system_prompt: systemPrompt,
    user_prompt: userPrompt,
  };
}

export function buildModelReviewPackets(plan, {
  diffText = "",
  maxDiffChars = 12000,
  allowCloud = false,
  trustZone = "private_self",
  preferLocalFallbacks = false,
  cloudProvider = "",
  cloudBaseUrl = "",
  cloudApiKey = "",
  allowProviderEnv = true,
  reviewProfile = "standard",
  maxFindings = 0,
} = {}) {
  return (Array.isArray(plan?.reviewer_assignments) ? plan.reviewer_assignments : [])
    .map((reviewer) => buildReviewerPacket({ plan, reviewer, diffText, maxDiffChars, allowCloud, trustZone, preferLocalFallbacks, cloudProvider, cloudBaseUrl, cloudApiKey, allowProviderEnv, reviewProfile, maxFindings }));
}

export async function executeReviewerModelReview({
  plan,
  reviewer,
  diffText = "",
  allowCloud = false,
  trustZone = "private_self",
  timeoutMs = 60000,
  maxTokens = 900,
  temperature = 0.1,
  preferLocalFallbacks = false,
  cloudProvider = "",
  cloudBaseUrl = "",
  cloudApiKey = "",
  allowProviderEnv = true,
  reviewProfile = "standard",
  maxFindings = 0,
  maxDiffChars = 12000,
  maxParseRetries = null,
  parseRetryMinRemainingMs = 10_000,
  ollamaPins = null,
  ollamaPinsPath = "",
  ollamaPinMode = "",
  ollamaModelsDir = "",
  ollamaVerifyBlobContent = false,
  verifyOllamaIntegrity = verifyOllamaModelIntegrity,
  fetchOllamaTags,
  generateText = openaiCompatGenerateText,
} = {}) {
  const target = resolveReviewerExecutionTarget(reviewer, { allowCloud, trustZone, preferLocalFallbacks, cloudProvider, cloudBaseUrl, cloudApiKey, allowProviderEnv });
  const packet = buildReviewerPacket({ plan, reviewer, diffText, maxDiffChars, allowCloud, trustZone, preferLocalFallbacks, cloudProvider, cloudBaseUrl, cloudApiKey, allowProviderEnv, reviewProfile, maxFindings });
  if (!target.executable) {
    const diagnosis = buildConnectionDiagnosis({ target, reviewer, allowCloud, trustZone });
    return {
      source: reviewer.role_key,
      role_key: reviewer.role_key,
      status: "skipped",
      skipped_reason: target.skipped_reason,
      ...(diagnosis ? { diagnosis } : {}),
      findings: [],
    };
  }

  let weightIntegrity = null;
  const isLocalOllamaTarget = Boolean(
    target.isLocalIsolationRequired
    && target.baseUrl
    && !isRemoteCloudBackend(target.backend || "openai_compat", target.baseUrl),
  );
  if (
    isLocalOllamaTarget
    && typeof verifyOllamaIntegrity === "function"
    && isOllamaIntegrityGateConfigured({
      pins: ollamaPins,
      pinsPath: ollamaPinsPath,
      pinMode: ollamaPinMode,
    })
  ) {
    weightIntegrity = await verifyOllamaIntegrity({
      model: target.model,
      baseUrl: target.baseUrl,
      modelsDir: ollamaModelsDir,
      pins: ollamaPins,
      pinsPath: ollamaPinsPath,
      pinMode: ollamaPinMode,
      verifyBlobContent: ollamaVerifyBlobContent,
      ...(fetchOllamaTags !== undefined ? { fetchTags: fetchOllamaTags } : {}),
    });
    if (weightIntegrity?.blocked) {
      return {
        source: reviewer.role_key,
        role_key: reviewer.role_key,
        status: "failed",
        failure_stage: "weight_integrity_gate",
        error: summarizeHarnessOutput(weightIntegrity.reason || "local Ollama model failed weight integrity gate", 700),
        weight_integrity: weightIntegrity,
        target: {
          backend: target.backend,
          model: target.model,
          model_profile: target.model_profile || getModelExecutionProfile(target.model),
          selected_reason: target.selected_reason || "",
          original_model: target.original_model || "",
          base_url_host: target.base_url_host,
        },
        findings: [],
      };
    }
  }

  const startedAtMs = Date.now();
  try {
    const isCompactProfile = shouldUseCompactJsonProfile(reviewProfile);
    const compactLfmReview = isCompactProfile && /^lfm3(?:[:/-]|$)/i.test(String(target.model || ""));
    const effectiveParseRetries = maxParseRetries === null || maxParseRetries === undefined
      ? (isCompactProfile ? 1 : 0)
      : Math.max(0, Math.min(1, Math.floor(Number(maxParseRetries) || 0)));

    const text = await generateText({
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      model: target.model,
      systemPrompt: packet.system_prompt,
      messages: [{ role: "user", content: packet.user_prompt }],
      timeoutMs,
      temperature,
      maxTokens,
      responseFormat: isCompactProfile ? { type: "json_object" } : undefined,
      ...(compactLfmReview ? { reasoningEffort: "none" } : {}),
      isLocalIsolationRequired: target.isLocalIsolationRequired,
      ...(weightIntegrity ? { skipOllamaIntegrityGate: true } : {}),
    });

    let parsed = null;
    let parseError = null;
    let parseRetryAttempted = false;
    let parseRetrySucceeded = false;
    let lastRawText = text;

    try {
      parsed = parseReviewerResponseText(text, reviewer);
    } catch (err) {
      parseError = err;
    }

    // Bounded 1-shot JSON repair retry for compact local reviews when remaining time budget permits
    if (!parsed && effectiveParseRetries > 0) {
      const elapsedMs = Date.now() - startedAtMs;
      const remainingMs = Math.max(0, Number(timeoutMs) - elapsedMs);
      if (remainingMs >= Math.max(500, Number(parseRetryMinRemainingMs) || 10_000)) {
        parseRetryAttempted = true;
        const repairLimit = Math.max(1, Math.min(2, Number(maxFindings) || 2));
        const repairSystemPrompt = [
          "You are a bounded JSON repair pass for Dizzy code review.",
          "Your previous output was truncated or malformed JSON.",
          `Return ONLY one valid minified JSON object with keys summary, findings (at most ${repairLimit} items), disagreements ([]), and state_transition.`,
          "Keep summary <= 120 chars, each claim <= 140 chars, and each evidence item <= 80 chars. No prose, no markdown fences.",
        ].join(" ");
        const repairUserPrompt = [
          `Parse error observed: ${summarizeHarnessOutput(parseError?.message || parseError, 200)}`,
          "Truncated previous output excerpt:",
          summarizeHarnessOutput(text, 600),
          "",
          "Original clipped diff/context:",
          clipText(diffText, Math.min(Number(maxDiffChars) || 4000, 3500)),
        ].join("\n");
        try {
          const repairedText = await generateText({
            baseUrl: target.baseUrl,
            apiKey: target.apiKey,
            model: target.model,
            systemPrompt: repairSystemPrompt,
            messages: [{ role: "user", content: repairUserPrompt }],
            timeoutMs: Math.max(500, remainingMs),
            temperature: 0,
            maxTokens,
            responseFormat: { type: "json_object" },
            ...(compactLfmReview ? { reasoningEffort: "none" } : {}),
            isLocalIsolationRequired: target.isLocalIsolationRequired,
            ...(weightIntegrity ? { skipOllamaIntegrityGate: true } : {}),
          });
          lastRawText = repairedText;
          parsed = parseReviewerResponseText(repairedText, reviewer);
          parseRetrySucceeded = true;
          parseError = null;
        } catch (retryErr) {
          parseError = retryErr;
        }
      }
    }

    if (!parsed) {
      return {
        source: reviewer.role_key,
        role_key: reviewer.role_key,
        status: "failed",
        failure_stage: "parse",
        parse_retry_attempted: parseRetryAttempted,
        parse_retry_succeeded: false,
        error: summarizeHarnessOutput(parseError?.message || parseError, 700),
        response_excerpt: summarizeHarnessOutput(lastRawText, 700),
        ...(weightIntegrity ? { weight_integrity: weightIntegrity } : {}),
        target: {
          backend: target.backend,
          model: target.model,
          model_profile: target.model_profile || getModelExecutionProfile(target.model),
          selected_reason: target.selected_reason || "",
          original_model: target.original_model || "",
          base_url_host: target.base_url_host,
        },
        findings: [],
      };
    }
    return {
      ...parsed,
      ...(parseRetryAttempted ? { parse_retry_attempted: true, parse_retry_succeeded: parseRetrySucceeded } : {}),
      ...(weightIntegrity ? { weight_integrity: weightIntegrity } : {}),
      target: {
        backend: target.backend,
        model: target.model,
        model_profile: target.model_profile || getModelExecutionProfile(target.model),
        selected_reason: target.selected_reason || "",
        original_model: target.original_model || "",
        base_url_host: target.base_url_host,
      },
    };
  } catch (err) {
    const message = String(err?.message || err);
    if (target.isLocalIsolationRequired && /fetch failed|ECONNREFUSED|connect|Unable to connect|TIMEOUT|timed out/i.test(message)) {
      const diagnosis = buildConnectionDiagnosis({ target, reviewer, error: message, allowCloud, trustZone });
      return {
        source: reviewer.role_key,
        role_key: reviewer.role_key,
        status: "skipped",
        skipped_reason: "local_review_backend_unavailable",
        error: summarizeHarnessOutput(message, 700),
        ...(weightIntegrity ? { weight_integrity: weightIntegrity } : {}),
        ...(diagnosis ? { diagnosis } : {}),
        findings: [],
      };
    }
    const diagnosis = buildConnectionDiagnosis({ target, reviewer, error: message, allowCloud, trustZone });
    return {
      source: reviewer.role_key,
      role_key: reviewer.role_key,
      status: "failed",
      error: summarizeHarnessOutput(message, 700),
      ...(weightIntegrity ? { weight_integrity: weightIntegrity } : {}),
      ...(diagnosis ? { diagnosis } : {}),
      findings: [],
    };
  }
}

export async function runModelReviewBatch({
  plan,
  diffText = "",
  executeModels = false,
  allowCloud = false,
  trustZone = "private_self",
  timeoutMs = 60000,
  maxTokens = 900,
  temperature = 0.1,
  preferLocalFallbacks = false,
  cloudProvider = "",
  cloudBaseUrl = "",
  cloudApiKey = "",
  allowProviderEnv = true,
  reviewProfile = "standard",
  maxFindings = 0,
  partialOutPath = "",
  rootDir = process.cwd(),
  resumeReviews = [],
  ollamaPins = null,
  ollamaPinsPath = "",
  ollamaPinMode = "",
  ollamaModelsDir = "",
  ollamaVerifyBlobContent = false,
  verifyOllamaIntegrity,
  fetchOllamaTags,
  onProgress,
  generateText,
  now = new Date(),
} = {}) {
  if (!plan || typeof plan !== "object") throw new Error("review plan is required");
  const packets = buildModelReviewPackets(plan, { diffText, allowCloud, trustZone, preferLocalFallbacks, cloudProvider, cloudBaseUrl, cloudApiKey, allowProviderEnv, reviewProfile, maxFindings });
  const allowedRoleKeys = new Set((Array.isArray(plan.reviewer_assignments) ? plan.reviewer_assignments : []).map((reviewer) => reviewer.role_key));
  const resumedReviews = (Array.isArray(resumeReviews) ? resumeReviews : [])
    .filter((review) => allowedRoleKeys.has(reviewKey(review)) && TERMINAL_REVIEW_STATUSES.has(String(review.status || "")));
  const reviews = [...resumedReviews];
  const resumedRoleKeys = new Set(resumedReviews.map(reviewKey));

  const snapshot = (completionStatus) => buildBatchEnvelope({
    plan,
    now,
    packets,
    reviews,
    executeModels,
    allowCloud,
    preferLocalFallbacks,
    reviewProfile,
    completionStatus,
    resumedReviewCount: resumedReviews.length,
  });

  if (executeModels) {
    writePartialModelReviewBatch(partialOutPath, snapshot("in_progress"), { rootDir });
    for (const reviewer of Array.isArray(plan.reviewer_assignments) ? plan.reviewer_assignments : []) {
      if (resumedRoleKeys.has(reviewer.role_key)) {
        if (typeof onProgress === "function") {
          onProgress({
            event: "reviewer_resumed",
            role_key: reviewer.role_key,
          });
        }
        continue;
      }
      const target = resolveReviewerExecutionTarget(reviewer, { allowCloud, trustZone, preferLocalFallbacks, cloudProvider, cloudBaseUrl, cloudApiKey, allowProviderEnv });
      const startedAt = Date.now();
      if (typeof onProgress === "function") {
        onProgress({
          event: "reviewer_started",
          role_key: reviewer.role_key,
          model: target.model || reviewer.primary_model || "",
          selected_reason: target.selected_reason || "",
        });
      }
      const review = await executeReviewerModelReview({
        plan,
        reviewer,
        diffText,
        allowCloud,
        trustZone,
        timeoutMs,
        maxTokens,
        temperature,
        preferLocalFallbacks,
        cloudProvider,
        cloudBaseUrl,
        cloudApiKey,
        allowProviderEnv,
        reviewProfile,
        maxFindings,
        ollamaPins,
        ollamaPinsPath,
        ollamaPinMode,
        ollamaModelsDir,
        ollamaVerifyBlobContent,
        ...(typeof verifyOllamaIntegrity === "function" ? { verifyOllamaIntegrity } : {}),
        ...(typeof fetchOllamaTags === "function" ? { fetchOllamaTags } : {}),
        ...(generateText ? { generateText } : {}),
      });
      reviews.push(review);
      writePartialModelReviewBatch(partialOutPath, snapshot("partial"), { rootDir });
      if (typeof onProgress === "function") {
        onProgress({
          event: "reviewer_finished",
          role_key: reviewer.role_key,
          status: review.status || "unknown",
          skipped_reason: review.skipped_reason || "",
          error: review.error || "",
          seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        });
      }
    }
  }

  const completed = snapshot(executeModels ? "completed" : "not_executed");
  writePartialModelReviewBatch(partialOutPath, completed, { rootDir });
  return completed;
}

export function writeModelReviewBatch(batch, {
  rootDir = process.cwd(),
  outPath = "reviews/model_review_batch_latest.json",
} = {}) {
  const absPath = path.resolve(rootDir, outPath);
  atomicWriteText(absPath, `${JSON.stringify(batch, null, 2)}\n`);
  return absPath;
}
