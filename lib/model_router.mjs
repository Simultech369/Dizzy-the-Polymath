import crypto from "crypto";
import net from "net";

function env(name, fallback = "") {
  const v = process.env[name];
  return (v === undefined || v === null || String(v).trim() === "") ? fallback : String(v);
}

function normalizeBackend(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "openrouter") return "openai_compat";
  if (raw === "gemini" || raw === "openai_compat") return raw;
  return "";
}

function normalizeId(value, fallback = "") {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return fallback;
  const raw = trimmed.toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "");
  return raw || trimmed;
}

function defaultOllamaBaseUrl() {
  return String(env("OLLAMA_BASE_URL", "")).trim() || "http://127.0.0.1:11434/v1";
}

function hostnameForBaseUrl(baseUrl) {
  try {
    return new URL(String(baseUrl || "").trim()).hostname;
  } catch {
    return "";
  }
}

function hostMatches(host, suffix) {
  const h = String(host || "").trim().toLowerCase();
  const s = String(suffix || "").trim().toLowerCase();
  return h === s || h.endsWith(`.${s}`);
}

export const VALID_DATA_BOUNDARIES = Object.freeze([
  "google_gemini_api",
  "openai_compatible_api",
  "local_machine",
  "private_lan",
  "internal_only",
  "filtered_carryover",
  "none",
]);

export const VALID_COST_BANDS = Object.freeze([
  "free_local",
  "free",
  "low",
  "standard",
  "unknown",
]);

export const VALID_MODEL_ORIGIN_RISKS = Object.freeze([
  "low",
  "medium",
  "high",
  "unknown",
]);

export const VALID_BLOCKED_REASONS = Object.freeze([
  "local_offline_cloud_blocked",
  "private_zone_cloud_disallowed",
  "redirect_to_cloud_disallowed",
  "provider_network_offline",
  "provider_http_error",
  "chat_backend_not_configured",
  "no_model_execution",
  "tool_only_no_model",
  "provider_call_failed",
  "provider_execution_failed",
  "post_model_parse_failed",
  "post_model_policy_failed",
  "post_model_write_failed",
  "invalid_configuration",
  "fallback_paused_global_limit",
  "fallback_paused_conversation_limit",
  "invalid_url_format",
  "trust_zone_blocks_repo_retrieval",
  "security_exception_non_loopback",
  "security_exception_non_private_lan",
  "ollama_weight_integrity_blocked",
  "other",
]);

/**
 * 8-division router roster. This is route metadata, not operator authority.
 */
export const EIGHT_DIVISIONS_ROSTER = Object.freeze({
  DIV_I: {
    id: "DIV_I",
    name: "Division I: Non-Transformer & Continuous Dynamics",
    roles: {
      liquid_dynamics_critic: {
        primary: "liquid-ai/lfm-40b",
        fallbacks: ["lfm3:1.7b", "gemma3:4b"],
        description: "Continuous-time state and sequence dynamics modeling",
      },
    },
  },
  DIV_II: {
    id: "DIV_II",
    name: "Division II: Program Synthesis & Code Foundations",
    roles: {
      program_synthesis_specialist: { primary: "poolside/laguna-s-2.1", fallbacks: ["poolside/laguna-xs-2.1", "qwen2.5-coder:7b"], description: "Execution-guided program synthesis (Poolside Laguna 2.1 family)" },
      code_synthesizer_32b: { primary: "qwen-2.5-coder-32b", fallbacks: ["codestral-22b", "qwen2.5-coder:7b"], description: "Multi-file code synthesis" },
      devstral_specialist: { primary: "devstral-small", fallbacks: ["codestral-22b", "qwen2.5-coder:7b"], description: "Codebase refactoring and bug hunting" },
      repository_ingestor: { primary: "qwen/qwen3.6-27b", fallbacks: ["deepseek-coder-v2:16b", "qwen2.5-coder:7b"], description: "Long-context cross-file dependency mapping" },
      technical_search_engineer: { primary: "deepseek-coder-v2:16b", fallbacks: ["starcoder2-15b"], description: "Technical Q&A and algorithm synthesis" },
      python_script_automator: { primary: "qwen2.5-coder:7b", fallbacks: ["deepseek-coder-v2:16b"], description: "Python and automation script specialist" },
      bigcode_foundation: { primary: "starcoder2-15b", fallbacks: ["codegemma-7b"], description: "Open-community code generation foundation" },
      local_code_probe: { primary: "codegemma-7b", fallbacks: ["qwen2.5-coder:7b"], description: "Lightweight Google open code model probe" },
      junsong_hf_specialist: { primary: "junsong-hf", fallbacks: ["codegemma-7b"], description: "Fine-tuned open-source code & reasoning checkpoints" },
    },
  },
  DIV_III: {
    id: "DIV_III",
    name: "Division III: Adversarial & Security Red-Team",
    roles: {
      adversarial_critic: { primary: "x-ai/grok-3", fallbacks: ["nvidia/nemotron-70b", "llama-audit:latest"], description: "Unfiltered edge-case hunting and security auditing" },
      redteam_security_harness: { primary: "promptfoo", fallbacks: ["llama-audit:latest"], description: "Automated prompt injection & schema drift security fuzzer" },
      deepgrove_code_auditor: { primary: "deepgrove", fallbacks: ["llama-audit:latest"], description: "Codebase vulnerability detection" },
      inclusion_audit_critic: { primary: "inclusion-ai", fallbacks: ["llama-audit:latest"], description: "Governance and financial security auditor" },
      "alignment_&_reward_critic": { primary: "nvidia/nemotron-70b", fallbacks: ["llama-audit:latest"], description: "RLHF alignment & safety reward critic" },
      local_security_auditor: { primary: "llama-audit:latest", fallbacks: ["gemma3:4b"], description: "Custom local audit Modelfile" },
    },
  },
  DIV_IV: {
    id: "DIV_IV",
    name: "Division IV: Chain-of-Thought & Logic",
    roles: {
      chain_of_thought_critic: { primary: "deepseek-r1", fallbacks: ["deepseek-r1:7b"], description: "Deep math & algorithmic reasoning" },
      deliberate_reasoning_probe: { primary: "openai/o3-mini", fallbacks: ["openai/o3", "deepseek-r1:7b"], description: "Multi-step reasoning probes" },
      moe_logic_titan: { primary: "deepseek-v3", fallbacks: ["deepseek-r1"], description: "MoE universal logic" },
    },
  },
  DIV_V: {
    id: "DIV_V",
    name: "Division V: Multimodal & Asian Frontier Labs",
    roles: {
      tencent_hy3_synthesizer: { primary: "hy3", fallbacks: ["glm4:latest"], description: "Multi-task code & math synthesis" },
      multimodal_step_reasoner: { primary: "stepfun-step-2", fallbacks: ["mimo"], description: "Multi-step visual & procedural reasoning" },
      mimo_edge_reasoner: { primary: "mimo", fallbacks: ["gemma3:4b"], description: "Compact edge & multimodal reasoning" },
      zero_foundation_model: { primary: "yi:latest", fallbacks: ["glm4:latest"], description: "01.AI Yi foundation model series" },
      minimax_long_context: { primary: "minimax-m1", fallbacks: ["glm4:latest"], description: "High-speed long-context reasoning" },
      kimi_128k_reasoner: { primary: "moonshot-k2", fallbacks: ["minimax-m1"], description: "Cloud-only long-context reasoning (not a local seat)" },
    },
  },
  DIV_VI: {
    id: "DIV_VI",
    name: "Division VI: Systems Architects & High-Judgment Judges",
    roles: {
      systems_architect: { primary: "claude-sonnet-4", fallbacks: ["gpt-5", "gemma3:4b"], description: "Architecture and code hygiene judge" },
      universal_judge: { primary: "gpt-5", fallbacks: ["claude-sonnet-4", "gemma3:4b"], description: "Universal execution judge" },
      context_grounding_judge: { primary: "gemini-2.5-pro", fallbacks: ["gemini-2.5-flash"], description: "Long-context retrieval & system prompt grounding" },
      open_weights_titan: { primary: "llama-3.3-70b-versatile", fallbacks: ["llama-3.1-8b-instant"], description: "Open-weights consensus tier" },
      schema_compliance_auditor: { primary: "command-r-plus", fallbacks: ["gpt-5"], description: "Structured JSON schema & RAG auditor" },
      abacus_reasoning_judge: { primary: "smaug-72b", fallbacks: ["deepseek-r1"], description: "Fine-tuned reasoning critic" },
      long_context_architect: { primary: "gemini-2.5-pro", fallbacks: ["claude-sonnet-4"], description: "Long-context architecture judge" },
    },
  },
  DIV_VII: {
    id: "DIV_VII",
    name: "Division VII: Local Offline Resident Ensemble",
    roles: {
      lfm3_local: { primary: "lfm3:1.7b", fallbacks: ["gemma3:4b"], description: "Fast edge tri-hybrid local chat and triage seat (Liquid AI LFM3 1.7B)" },
      gemma3_local: { primary: "gemma3:4b", fallbacks: ["gemma3:12b"], description: "Default local synthesizer and judge" },
      qwen_local: { primary: "qwen2.5-coder:7b", fallbacks: ["gemma3:4b"], description: "Fast local code synthesizer" },
      glm4_local: { primary: "glm4:latest", fallbacks: ["gemma3:4b"], description: "Local GLM-4 open-weight synthesis and review seat" },
      r1_local: { primary: "deepseek-r1:7b", fallbacks: ["deepseek-r1:1.5b"], description: "Local chain-of-thought logic critic" },
      mistral_local: { primary: "mistral:latest", fallbacks: ["gemma3:4b"], description: "Local instruction follower" },
    },
  },
  DIV_VIII: {
    id: "DIV_VIII",
    name: "Division VIII: Operator-Gated Developer Tool Frameworks",
    roles: {
      git_diff_engine: { primary: "aider", fallbacks: ["qwen2.5-coder:7b"], description: "Surgical multi-file diff generation & clean commit formatting" },
      prompt_compiler: { primary: "dspy", fallbacks: ["systems_architect"], description: "Operator-reviewed prompt compilation from execution traces" },
      github_issue_resolver: { primary: "swe-agent", fallbacks: ["devstral_specialist"], description: "Repo navigation & test suite execution" },
      sandbox_executor: { primary: "openhands", fallbacks: ["mistral:latest"], description: "Isolated container/loopback sandbox execution engine" },
    },
  },
});

export const COUNCIL_SELECTION_HARNESSES = Object.freeze({
  native_chat: Object.freeze({
    harness_id: "native_chat",
    label: "Native Chat Dispatch",
    description: "Current chat adapter path with routing-policy receipts",
    implemented: true,
    task_class: "chat",
    response_contract: "text.v1",
  }),
  dizzy_json_review: Object.freeze({
    harness_id: "dizzy_json_review",
    label: "Bounded JSON Reviewer",
    description: "Review-model harness; not exposed through dashboard chat yet",
    implemented: false,
    blocked_reason: "review_harness_not_wired_to_chat_selection",
  }),
});

const EXECUTABLE_LOCAL_SEATS = Object.freeze({
  lfm3_local: Object.freeze({
    seat_id: "lfm3_local",
    label: "Liquid LFM3 1.7B Local",
    division_key: "DIV_VII",
    model_id: "lfm3:1.7b",
    adapter: "ollama",
    backend: "openai_compat",
    provider_boundary: "local_machine",
    seat_class: "local_open_weight",
    baseline_role: "local_open_weight",
    latency_tier: "fast_edge",
    license_class: "custom_community",
    license_note: "LFM Open License v1.0 (Apache-2.0-derived; royalty-free commercial use under $10M annual revenue)",
  }),
  gemma3_local: Object.freeze({
    seat_id: "gemma3_local",
    label: "Gemma 3 Local",
    division_key: "DIV_VII",
    model_id: "gemma3:4b",
    adapter: "ollama",
    backend: "openai_compat",
    provider_boundary: "local_machine",
    seat_class: "local_open_weight",
    baseline_role: "local_open_weight",
    latency_tier: "medium_local",
    license_class: "custom_community",
    license_note: "Gemma Terms of Use (commercial use allowed; review redistribution & output terms)",
  }),
  qwen_local: Object.freeze({
    seat_id: "qwen_local",
    label: "Qwen Coder Local",
    division_key: "DIV_VII",
    model_id: "qwen2.5-coder:7b",
    adapter: "ollama",
    backend: "openai_compat",
    provider_boundary: "local_machine",
    seat_class: "local_open_weight",
    baseline_role: "local_open_weight",
    latency_tier: "slow_cpu_7b",
    license_class: "permissive_mit_apache",
    license_note: "Apache-2.0 open weights",
  }),
  glm4_local: Object.freeze({
    seat_id: "glm4_local",
    label: "GLM-4 Local",
    division_key: "DIV_VII",
    model_id: "glm4:latest",
    adapter: "ollama",
    backend: "openai_compat",
    provider_boundary: "local_machine",
    seat_class: "local_open_weight",
    baseline_role: "local_open_weight",
    latency_tier: "slow_cpu_7b",
    license_class: "permissive_mit_apache",
    license_note: "GLM-4 open weights (verify exact tag license card before commercial redistribution)",
  }),
  llama_audit_local: Object.freeze({
    seat_id: "llama_audit_local",
    label: "Llama Audit Local",
    division_key: "DIV_VII",
    model_id: "llama-audit:latest",
    adapter: "ollama",
    backend: "openai_compat",
    provider_boundary: "local_machine",
    seat_class: "local_open_weight",
    baseline_role: "local_open_weight",
    latency_tier: "slow_cpu_7b",
    license_class: "custom_community",
    license_note: "Llama Community License (attribution & non-Llama output-training restrictions apply)",
  }),
  r1_local: Object.freeze({
    seat_id: "r1_local",
    label: "DeepSeek R1 Local",
    division_key: "DIV_VII",
    model_id: "deepseek-r1:7b",
    adapter: "ollama",
    backend: "openai_compat",
    provider_boundary: "local_machine",
    seat_class: "local_open_weight",
    baseline_role: "local_open_weight",
    latency_tier: "very_slow_cpu_reasoning",
    license_class: "permissive_mit_apache",
    license_note: "MIT open weights (distilled checkpoint)",
    native_chat_enabled: false,
    blocked_reason: "reasoning_adapter_required",
  }),
  mistral_local: Object.freeze({
    seat_id: "mistral_local",
    label: "Mistral Local",
    division_key: "DIV_VII",
    model_id: "mistral:latest",
    adapter: "ollama",
    backend: "openai_compat",
    provider_boundary: "local_machine",
    seat_class: "local_open_weight",
    baseline_role: "local_open_weight",
    latency_tier: "slow_cpu_7b",
    license_class: "permissive_mit_apache",
    license_note: "Apache-2.0 open weights",
  }),
});

export function normalizeCouncilSelection(selection = {}) {
  const src = selection && typeof selection === "object" && !Array.isArray(selection) ? selection : {};
  const rawSeat = src.seat_id ?? src.seat;
  const rawModel = src.model_id ?? src.model;
  const rawHarness = src.harness_id ?? src.harness;
  return {
    seat_id: rawSeat !== undefined && rawSeat !== null ? normalizeId(rawSeat) : "",
    model_id: rawModel !== undefined && rawModel !== null ? String(rawModel).trim() : "",
    harness_id: normalizeId(rawHarness ?? "native_chat", "native_chat"),
  };
}

export function getCouncilSelectionOptions() {
  const harness = COUNCIL_SELECTION_HARNESSES.native_chat;
  return Object.values(EXECUTABLE_LOCAL_SEATS).map((seat) => ({
    seat_id: seat.seat_id,
    label: seat.label,
    division_key: seat.division_key,
    model_id: seat.model_id,
    harness_id: harness.harness_id,
    harness_label: harness.label,
    adapter: seat.adapter,
    backend: seat.backend,
    provider_boundary: seat.provider_boundary,
    seat_class: seat.seat_class,
    latency_tier: seat.latency_tier || "unknown",
    license_class: seat.license_class || "unknown",
    license_note: seat.license_note || "",
    evidence_state: "configured_unverified",
    authority: "operator_requested_not_availability_proof",
    enabled: seat.native_chat_enabled !== false,
    blocked_reason: seat.native_chat_enabled === false ? (seat.blocked_reason || "seat_not_enabled_for_native_chat") : "",
  }));
}

const COUNCIL_REVIEW_SEAT_IDS = Object.freeze([
  "lfm3_local",
  "qwen_local",
  "glm4_local",
  "mistral_local",
  "gemma3_local",
  "llama_audit_local",
]);

export const LATENCY_TIER_REVIEW_BUDGETS = Object.freeze({
  fast_edge: Object.freeze({
    latency_tier: "fast_edge",
    timeout_ms: 90_000,
    max_diff_chars: 6_000,
    max_tokens: 900,
    max_findings: 3,
  }),
  medium_local: Object.freeze({
    latency_tier: "medium_local",
    timeout_ms: 150_000,
    max_diff_chars: 4_500,
    max_tokens: 800,
    max_findings: 3,
  }),
  slow_cpu_7b: Object.freeze({
    latency_tier: "slow_cpu_7b",
    timeout_ms: 180_000,
    max_diff_chars: 4_000,
    max_tokens: 750,
    max_findings: 3,
  }),
  very_slow_cpu_reasoning: Object.freeze({
    latency_tier: "very_slow_cpu_reasoning",
    timeout_ms: 240_000,
    max_diff_chars: 3_000,
    max_tokens: 1_200,
    max_findings: 2,
  }),
  unknown: Object.freeze({
    latency_tier: "unknown",
    timeout_ms: 180_000,
    max_diff_chars: 4_500,
    max_tokens: 800,
    max_findings: 3,
  }),
});

export function getSeatReviewBudget(seatOrTier = "unknown") {
  const hasOwn = Object.prototype.hasOwnProperty;
  let tierKey = "unknown";
  if (typeof seatOrTier === "string") {
    tierKey = hasOwn.call(EXECUTABLE_LOCAL_SEATS, seatOrTier)
      ? (EXECUTABLE_LOCAL_SEATS[seatOrTier]?.latency_tier || "unknown")
      : seatOrTier;
  } else if (seatOrTier && typeof seatOrTier === "object") {
    const seatId = String(seatOrTier.seat_id || "");
    tierKey = seatOrTier.latency_tier
      || (hasOwn.call(EXECUTABLE_LOCAL_SEATS, seatId) ? EXECUTABLE_LOCAL_SEATS[seatId]?.latency_tier : "unknown")
      || "unknown";
  }
  const normalized = String(tierKey || "unknown").trim().toLowerCase();
  const base = hasOwn.call(LATENCY_TIER_REVIEW_BUDGETS, normalized)
    ? LATENCY_TIER_REVIEW_BUDGETS[normalized]
    : LATENCY_TIER_REVIEW_BUDGETS.unknown;
  return { ...base };
}

export function getCouncilReviewSelectionOptions() {
  const harness = COUNCIL_SELECTION_HARNESSES.dizzy_json_review;
  return COUNCIL_REVIEW_SEAT_IDS
    .map((seatId) => EXECUTABLE_LOCAL_SEATS[seatId])
    .filter(Boolean)
    .map((seat) => ({
      seat_id: seat.seat_id,
      label: seat.label,
      division_key: seat.division_key,
      model_id: seat.model_id,
      harness_id: harness.harness_id,
      harness_label: harness.label,
      adapter: seat.adapter,
      backend: seat.backend,
      provider_boundary: seat.provider_boundary,
      seat_class: seat.seat_class,
      latency_tier: seat.latency_tier || "unknown",
      review_budget: getSeatReviewBudget(seat),
      evidence_state: "configured_unverified",
      authority: "advisory_supplied_evidence_review_only",
      enabled: true,
      blocked_reason: "",
    }));
}

export function resolveCouncilSelection(selection = {}) {
  const normalized = normalizeCouncilSelection(selection);
  if (!normalized.seat_id && !normalized.model_id && (!normalized.harness_id || normalized.harness_id === "native_chat")) {
    return { ok: false, empty: true, reason: "selection_not_requested" };
  }

  const harness = COUNCIL_SELECTION_HARNESSES[normalized.harness_id];
  if (!harness) return { ok: false, reason: "unknown_harness", selection: normalized };
  if (harness.implemented !== true) return { ok: false, reason: harness.blocked_reason || "harness_not_implemented", selection: normalized };

  const seatById = normalized.seat_id && Object.prototype.hasOwnProperty.call(EXECUTABLE_LOCAL_SEATS, normalized.seat_id)
    ? EXECUTABLE_LOCAL_SEATS[normalized.seat_id]
    : null;
  if (normalized.seat_id && !seatById) return { ok: false, reason: "unknown_seat", selection: normalized };
  const seatByModel = normalized.model_id
    ? Object.values(EXECUTABLE_LOCAL_SEATS).find((candidate) => candidate.model_id === normalized.model_id)
    : null;
  if (normalized.seat_id && normalized.model_id && seatById && seatByModel && seatById.seat_id !== seatByModel.seat_id) {
    return { ok: false, reason: "seat_model_mismatch", selection: normalized };
  }
  const seat = seatById || seatByModel;
  if (!seat) return { ok: false, reason: "unknown_seat", selection: normalized };
  if (normalized.harness_id === "native_chat" && seat.native_chat_enabled === false) {
    return { ok: false, reason: seat.blocked_reason || "seat_not_enabled_for_native_chat", selection: normalized };
  }
  if (normalized.model_id && normalized.model_id !== seat.model_id) {
    return { ok: false, reason: "seat_model_mismatch", selection: normalized };
  }

  const baseUrl = defaultOllamaBaseUrl();
  const classifiedBaseUrl = classifyOpenAICompatBaseUrl(baseUrl);
  if (classifiedBaseUrl.provider !== "ollama") {
    return { ok: false, reason: "local_seat_requires_loopback_or_private_lan_ollama", selection: normalized };
  }
  if (classifiedBaseUrl.isPrivateLan && env("DIZZY_ALLOW_LAN_LOCAL_BACKEND") !== "1") {
    return { ok: false, reason: "local_seat_private_lan_requires_opt_in", selection: normalized };
  }
  const routeId = `${seat.adapter}:${seat.model_id}`;
  return {
    ok: true,
    selection: normalized,
    seat_id: seat.seat_id,
    seat_label: seat.label,
    model_id: seat.model_id,
    harness_id: harness.harness_id,
    harness_label: harness.label,
    backend: seat.backend,
    adapter: seat.adapter,
    base_url: baseUrl,
    api_key: "local_nop",
    route_id: routeId,
    provider_boundary: classifiedBaseUrl.isLoopback ? "local_machine" : "private_lan",
    seat_class: seat.seat_class,
    evidence_state: "configured_unverified",
    authority: "operator_requested_not_availability_proof",
  };
}

export function resolveCouncilReviewSelection(selection = {}) {
  const normalized = normalizeCouncilSelection(selection);
  if (!normalized.seat_id && !normalized.model_id && (!normalized.harness_id || normalized.harness_id === "native_chat")) {
    return { ok: false, empty: true, reason: "selection_not_requested", selection: normalized };
  }

  if (normalized.harness_id !== "dizzy_json_review") {
    return { ok: false, reason: "harness_not_supported_for_local_review", selection: normalized };
  }

  const harness = COUNCIL_SELECTION_HARNESSES.dizzy_json_review;
  const reviewSeats = COUNCIL_REVIEW_SEAT_IDS
    .map((seatId) => EXECUTABLE_LOCAL_SEATS[seatId])
    .filter(Boolean);
  const seatById = normalized.seat_id
    ? reviewSeats.find((candidate) => candidate.seat_id === normalized.seat_id)
    : null;
  if (normalized.seat_id && !seatById) return { ok: false, reason: "unknown_review_seat", selection: normalized };
  const seatByModel = normalized.model_id
    ? reviewSeats.find((candidate) => candidate.model_id === normalized.model_id)
    : null;
  if (normalized.seat_id && normalized.model_id && seatById && seatByModel && seatById.seat_id !== seatByModel.seat_id) {
    return { ok: false, reason: "seat_model_mismatch", selection: normalized };
  }
  const seat = seatById || seatByModel;
  if (!seat) return { ok: false, reason: "unknown_review_seat", selection: normalized };
  if (normalized.model_id && normalized.model_id !== seat.model_id) {
    return { ok: false, reason: "seat_model_mismatch", selection: normalized };
  }

  const baseUrl = defaultOllamaBaseUrl();
  const classifiedBaseUrl = classifyOpenAICompatBaseUrl(baseUrl);
  if (classifiedBaseUrl.provider !== "ollama") {
    return { ok: false, reason: "local_review_requires_loopback_or_private_lan_ollama", selection: normalized };
  }
  if (classifiedBaseUrl.isPrivateLan && env("DIZZY_ALLOW_LAN_LOCAL_BACKEND") !== "1") {
    return { ok: false, reason: "local_review_private_lan_requires_opt_in", selection: normalized };
  }
  return {
    ok: true,
    selection: normalized,
    seat_id: seat.seat_id,
    seat_label: seat.label,
    model_id: seat.model_id,
    harness_id: harness.harness_id,
    harness_label: harness.label,
    backend: seat.backend,
    adapter: seat.adapter,
    base_url: baseUrl,
    api_key: "local_nop",
    route_id: `${seat.adapter}:${seat.model_id}`,
    provider_boundary: classifiedBaseUrl.isLoopback ? "local_machine" : "private_lan",
    seat_class: seat.seat_class,
    latency_tier: seat.latency_tier || "unknown",
    review_budget: getSeatReviewBudget(seat),
    evidence_state: "configured_unverified",
    authority: "advisory_supplied_evidence_review_only",
  };
}

export function isLoopbackHost(host) {
  const raw = String(host || "").trim().toLowerCase();
  const h = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (h === "localhost") return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) return h === "127.0.0.1";
  if (ipVer === 6) return h === "::1";
  return false;
}

export function isPrivateLanHost(host) {
  const raw = String(host || "").trim().toLowerCase();
  const h = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    if (h.startsWith("10.")) return true;
    if (h.startsWith("192.168.")) return true;
    if (h.startsWith("169.254.")) return true;
    if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h)) return true;
    return false;
  }
  if (ipVer === 6) {
    if (/^f[cd][0-9a-f]{2}:/i.test(h)) return true;
    if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
    return false;
  }
  return false;
}

export function isRemoteCloudBackend(backend, baseUrl = "") {
  const b = String(backend || "").trim().toLowerCase();
  if (b === "gemini") return true;
  if (b === "openai_compat" || b === "openrouter") {
    const urlStr = String(baseUrl || "").trim();
    if (!urlStr) return true;
    try {
      const urlObj = new URL(urlStr);
      const host = urlObj.hostname;
      return !isLoopbackHost(host) && !isPrivateLanHost(host);
    } catch {
      return true;
    }
  }
  return false;
}

export function classifyOpenAICompatBaseUrl(baseUrl = "") {
  const raw = String(baseUrl || "").trim();
  const host = hostnameForBaseUrl(raw);
  if (!host) {
    return { provider: "unknown", host: "", isLoopback: false, isPrivateLan: false, isLocalHost: false };
  }

  const lowerHost = host.toLowerCase();
  const isLoopback = isLoopbackHost(lowerHost);
  const isPrivateLan = isPrivateLanHost(lowerHost);
  const isLocalHost = isLoopback || isPrivateLan;
  if (isLocalHost) {
    return { provider: "ollama", host: lowerHost, isLoopback, isPrivateLan, isLocalHost };
  }
  if (hostMatches(lowerHost, "openrouter.ai")) {
    return { provider: "openrouter", host: lowerHost, isLoopback, isPrivateLan, isLocalHost };
  }
  if (hostMatches(lowerHost, "groq.com")) {
    return { provider: "groq", host: lowerHost, isLoopback, isPrivateLan, isLocalHost };
  }
  return { provider: "generic", host: lowerHost, isLoopback, isPrivateLan, isLocalHost };
}

export function normalizeOpenAICompatModelForBaseUrl({ baseUrl = "", model = "", localFallbackModel = "gemma3:4b" } = {}) {
  const m = String(model || "").trim();
  if (!m) return "";

  const { provider } = classifyOpenAICompatBaseUrl(baseUrl);
  if (provider === "ollama") {
    if (
      m.includes("/") ||
      m.toLowerCase().includes("openrouter") ||
      m.toLowerCase().includes("gemini") ||
      m.toLowerCase().includes("groq")
    ) {
      return String(localFallbackModel || "gemma3:4b").trim() || "gemma3:4b";
    }
    return m;
  }

  if (provider === "openrouter") {
    if (m === "qwen/qwen-2.5-coder-32b-instruct" || m === "qwen/qwen3-32b" || m === "qwen3-32b") {
      return "openrouter/auto";
    }
    return m;
  }

  if (provider === "groq") {
    if (m === "qwen/qwen-2.5-coder-32b-instruct" || m === "qwen/qwen3-32b" || m === "qwen3-32b") {
      return "qwen-2.5-coder-32b";
    }
    return m;
  }

  if (m === "qwen/qwen3-32b" || m === "qwen3-32b") {
    return "qwen/qwen-2.5-coder-32b-instruct";
  }
  return m;
}

export function resolveOpenAICompatTimeoutMs({ baseUrl = "", timeoutMs, remoteDefaultMs = 20000, localDefaultMs = 120000 } = {}) {
  const requested = Number(timeoutMs);
  const { isLocalHost } = classifyOpenAICompatBaseUrl(baseUrl);
  const fallback = isLocalHost ? localDefaultMs : remoteDefaultMs;
  const floor = isLocalHost ? 10000 : 1000;
  return Math.max(floor, Number.isFinite(requested) && requested > 0 ? requested : fallback);
}

export function computePromptPrefixHash(systemPrompt) {
  const prefix = String(systemPrompt || "").slice(0, 512).trim();
  if (!prefix) return "none";
  return crypto.createHash("sha256").update(prefix).digest("hex").slice(0, 16);
}

export function evaluateLocalIsolationPolicy({ trustZone, dataBoundary, isLocalBackend }) {
  const isPrivateZone = trustZone === "private_self";
  const isInternalBoundary = dataBoundary === "internal_only" || dataBoundary === "local_machine" || dataBoundary === "private_lan";
  const isLocal = Boolean(isLocalBackend) || String(env("DIZZY_CHAT_BACKEND", "")).trim().toLowerCase() === "local";

  const isLocalIsolationRequired = isLocal || isPrivateZone || isInternalBoundary;

  return {
    isLocalIsolationRequired,
    allowCloudFallback: !isLocalIsolationRequired,
    blockedReason: isLocalIsolationRequired ? "local_offline_cloud_blocked" : "",
  };
}

export function getDivisionForRole(roleKey) {
  const r = String(roleKey || "").trim().toLowerCase();
  for (const [divKey, divInfo] of Object.entries(EIGHT_DIVISIONS_ROSTER)) {
    if (divInfo.roles[r] || divInfo.roles[roleKey]) {
      return {
        division_key: divKey,
        division_name: divInfo.name,
        role_key: roleKey,
        role_info: divInfo.roles[r] || divInfo.roles[roleKey],
      };
    }
  }
  return null;
}

export function resolveDivisionModelRoute(roleKey, options = {}) {
  const divMatch = getDivisionForRole(roleKey);
  if (!divMatch) {
    // Fallback to legacy chat/utility route
    const legacyRoute = getModelRoute(roleKey);
    return {
      ok: false,
      role: roleKey,
      division: "DIV_VII",
      primary_model: "gemma3:4b",
      fallbacks: ["qwen2.5-coder:7b"],
      backend: legacyRoute.backend || "openai_compat",
      data_boundary: "local_machine",
    };
  }

  const roleInfo = divMatch.role_info;
  const primaryModel = roleInfo.primary;
  const fallbacks = roleInfo.fallbacks || [];

  let backend = "openai_compat";
  let dataBoundary = "openai_compatible_api";

  if (primaryModel.includes("gemini")) {
    backend = "gemini";
    dataBoundary = "google_gemini_api";
  } else if (
    divMatch.division_key === "DIV_VII"
    || /:(?:latest|\d+(?:\.\d+)?[bm](?:-[a-z0-9._-]+)?|q\d[a-z0-9._-]*)$/i.test(primaryModel)
  ) {
    backend = "ollama";
    dataBoundary = "local_machine";
  } else if (["aider", "dspy", "swe-agent", "openhands", "promptfoo"].includes(primaryModel.toLowerCase())) {
    backend = "framework";
    dataBoundary = "local_machine";
  }

  return {
    ok: true,
    role: divMatch.role_key,
    division_key: divMatch.division_key,
    division_name: divMatch.division_name,
    primary_model: primaryModel,
    fallbacks,
    description: roleInfo.description,
    backend,
    data_boundary: dataBoundary,
  };
}

export function getModelRoute(role = "chat") {
  const r = String(role || "chat").trim().toLowerCase();

  // Check if role is an 8-Division specialized role
  const divMatch = getDivisionForRole(r);
  if (divMatch) {
    const route = resolveDivisionModelRoute(r);
    return {
      role: r,
      division: divMatch.division_key,
      backend: route.backend,
      primary_model: route.primary_model,
      reason: `division:${divMatch.division_key}`,
      log: `${r}:${route.backend}:division:${divMatch.division_key}`,
    };
  }

  const normalizedRole = r === "utility" ? "utility" : "chat";
  if (String(env("DIZZY_CHAT_BACKEND", "")).trim().toLowerCase() === "local") {
    return {
      role: normalizedRole,
      backend: "openai_compat",
      reason: "local_backend_mapped_to_ollama",
      log: `${normalizedRole}:openai_compat:local_backend_mapped_to_ollama`,
    };
  }

  const chatBackend = normalizeBackend(env("DIZZY_CHAT_BACKEND", ""));
  const utilityBackend = normalizeBackend(env("DIZZY_UTILITY_BACKEND", "")) || chatBackend;
  const backend = normalizedRole === "utility" ? utilityBackend : chatBackend;
  const reason = normalizedRole === "utility"
    ? (utilityBackend === chatBackend ? "utility_uses_chat_backend" : "utility_backend_override")
    : "chat_backend";

  return {
    role: normalizedRole,
    backend,
    reason: `cloud:${reason}`,
    log: `${normalizedRole}:${backend || "none"}:cloud:${reason}`,
  };
}

export function getOpenAICompatModelForRoute(route) {
  if (route?.primary_model) return route.primary_model;
  if (route?.role === "utility") {
    return String(env("DIZZY_UTILITY_OPENAI_COMPAT_MODEL", env("OPENAI_COMPAT_MODEL", ""))).trim();
  }
  return String(env("OPENAI_COMPAT_MODEL", "")).trim();
}

export function getGeminiModelForRoute(route) {
  if (route?.primary_model && route.primary_model.includes("gemini")) return route.primary_model;
  if (route?.role === "utility") {
    return String(env("DIZZY_UTILITY_GEMINI_MODEL", env("GEMINI_MODEL", "gemini-1.5-flash"))).trim();
  }
  return String(env("GEMINI_MODEL", "gemini-1.5-flash")).trim();
}

export function getChosenModelString(role = "chat") {
  const route = getModelRoute(role);
  if (route.primary_model) return `${route.backend}:${route.primary_model}`;
  if (String(env("DIZZY_CHAT_BACKEND", "")).trim().toLowerCase() === "local") {
    const localModel = String(env("OLLAMA_MODEL", "gemma3:4b")).trim();
    return `openai_compat:${localModel}`;
  }
  if (!route.backend) return "none:chat_backend_not_configured";
  if (route.backend === "gemini") {
    return `gemini:${getGeminiModelForRoute(route)}`;
  }
  if (route.backend === "openai_compat") {
    const baseUrl = String(env("DIZZY_CHAT_BACKEND", "")).trim().toLowerCase() === "local"
      ? env("OLLAMA_BASE_URL", "http://127.0.0.1:11434/v1")
      : env("OPENAI_COMPAT_BASE_URL", "");
    const model = normalizeOpenAICompatModelForBaseUrl({
      baseUrl,
      model: getOpenAICompatModelForRoute(route),
      localFallbackModel: env("OLLAMA_MODEL", "gemma3:4b"),
    });
    return `openai_compat:${model}`;
  }
  return "unknown:default";
}

export function getAllDivisions() {
  return EIGHT_DIVISIONS_ROSTER;
}

export function getAllRoles() {
  const allRoles = {};
  for (const divInfo of Object.values(EIGHT_DIVISIONS_ROSTER)) {
    Object.assign(allRoles, divInfo.roles);
  }
  return allRoles;
}
