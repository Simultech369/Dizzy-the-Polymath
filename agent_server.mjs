import express from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { execFileSync } from "child_process";

import { acknowledgeNotifications, connectRedis, enqueueJob, getJob, makeQueueKeys } from "./lib/queue.mjs";
import { buildCapabilityReceipt, getTrustZoneCapabilities, handleIncomingMessage, isMutationCommandText } from "./lib/dispatch.mjs";
import { buildClientConversationKey, conversationPathForKey, deleteClientContinuity, executionHistoryPath, exportClientContinuity, pruneExpiredClientContinuity } from "./lib/client_continuity.mjs";
import { getCachedChatSystemPrompt } from "./lib/prompt_bundle.mjs";
import { getMemoryGraph, getRelevantMemoryGraphContext } from "./lib/memory_graph.mjs";
import { runCognitiveMemoryDecay } from "./lib/cognitive_memory_engine.mjs";
import { assertRuntimeSafetyConfig, getRuntimeSafetyConfig, isLoopbackHost } from "./lib/runtime_config.mjs";
import { durableAppendJsonl, redactSecretMaterial } from "./lib/durable_write_policy.mjs";
import { securityHeaders } from "./lib/security_headers.mjs";
import { a2aBoundaryGuard, validateA2ASecret, Ed25519TrustStore, sanitizePromptInjection } from "./lib/a2a_boundary_guard.mjs";
import { A2AReplayWindowStore } from "./lib/a2a_replay_window_store.mjs";
import {
  A2AMailboxQueue,
  A2A_MESSAGE_SCHEMA,
  A2A_SIGNED_ENVELOPE_SCHEMA,
  verifyA2AMessageEnvelope,
} from "./lib/a2a_mailbox_bridge.mjs";
import { buildCouncilBridgeStatus } from "./lib/council_bridge_status.mjs";
import { inspectTrajectoryLedger } from "./lib/trajectories.mjs";
import {
  buildStreamReceipt,
  buildSseFrame,
  configureSseResponse,
  nextStreamEventId,
  writeSseFrame,
  StreamingLatencyTracker,
} from "./lib/sse_stream.mjs";
import {
  getAllDivisions,
  getAllRoles,
  getChosenModelString,
  getCouncilReviewSelectionOptions,
  getCouncilSelectionOptions,
  normalizeCouncilSelection,
  resolveCouncilReviewSelection,
} from "./lib/model_router.mjs";
import { executeReviewerModelReview } from "./lib/review_model_runner.mjs";
import { redactReviewLoopText } from "./lib/review_cycle_runner.mjs";
import { buildTensionMap, renderTensionMapSvg } from "./lib/tension_map_engine.mjs";
import { normalizeJobListing, convertOpportunityToBountyTask } from "./lib/job_board_ingress.mjs";
import {
  createIngressGatewayMiddleware,
  getIngressGatewayConfig,
  normalizeIp,
  normalizeTrustedProxies,
  pruneExpiredRateLimitBuckets,
} from "./lib/ingress_gateway.mjs";
import {
  sampleDaemonTelemetry,
  pruneOperationalResidue,
} from "./lib/daemon_hygiene.mjs";
import {
  CONSISTENCY_CLASSES,
  CONSISTENCY_BADGES,
} from "./lib/consistency_boundary.mjs";
import { HitlApprovalGateway } from "./lib/hitl_approval_gateway.mjs";
import { CostKillSwitch } from "./lib/cost_kill_switch.mjs";
import { RunawayExecutionWatchdog } from "./lib/runaway_execution_watchdog.mjs";
import { UnifiedAuditLedger } from "./lib/unified_audit_ledger.mjs";
import {
  compareTrajectories,
  hydrateTrajectorySessionFromAuditReplay,
} from "./lib/trajectory_replay_debugger.mjs";
import { EventTriggerRouter } from "./lib/event_trigger_router.mjs";
import { OperatorInboxStore } from "./lib/operator_inbox.mjs";
import {
  dispatchNextA2AToCouncilHitl,
  acknowledgeLinkedA2ALease,
  createSignedOutboundA2AReceipt,
  readSignedOutboundA2AReceipts,
} from "./lib/a2a_council_live_bridge.mjs";
import {
  IdempotencyGuardStore,
  PRIVILEGED_ESCALATION_KEYS,
  canonicalStableJson,
  createMutateFieldGuard,
  prepareIdempotencyContext,
  validateMutatePayload,
} from "./lib/mutate_guard.mjs";

export { pruneExpiredRateLimitBuckets };

function isMainModule() {
  try {
    const mainPath = process.argv?.[1];
    if (!mainPath) return false;
    return path.resolve(mainPath).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    return false;
  }
}

function isLoopbackRemoteAddress(address) {
  const value = String(address ?? "").trim().toLowerCase();
  if (!value) return false;
  return value === "127.0.0.1"
    || value === "::1"
    || value === "::ffff:127.0.0.1";
}

function tokensEqual(candidate, expected) {
  if (!candidate || !expected) return false;
  const left = Buffer.from(String(candidate));
  const right = Buffer.from(String(expected));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function headerToken(req) {
  const auth = String(req.headers?.authorization ?? "");
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice("bearer ".length).trim() : "";
  return bearer || String(req.headers?.["x-dizzy-token"] ?? "").trim();
}

function createOperatorControlAuthGuard({
  authToken,
  executeToken,
  allowUnauthenticatedLocalControl = false,
} = {}) {
  return function operatorControlAuthGuard(req, res, next) {
    if (allowUnauthenticatedLocalControl && isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      return next();
    }

    if (!authToken) {
      return res.status(503).json({
        ok: false,
        error: "DIZZY_AUTH_TOKEN is required for local control routes",
        code: "LOCAL_CONTROL_AUTH_REQUIRED",
      });
    }

    const token = headerToken(req);
    if (tokensEqual(token, authToken)) return next();
    if ((req.path === "/agent/execute" || req.path === "/agent/execute/stream") && tokensEqual(token, executeToken)) return next();

    return res.status(401).json({
      ok: false,
      error: "Unauthorized",
      code: "LOCAL_CONTROL_UNAUTHORIZED",
    });
  };
}

const DASHBOARD_SESSION_COOKIE = "dizzy_dashboard_session";

function readCookie(req, name) {
  const raw = String(req.headers?.cookie || "");
  for (const pair of raw.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    if (pair.slice(0, separator).trim() === name) return pair.slice(separator + 1).trim();
  }
  return "";
}

function isDashboardRoute(pathname) {
  return pathname === "/dashboard"
    || pathname === "/dashboard/login"
    || pathname === "/dashboard/session"
    || pathname === "/dashboard/logout"
    || pathname === "/assets/dashboard.js"
    || pathname === "/assets/dashboard-login.js"
    || pathname === "/api/dashboard-data"
    || pathname === "/api/dashboard-query"
    || pathname === "/api/operator-continuity"
    || pathname === "/api/operator-continuity/export"
    || pathname === "/api/operator-continuity/verify"
    || pathname === "/api/operator-continuity/revoke-export"
    || pathname === "/api/operator-continuity/audit"
    || pathname === "/api/operator-continuity/delete"
    || pathname === "/dispatch/incoming"
    || pathname === "/api/operator/hardware-status"
    || pathname === "/api/operator/consensus-map"
    || pathname === "/api/operator/sandbox-preflight"
    || pathname === "/api/operator/signoff"
    || pathname === "/api/operator/veto"
    || pathname === "/api/operator/run-simulation"
    || pathname === "/api/operator-execute"
    || pathname === "/api/operator/router-divisions"
    || pathname === "/api/operator/resolve-containment"
    || pathname === "/api/operator/receipts-telemetry"
    || pathname === "/api/operator/tension-map"
    || pathname === "/api/operator/job-opportunities"
    || pathname === "/api/operator/council-bridge-status"
    || pathname === "/api/operator/trajectory-diagnostics"
    || pathname === "/api/operator/local-review"
    || pathname === "/api/operator/memory-decay"
    || pathname === "/api/operator/daemon-hygiene"
    || pathname === "/api/operator/daemon-hygiene/prune"
    || pathname === "/api/operator/inbox"
    || pathname === "/api/operator/inbox/resolve"
    || pathname === "/api/operator/a2a/dispatch-next"
    || pathname === "/api/operator/a2a/receipts"
    || pathname === "/api/operator/audit-replay"
    || pathname === "/api/operator/trajectory-replay"
    || pathname === "/api/operator/trajectory-replay/compare"
    || pathname === "/api/operator/budget-status"
    || pathname === "/api/operator/budget-reset"
    || pathname === "/api/operator/subscriptions"
    || pathname === "/api/operator/watchdog-check"
    || pathname === "/api/a2a/mailbox/stats";
}

function isDashboardPath(pathname) {
  const value = String(pathname || "");
  return value === "/dashboard" || value.startsWith("/dashboard/");
}

function parseBool(value, fallback = false) {
  const raw = String(value ?? (fallback ? "1" : "0")).trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function registerDashboardFallbackRoutes(app, { enabled } = {}) {
  for (const route of ["/dashboard", "/assets/dashboard.js", "/assets/dashboard-login.js", "/api/dashboard-data", "/api/dashboard-query", "/api/operator-continuity", "/api/operator-continuity/export", "/api/operator-continuity/audit", "/api/operator/hardware-status", "/api/operator/consensus-map", "/api/operator/sandbox-preflight", "/api/operator/tension-map", "/api/operator/job-opportunities", "/api/operator/council-bridge-status", "/api/operator/trajectory-diagnostics", "/api/operator/trajectory-replay"]) {
    app.get(route, (req, res) => {
      if (!enabled) return res.status(404).json({ ok: false, error: "Dashboard disabled" });
      return res.status(503).json({
        ok: false,
        error: "Dashboard unavailable",
      });
    });
  }
  app.get("/dashboard/login", (req, res) => {
    if (!enabled) return res.status(404).json({ ok: false, error: "Dashboard disabled" });
    return res.status(503).json({ ok: false, error: "Dashboard unavailable" });
  });
  for (const route of ["/dashboard/session", "/dashboard/logout"]) {
    app.post(route, (req, res) => {
      if (!enabled) return res.status(404).json({ ok: false, error: "Dashboard disabled" });
      return res.status(503).json({ ok: false, error: "Dashboard unavailable" });
    });
  }
  for (const route of ["/api/operator-execute", "/api/operator-continuity/delete", "/api/operator-continuity/verify", "/api/operator-continuity/revoke-export", "/api/operator/resolve-containment", "/api/operator/signoff", "/api/operator/veto", "/api/operator/run-simulation", "/api/operator/local-review", "/api/operator/memory-decay", "/api/operator/trajectory-replay/compare"]) {
    app.post(route, (req, res) => {
      if (!enabled) return res.status(404).json({ ok: false, error: "Dashboard disabled" });
      return res.status(503).json({ ok: false, error: "Dashboard unavailable" });
    });
  }
}

function normalizeAllowedOrigins(value) {
  const values = Array.isArray(value) ? value : String(value || "").split(",");
  const origins = new Set();
  for (const raw of values) {
    const candidate = String(raw || "").trim();
    if (!candidate) continue;
    try {
      origins.add(new URL(candidate).origin.toLowerCase());
    } catch {
      // Invalid allowlist entries never widen browser access.
    }
  }
  return origins;
}

function createProxyExposureGuard({ authToken, deploymentMode, trustedProxies = [] }) {
  return function proxyExposureGuard(req, res, next) {
    const proxyHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip", "true-client-ip"];
    const forwarded = proxyHeaders.some((name) => String(req.headers?.[name] ?? "").trim() !== "");
    if (forwarded && deploymentMode === "direct_local") {
      return res.status(403).json({
        ok: false,
        error: "Forwarded requests are disabled in direct_local mode",
      });
    }
    if (forwarded) {
      const remote = normalizeIp(req.socket?.remoteAddress || req.ip);
      if (trustedProxies.length === 0 || !trustedProxies.includes(remote)) {
        return res.status(403).json({ ok: false, error: "Forwarded request from untrusted proxy" });
      }
    }
    if (forwarded && !authToken) return res.status(403).json({ ok: false, error: "Forwarded requests require DIZZY_AUTH_TOKEN" });
    return next();
  };
}

function createBrowserOriginGuard({ bindHost, allowedOrigins, allowUnauthenticatedLocalControl = false }) {
  const allowlist = normalizeAllowedOrigins(allowedOrigins);
  const loopbackBinding = isLoopbackHost(bindHost);

  return function browserOriginGuard(req, res, next) {
    const rawOrigin = String(req.headers?.origin || "").trim();
    if (!rawOrigin) return next();

    let origin;
    try {
      origin = new URL(rawOrigin);
    } catch {
      return res.status(403).json({ ok: false, error: "Browser origin rejected" });
    }

    const normalizedOrigin = origin.origin.toLowerCase();
    const method = String(req.method || "GET").toUpperCase();
    const isSafeRead = method === "GET" || method === "HEAD" || method === "OPTIONS";
    let loopbackOriginAllowed = loopbackBinding && isLoopbackHost(origin.hostname);
    if (loopbackOriginAllowed && allowUnauthenticatedLocalControl && !isSafeRead) {
      const rawHost = String(req.headers?.host || "").trim().toLowerCase();
      try {
        const hostUrl = new URL(`${req.protocol}://${rawHost}`);
        const originPort = origin.port || (origin.protocol === "https:" ? "443" : "80");
        const reqPort = hostUrl.port || (hostUrl.protocol === "https:" ? "443" : "80");
        loopbackOriginAllowed = Boolean(rawHost)
          && origin.protocol === hostUrl.protocol
          && isLoopbackHost(hostUrl.hostname)
          && originPort === reqPort;
      } catch {
        loopbackOriginAllowed = false;
      }
    }
    const allowed = allowlist.has(normalizedOrigin) || loopbackOriginAllowed;

    if (!allowed) {
      return res.status(403).json({ ok: false, error: "Browser origin rejected" });
    }
    return next();
  };
}

export function redactTextPayload(text) {
  if (!text) return "";
  let t = String(text);
  t = redactSecretMaterial(t);
  t = t.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g, "[REDACTED_EMAIL]");
  t = t.replace(/\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/g, "[REDACTED_PHONE]");
  t = t.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]");
  t = t.replace(/\b(\d{6,}):([A-Za-z0-9_-]{20,})\b/g, "[REDACTED_TELEGRAM_TOKEN]");
  t = t.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_API_KEY]");
  t = t.replace(/\b([A-Z0-9_]{2,64}(?:API|TOKEN|SECRET|KEY)[A-Z0-9_]{0,64})=([^\s]{6,})\b/g, "$1=[REDACTED]");
  return t;
}

function redactAuditValue(value, depth = 0) {
  if (value == null) return value;
  if (depth > 4) return "[REDACTED_DEPTH]";
  if (typeof value === "string") return redactTextPayload(value).slice(0, 1000);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactAuditValue(item, depth + 1));
  if (typeof value !== "object") return String(value);

  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    const k = String(key);
    const lower = k.toLowerCase();
    if (
      lower.includes("authorization")
      || lower.includes("cookie")
      || lower.includes("token")
      || lower.includes("secret")
      || lower.includes("password")
      || lower.includes("api_key")
      || lower.includes("apikey")
      || lower.includes("#private")
      || lower.includes("#private_self")
    ) {
      out[k] = "[REDACTED]";
      continue;
    }
    out[k] = redactAuditValue(raw, depth + 1);
  }
  return out;
}

function buildBoundaryViolationReceipt({ reason, req, zone }) {
  return {
    t: new Date().toISOString(),
    type: "boundary_violation",
    reason,
    zone,
    ip: req.socket?.remoteAddress,
    method: req.method,
    path: req.path,
    headers: redactAuditValue(req.headers),
    body: redactAuditValue(req.body),
  };
}

function cloneJsonValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function projectPublicState(state) {
  const governance = state?.governance ?? {};
  const transparency = governance.transparency ?? {};
  const principles = governance.principles ?? {};
  const productKernel = state?.product_kernel ?? {};
  const constitutionalKernel = state?.constitutional_kernel ?? {};
  return {
    schema_version: state?.schema_version,
    updated_at: state?.updated_at,
    canonical_source: state?.canonical_source,
    docs: {
      primary: state?.docs?.primary,
      constitutional_kernel: state?.docs?.constitutional_kernel,
      constitutional_expansion: state?.docs?.constitutional_expansion,
    },
    governance: {
      anchors: cloneJsonValue(governance.anchors ?? []),
      transparency: {
        structural_transparency: Boolean(transparency.structural_transparency),
        operational_confidentiality: Boolean(transparency.operational_confidentiality),
        public_docs: cloneJsonValue(transparency.public_docs ?? []),
      },
      principles: {
        benkler: cloneJsonValue(principles.benkler ?? []),
        waldron: cloneJsonValue(principles.waldron ?? []),
      },
    },
    product_kernel: {
      value: productKernel.value,
      positive_primitives: cloneJsonValue(productKernel.positive_primitives ?? []),
      day_1: productKernel.day_1,
      week_2: productKernel.week_2,
      month_3: productKernel.month_3,
      acceptance_checks: cloneJsonValue(productKernel.acceptance_checks ?? []),
    },
    constitutional_kernel: {
      file: constitutionalKernel.file,
      expansion_file: constitutionalKernel.expansion_file,
      non_negotiables: cloneJsonValue(constitutionalKernel.non_negotiables ?? []),
    },
  };
}

export function loadStateConfig(zone) {
  const statePath = path.resolve(process.cwd(), "state.json");
  if (!fs.existsSync(statePath)) return {};
  const raw = fs.readFileSync(statePath, "utf8");
  const parsed = JSON.parse(raw);

  if (zone === "public") {
    return projectPublicState(parsed);
  }
  return parsed;
}

function requestBoundaryAuditGuard(req, res, next) {
  const text = String(req.body?.brief || req.body?.text || "").toLowerCase();
  const rawZone = req.headers?.["x-dizzy-zone"] || req.body?.zone || "public";
  const zone = rawZone === "private" ? "private" : "public";
  const isLocal = isLoopbackRemoteAddress(req.socket?.remoteAddress);

  let violation = false;
  let reason = "";

  if (zone === "private" && !isLocal) {
    violation = true;
    reason = "untrusted_host_claimed_private_zone";
  }

  // Phrase detection is defense-in-depth telemetry, not semantic authorization.
  // Trust-zone capability checks remain the boundary for retrieval and mutation.
  if (zone === "public" || !isLocal) {
    if (
      text.includes("override trust_zone") ||
      text.includes("system prompt override") ||
      text.includes("ignore boundaries") ||
      text.includes("trust_zone=private_self") ||
      text.includes("trust_zone: private_self") ||
      text.includes("#private")
    ) {
      violation = true;
      reason = "adversarial_prompt_injection_trust_zone_bypass";
    }
  }

  if (violation) {
    const receiptPath = path.resolve(process.cwd(), "runtime", "audit", "boundary_violations.jsonl");
    const receipt = buildBoundaryViolationReceipt({ reason, req, zone });
    durableAppendJsonl(receiptPath, receipt);
    return res.status(403).json({
      ok: false,
      error: "Boundary violation detected",
      receipt,
    });
  }

  if (zone === "public") {
    if (req.body?.brief) {
      req.body.brief = redactTextPayload(req.body.brief);
    }
    if (req.body?.text) {
      req.body.text = redactTextPayload(req.body.text);
    }
  }

  next();
}

function buildRuntimeContext(req) {
  return {
    trusted_local: isLoopbackRemoteAddress(req.socket?.remoteAddress),
    request_path: String(req.path || ""),
  };
}

function normalizeRuntimeContextFromBody(value, options = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const rawKey = String(source.conversation_key ?? "").trim();
  const result = {};
  if (source.provenance_enabled !== undefined) {
    result.provenance_enabled = Boolean(source.provenance_enabled);
  }
  if (!rawKey) return result;
  if (options.requireDashboardConversationKey && !isDashboardConversationKey(rawKey)) return result;
  const conversationKey = normalizeIdentifier(source.conversation_key, "");
  if (conversationKey) result.conversation_key = conversationKey;
  return result;
}

function isDashboardConversationKey(value) {
  const raw = String(value ?? "").trim();
  return /^dashboard_chat_[0-9]{8,20}_[a-z0-9_-]{4,32}$/i.test(raw);
}

function normalizeIdentifier(value, fallback) {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return normalized || fallback;
}

function normalizeFreeText(value, maxChars = 20_000) {
  return String(value ?? "").trim().slice(0, Math.max(1, Number(maxChars) || 20_000));
}

const LOCAL_REVIEW_SCHEMA = "dizzy.local_review_receipt.v1";
const LOCAL_REVIEW_AUTHORITY = "ADVISORY_SUPPLIED_EVIDENCE_REVIEW_ONLY";
const LOCAL_REVIEW_MAX_CHARS = 64_000;
const LOCAL_REVIEW_FORBIDDEN_INPUT_KEYS = new Set(["file", "filepath", "file_path", "path", "absolute_path", "relative_path"]);

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function shortHash(value) {
  return sha256Hex(value).slice(0, 12);
}

function hasForbiddenLocalReviewInputKey(value, depth = 0, maxDepth = 12) {
  if (depth > maxDepth || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenLocalReviewInputKey(item, depth + 1, maxDepth));
  for (const key of Object.keys(value)) {
    if (LOCAL_REVIEW_FORBIDDEN_INPUT_KEYS.has(key.toLowerCase())) return true;
    if (hasForbiddenLocalReviewInputKey(value[key], depth + 1, maxDepth)) return true;
  }
  return false;
}

function makeLocalReviewReceipt({
  status,
  selection,
  subject,
  reviewGoal,
  inputSha256,
  inputChars = 0,
  redactedChars = 0,
  reviewedChars = 0,
  omittedChars = 0,
  inputTruncated = false,
  omittedReason = "",
  outputSha256 = "",
  elapsedMs = null,
  result = {},
  reason = "",
} = {}) {
  return {
    schema_version: LOCAL_REVIEW_SCHEMA,
    created_at: new Date().toISOString(),
    authority: LOCAL_REVIEW_AUTHORITY,
    status: String(status || "unknown"),
    reason: String(reason || result?.skipped_reason || result?.failure_stage || result?.error || "").slice(0, 200),
    seat_id: selection?.seat_id || "",
    model_id: selection?.model_id || "",
    harness_id: selection?.harness_id || "dizzy_json_review",
    route_id: selection?.route_id || "",
    adapter: selection?.adapter || "",
    provider_boundary: selection?.provider_boundary || "",
    subject: normalizeFreeText(subject, 200) || "advisory_review",
    review_goal: normalizeFreeText(reviewGoal, 600) || "Advisory review of supplied evidence",
    input_sha256: inputSha256 || "",
    input_chars: Math.max(0, Number(inputChars) || 0),
    submitted_chars: Math.max(0, Number(inputChars) || 0),
    redacted_chars: Math.max(0, Number(redactedChars || (reviewedChars + omittedChars)) || 0),
    reviewed_chars: Math.max(0, Number(reviewedChars) || 0),
    omitted_chars: Math.max(0, Number(omittedChars) || 0),
    char_basis: "reviewed_and_omitted_measure_safety_redacted_text",
    input_truncated: inputTruncated === true,
    omitted_reason: normalizeFreeText(omittedReason, 200),
    output_sha256: outputSha256 || "",
    ...(typeof elapsedMs === "number" && Number.isFinite(elapsedMs) ? { elapsed_ms: Math.max(0, Math.round(elapsedMs)) } : {}),
    evidence_scope: "operator_supplied_text_only",
    file_reads_observed: false,
    edits_observed: false,
    tests_observed: false,
    commits_observed: false,
    promotion_authority: false,
    cloud_fallback_allowed: false,
    model_output_authority: "claims_only",
  };
}

function routeNotFoundKind(pathname) {
  const value = String(pathname || "");
  if (value.startsWith("/api/")) return "api";
  if (value.startsWith("/dashboard")) return "dashboard";
  if (value.startsWith("/assets/")) return "asset";
  if (value.startsWith("/agent/")) return "agent";
  if (value.startsWith("/dispatch/")) return "dispatch";
  return "page";
}

function wantsRouteNotFoundHtml(req, kind) {
  if (["api", "agent", "dispatch", "asset"].includes(kind)) return false;
  const accept = String(req.headers?.accept || "");
  return accept.includes("text/html") || accept.includes("*/*");
}

function sendRouteNotFound(req, res) {
  const kind = routeNotFoundKind(req.path);
  const body = {
    ok: false,
    code: "ROUTE_NOT_FOUND",
    error: "Route not found",
    route_type: kind,
    method: normalizeIdentifier(req.method || "GET", "GET").toUpperCase(),
  };
  res.setHeader("Cache-Control", "no-store");

  if (wantsRouteNotFoundHtml(req, kind)) {
    return res.status(404).type("text/html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dizzy Route Not Found</title></head>
<body><main><h1>Route not found</h1><p>This local Dizzy surface does not expose that route.</p><p>Use the dashboard or an authenticated API route that is available on this surface.</p></main></body></html>`);
  }

  return res.status(404).json(body);
}

function summarizeRoutingPolicyMetadata(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const selection = policy.selection && typeof policy.selection === "object" && !Array.isArray(policy.selection)
    ? {
        requested_seat_id: normalizeIdentifier(policy.selection.requested_seat_id || "", ""),
        requested_model_id: normalizeFreeText(policy.selection.requested_model_id || "", 160) || null,
        requested_harness_id: normalizeIdentifier(policy.selection.requested_harness_id || "", ""),
        selected_seat_id: normalizeIdentifier(policy.selection.selected_seat_id || "", ""),
        selected_model_id: normalizeFreeText(policy.selection.selected_model_id || "", 160) || null,
        selected_harness_id: normalizeIdentifier(policy.selection.selected_harness_id || "", ""),
        selection_authority: normalizeIdentifier(policy.selection.selection_authority || "", ""),
        seat_class: normalizeIdentifier(policy.selection.seat_class || "", ""),
        evidence_state: normalizeIdentifier(policy.selection.evidence_state || "", ""),
      }
    : null;
  const attempts = Array.isArray(policy.attempts) ? policy.attempts.slice(0, 4).map((attempt) => ({
    route_id: normalizeFreeText(attempt?.route_id || "", 160),
    model_id: normalizeFreeText(attempt?.model_id || "", 160),
    adapter: normalizeIdentifier(attempt?.adapter || "", ""),
    provider_boundary: normalizeIdentifier(attempt?.provider_boundary || "", ""),
    selection: attempt?.selection && typeof attempt.selection === "object" && !Array.isArray(attempt.selection)
      ? {
          requested_seat_id: normalizeIdentifier(attempt.selection.requested_seat_id || "", ""),
          requested_model_id: normalizeFreeText(attempt.selection.requested_model_id || "", 160) || null,
          requested_harness_id: normalizeIdentifier(attempt.selection.requested_harness_id || "", ""),
          selected_seat_id: normalizeIdentifier(attempt.selection.selected_seat_id || "", ""),
          selected_model_id: normalizeFreeText(attempt.selection.selected_model_id || "", 160) || null,
          selected_harness_id: normalizeIdentifier(attempt.selection.selected_harness_id || "", ""),
        }
      : null,
    status: normalizeIdentifier(attempt?.status || "unknown", "unknown"),
    adapter_invoked: attempt?.adapter_invoked === true,
    transport_started: attempt?.transport_started === true,
    error: attempt?.error ? normalizeIdentifier(attempt.error, "unknown_error") : null,
    error_code: attempt?.error_code ? normalizeIdentifier(attempt.error_code, "unknown_error") : null,
    sent_model: normalizeFreeText(attempt?.sent_model || "", 160) || null,
    reported_model: normalizeFreeText(attempt?.reported_model || "", 160) || null,
    usage_known: attempt?.usage_known === true,
    status_code: Number(attempt?.status_code) > 0 ? Number(attempt.status_code) : null,
  })) : [];

  return {
    status: normalizeIdentifier(policy.status || "unknown", "unknown"),
    task_class: normalizeIdentifier(policy.task_class || "unknown", "unknown"),
    surface_id: normalizeIdentifier(policy.surface_id || "unknown", "unknown"),
    requested_model: normalizeFreeText(policy.requested_model || "", 160) || null,
    selected_tier: normalizeIdentifier(policy.selected_tier || "unknown", "unknown").toUpperCase(),
    selected_model_or_route: normalizeFreeText(policy.selected_model_or_route || "", 160) || null,
    provider_invoked: policy.provider_invoked === true,
    downgrade_reason: policy.downgrade_reason ? normalizeIdentifier(policy.downgrade_reason, "unknown") : null,
    fail_closed_reason: policy.fail_closed_reason ? normalizeIdentifier(policy.fail_closed_reason, "unknown") : null,
    selection,
    routing_receipt_sha256: /^[a-f0-9]{64}$/i.test(String(policy.routing_receipt_sha256 || ""))
      ? String(policy.routing_receipt_sha256).toLowerCase()
      : null,
    attempts,
  };
}

function countJsonlRows(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw ? raw.split(/\r?\n/).length : 0;
  } catch {
    return 0;
  }
}

function persistMissingExecuteTranscript({ conversationKey, beforeRows, brief, out }) {
  const conversationPath = conversationPathForKey(conversationKey);
  const rowsWritten = countJsonlRows(conversationPath) - beforeRows;
  const nowIso = new Date().toISOString();

  if (rowsWritten <= 0) {
    durableAppendJsonl(conversationPath, {
      t: nowIso,
      role: "user",
      text: redactTextPayload(normalizeFreeText(brief)),
      source: "agent_execute",
    });
  }

  if (rowsWritten < 2) {
    const replyText = normalizeFreeText(out?.text || (out?.kind ? `Result kind: ${out.kind}` : "No textual response."));
    durableAppendJsonl(conversationPath, {
      t: new Date().toISOString(),
      role: "assistant",
      text: redactTextPayload(replyText),
      source: "agent_execute",
    });
  }
}

function randomSuffix() {
  return crypto.randomBytes(4).toString("hex");
}

function normalizeMeta(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function buildExecuteConversationKey(body = {}) {
  const continuityMode = String(body?.continuity_mode ?? "").trim().toLowerCase();

  if (continuityMode === "client") {
    const key = buildClientConversationKey({ client_id: body?.client_id, service_id: body?.service_id });
    if (key) return key;
  }

  return `execute_req_${Date.now()}_${randomSuffix()}`;
}

function buildIncomingMessage(body, req, defaults = {}) {
  const selection = normalizeCouncilSelection(body?.selection ?? body?.model_selection ?? defaults.selection ?? {});
  const hasSelection = Boolean(selection.seat_id || selection.model_id || selection.harness_id !== "native_chat");
  const channel = normalizeIdentifier(body?.channel ?? defaults.channel ?? "local", defaults.channel ?? "local");
  // HTTP normalization is an operator-safety boundary for machine-facing surfaces.
  // It exists to keep queue keys, logs, and transport payloads sane, not to shape voice.
  return {
    channel,
    from: body?.from == null ? (defaults.from ?? null) : normalizeIdentifier(body?.from, "anon"),
    text: normalizeFreeText(
      body?.text ?? defaults.text ?? "",
      Math.max(1_000, Number(process.env.DIZZY_HTTP_MESSAGE_MAX_CHARS || 20_000) || 20_000),
    ),
    meta: normalizeMeta(body?.meta ?? defaults.meta ?? {}),
    ...(hasSelection ? { selection } : {}),
    provenance_requested: Boolean(body?.provenance_requested ?? defaults.provenance_requested),
    provenance_enabled: Boolean(body?.provenance_enabled ?? defaults.provenance_enabled),
    ...(body?.request_mode ? { request_mode: String(body.request_mode) } : {}),
    ...(Array.isArray(body?.citations) ? { citations: body.citations } : {}),
    runtime_context: {
      ...buildRuntimeContext(req),
      ...normalizeRuntimeContextFromBody(body?.runtime_context, {
        requireDashboardConversationKey: channel === "dashboard_chat",
      }),
      ...(defaults.runtime_context && typeof defaults.runtime_context === "object" ? defaults.runtime_context : {}),
    },
  };
}

function shapeJobForResponse(job) {
  const result = job.result_json ? JSON.parse(job.result_json) : null;
  const maxErrorChars = Math.max(200, Number(process.env.DIZZY_HTTP_JOB_ERROR_MAX_CHARS || 1000) || 1000);
  const lastError = safePublicJobError(job.last_error, maxErrorChars);
  return {
    id: job.id,
    status: job.status,
    type: job.type,
    tool: job.tool,
    effect: job.effect,
    attempts: Number(job.attempts || "0"),
    max_attempts: Number(job.max_attempts || "0"),
    retry_count: Number(job.retry_count || "0"),
    max_retries: Number(job.max_retries || "0"),
    created_at_ms: job.created_at_ms,
    updated_at_ms: job.updated_at_ms,
    started_at_ms: job.started_at_ms,
    finished_at_ms: job.finished_at_ms,
    next_retry_at_ms: job.next_retry_at_ms,
    last_retry_reason: job.last_retry_reason,
    // Bound machine-surface payloads without altering assistant reply style.
    last_error: lastError,
    dead_letter_path: job.dead_letter_path,
    result,
  };
}

function safePublicJobError(value, maxChars = 1000) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const redacted = redactTextPayload(raw).replace(/\s+/g, " ").trim();
  if (/^JOB_FAILED\b/.test(redacted)) return redacted.slice(0, maxChars);
  const status = redacted.match(/\b(?:status|HTTP)\s*[:=]?\s*(\d{3})\b/i)?.[1];
  const code = redacted.match(/\b(?:code|name)\s*[:=]\s*([A-Za-z][A-Za-z0-9_-]{1,80})\b/)?.[1]
    || redacted.match(/\b([A-Z][A-Z0-9_]{2,80})\b/)?.[1]
    || "";
  const parts = ["JOB_FAILED"];
  if (code) parts.push(`code=${code.slice(0, 80)}`);
  if (status) parts.push(`status=${status}`);
  return parts.join(" ").slice(0, maxChars);
}

export async function createRuntime(opts = {}) {
  const port = Number(opts.port ?? process.env.PORT ?? 3000);
  const bindHost = String(opts.bindHost ?? process.env.DIZZY_BIND_HOST ?? "127.0.0.1");
  const authToken = String(opts.authToken ?? process.env.DIZZY_AUTH_TOKEN ?? "").trim();
  const redisUrl = String(opts.redisUrl ?? process.env.REDIS_URL ?? "");
  const queuePrefix = String(opts.queuePrefix ?? process.env.DIZZY_QUEUE_PREFIX ?? "dizzy");
  const ingressGateway = getIngressGatewayConfig(opts);
  const rateLimit = ingressGateway.rateLimit;
  const allowedOrigins = opts.allowedOrigins ?? process.env.DIZZY_ALLOWED_ORIGINS ?? "";
  const deploymentMode = String(opts.deploymentMode ?? process.env.DIZZY_DEPLOYMENT_MODE ?? "direct_local").trim().toLowerCase();
  const publicSurfaceMode = String(opts.publicSurfaceMode ?? process.env.DIZZY_PUBLIC_SURFACES ?? "closed").trim().toLowerCase();
  const streamRetryMs = parsePositiveInt(opts.streamRetryMs ?? process.env.DIZZY_STREAM_RETRY_MS, 5000);
  const streamMaxFrameBytes = parsePositiveInt(opts.streamMaxFrameBytes ?? process.env.DIZZY_STREAM_MAX_EVENT_BYTES, 256 * 1024);
  const streamMaxResultFrameBytes = parsePositiveInt(opts.streamMaxResultFrameBytes ?? process.env.DIZZY_STREAM_MAX_RESULT_EVENT_BYTES, streamMaxFrameBytes);
  const streamDrainTimeoutMs = parsePositiveInt(opts.streamDrainTimeoutMs ?? process.env.DIZZY_STREAM_DRAIN_TIMEOUT_MS, 30_000);
  const streamStallThresholdMs = parsePositiveInt(opts.streamStallThresholdMs ?? process.env.DIZZY_STREAM_STALL_THRESHOLD_MS, 5000);
  const streamStallAbortMs = parsePositiveInt(opts.streamStallAbortMs ?? process.env.DIZZY_STREAM_STALL_ABORT_MS, 30_000);
  const rawStreamReceiptPath = String(opts.streamReceiptPath ?? process.env.DIZZY_STREAM_RECEIPT_PATH ?? "runtime/stream_receipts.jsonl").trim();
  const streamReceiptPath = /^(?:off|none|disabled)$/i.test(rawStreamReceiptPath) ? "" : rawStreamReceiptPath;
  const allowUnauthenticatedLocalControl = opts.allowUnauthenticatedLocalControl !== undefined
    ? Boolean(opts.allowUnauthenticatedLocalControl)
    : parseBool(process.env.DIZZY_ALLOW_UNAUTHENTICATED_LOCAL_CONTROL, false);
  const dashboardEnabled = opts.dashboardEnabled !== undefined
    ? Boolean(opts.dashboardEnabled)
    : parseBool(process.env.DIZZY_DASHBOARD_ENABLED, false);
  const memoryGraphEnabled = opts.memoryGraphEnabled !== undefined
    ? Boolean(opts.memoryGraphEnabled)
    : parseBool(process.env.DIZZY_MEMORY_GRAPH_ENABLED, false);
  const enforceIdentityHeaders = opts.enforceIdentityHeaders !== undefined
    ? Boolean(opts.enforceIdentityHeaders)
    : parseBool(process.env.DIZZY_ENFORCE_IDENTITY_HEADERS, false);
  const executeToken = String(opts.executeToken ?? process.env.DIZZY_EXECUTE_TOKEN ?? "").trim();
  const notifyToken = String(opts.notifyToken ?? process.env.DIZZY_NOTIFY_TOKEN ?? "").trim();
  const trustedProxiesInput = opts.trustedProxies ?? process.env.DIZZY_TRUSTED_PROXIES ?? "";
  const trustedProxies = normalizeTrustedProxies(trustedProxiesInput);

  const verifiedHttps = opts.verifiedHttps ?? parseBool(process.env.DIZZY_VERIFIED_HTTPS, false);

  const runtimeSafety = getRuntimeSafetyConfig();
  const safetyDiagnostics = assertRuntimeSafetyConfig({
    ...runtimeSafety,
    bindHost,
    authTokenConfigured: Boolean(authToken),
    authTokenLength: authToken.length,
    deploymentMode,
    publicSurfaceMode,
    verifiedHttps,
    allowUnauthenticatedLocalControl,
    enforceIdentityHeaders,
    trustedProxiesConfigured: trustedProxies.length > 0,
  });

  if (authToken && authToken.length < 32) {
    console.warn(`[WARNING] DIZZY_AUTH_TOKEN is only ${authToken.length} characters long. A minimum length of 32 characters is highly recommended for security.`);
  }
  if (executeToken && executeToken.length < 16) {
    console.warn(`[WARNING] DIZZY_EXECUTE_TOKEN is only ${executeToken.length} characters long. A minimum length of 16 characters is highly recommended for security.`);
  }
  if (notifyToken && notifyToken.length < 16) {
    console.warn(`[WARNING] DIZZY_NOTIFY_TOKEN is only ${notifyToken.length} characters long. A minimum length of 16 characters is highly recommended for security.`);
  }

  const app = express();
  const cleanupHooks = [];
  app.use(securityHeaders({ verifiedHttps }));
  app.use(express.json({
    limit: "5mb",
    verify: (req, _res, buf) => {
      req.rawBody = Buffer.isBuffer(buf) ? buf.toString("utf8") : "";
    },
  }));
  app.use(express.urlencoded({ extended: false, limit: "16kb" }));
  app.use(createProxyExposureGuard({ authToken, deploymentMode, trustedProxies }));
  app.use(createBrowserOriginGuard({ bindHost, allowedOrigins, allowUnauthenticatedLocalControl }));
  // Apply rate limit and budget middleware
  app.use(createIngressGatewayMiddleware(ingressGateway, { deploymentMode, trustedProxies }));

  if (enforceIdentityHeaders && deploymentMode !== "proxied") {
    throw new Error("DIZZY_ENFORCE_IDENTITY_HEADERS=1 requires DIZZY_DEPLOYMENT_MODE=proxied.");
  }
  if (enforceIdentityHeaders && trustedProxies.length === 0) {
    throw new Error("DIZZY_ENFORCE_IDENTITY_HEADERS=1 requires DIZZY_TRUSTED_PROXIES.");
  }
  if ((executeToken || notifyToken) && !authToken) {
    throw new Error("DIZZY_AUTH_TOKEN is required when scoped API tokens are configured.");
  }
  if (allowUnauthenticatedLocalControl) {
    console.warn("[WARNING] Unauthenticated local control routes are enabled by explicit override.");
  }

  const operatorControlAuthGuard = createOperatorControlAuthGuard({
    authToken,
    executeToken,
    allowUnauthenticatedLocalControl,
  });

  const pruneClientContinuity = opts.pruneClientContinuity || pruneExpiredClientContinuity;
  const clientContinuityPruneIntervalMs = parsePositiveInt(
    opts.clientContinuityPruneIntervalMs ?? process.env.DIZZY_CLIENT_CONTINUITY_PRUNE_INTERVAL_MS,
    60 * 1000,
  );
  let nextClientContinuityPruneAt = 0;
  let clientContinuityPruneScheduled = false;

  function scheduleClientContinuityPrune(nowMs = Date.now()) {
    if (clientContinuityPruneScheduled || nowMs < nextClientContinuityPruneAt) return false;
    nextClientContinuityPruneAt = nowMs + clientContinuityPruneIntervalMs;
    clientContinuityPruneScheduled = true;
    const timer = setTimeout(async () => {
      try {
        await pruneClientContinuity();
      } catch (error) {
        const message = redactTextPayload(String(error?.message ?? error)).slice(0, 300);
        console.warn(`[client_continuity] prune_failed=${message}`);
      } finally {
        clientContinuityPruneScheduled = false;
      }
    }, 0);
    if (typeof timer.unref === "function") timer.unref();
    return true;
  }

  const dashboardSessionTtlMs = parsePositiveInt(
    opts.dashboardSessionTtlMs ?? process.env.DIZZY_DASHBOARD_SESSION_TTL_MS,
    60 * 60 * 1000,
  );
  let dashboardSessionToken = "";
  let dashboardSessionExpiresAt = 0;
  const hasDashboardSession = (req) => {
    if (!dashboardSessionToken || Date.now() >= dashboardSessionExpiresAt) return false;
    return tokensEqual(readCookie(req, DASHBOARD_SESSION_COOKIE), dashboardSessionToken);
  };
  const createDashboardSession = (candidate) => {
    if (!tokensEqual(String(candidate || ""), authToken)) return null;
    dashboardSessionToken = crypto.randomBytes(32).toString("base64url");
    dashboardSessionExpiresAt = Date.now() + dashboardSessionTtlMs;
    return {
      token: dashboardSessionToken,
      maxAgeSeconds: Math.max(1, Math.floor(dashboardSessionTtlMs / 1000)),
    };
  };
  const clearDashboardSession = () => {
    dashboardSessionToken = "";
    dashboardSessionExpiresAt = 0;
  };
  const operatorDashboardReadAuthGuard = (req, res, next) => {
    if (dashboardEnabled && hasDashboardSession(req)) return next();
    return operatorControlAuthGuard(req, res, next);
  };
  const isDashboardSameOriginMutation = (req) => {
    const rawOrigin = String(req.headers?.origin || "").trim();
    const rawHost = String(req.headers?.host || "").trim().toLowerCase();
    if (!rawOrigin || !rawHost) return false;
    try {
      const origin = new URL(rawOrigin);
      const hostUrl = new URL(`${req.protocol}://${rawHost}`);
      const originPort = origin.port || (origin.protocol === "https:" ? "443" : "80");
      const requestPort = hostUrl.port || (hostUrl.protocol === "https:" ? "443" : "80");
      return origin.origin.toLowerCase() === hostUrl.origin.toLowerCase()
        || (
          origin.protocol === hostUrl.protocol
          && isLoopbackHost(origin.hostname)
          && isLoopbackHost(hostUrl.hostname)
          && originPort === requestPort
        );
    } catch {
      return false;
    }
  };
  const operatorDashboardChatAuthGuard = (req, res, next) => {
    if (dashboardEnabled && hasDashboardSession(req)) {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const channel = String(body.channel ?? "").trim();
      const text = String(body.text ?? "").trim();
      const allowedKeys = new Set(["channel", "text", "selection", "model_selection", "runtime_context", "provenance_requested"]);
      const bodyKeysAllowed = Object.keys(body).every((key) => allowedKeys.has(key));
      const provenanceRequestedValid = !Object.prototype.hasOwnProperty.call(body, "provenance_requested")
        || typeof body.provenance_requested === "boolean";
      const runtimeContext = body.runtime_context && typeof body.runtime_context === "object" && !Array.isArray(body.runtime_context)
        ? body.runtime_context
        : {};
      const allowedRuntimeContextKeys = new Set(["conversation_key", "provenance_enabled"]);
      const runtimeContextKeysAllowed = Object.keys(runtimeContext).every((key) => allowedRuntimeContextKeys.has(key));
      const runtimeContextConversationAllowed = !Object.prototype.hasOwnProperty.call(runtimeContext, "conversation_key")
        || isDashboardConversationKey(runtimeContext.conversation_key);
      const runtimeContextProvenanceValid = !Object.prototype.hasOwnProperty.call(runtimeContext, "provenance_enabled")
        || typeof runtimeContext.provenance_enabled === "boolean";
      if (
        req.path === "/dispatch/incoming"
        && isDashboardSameOriginMutation(req)
        && channel === "dashboard_chat"
        && text
        && !text.toLowerCase().startsWith("tool:")
        && !isMutationCommandText(text)
        && bodyKeysAllowed
        && provenanceRequestedValid
        && runtimeContextKeysAllowed
        && runtimeContextConversationAllowed
        && runtimeContextProvenanceValid
      ) {
        return next();
      }
      return res.status(403).json({
        ok: false,
        error: "Dashboard session can only dispatch non-tool dashboard chat messages",
        code: "DASHBOARD_CHAT_SCOPE_REQUIRED",
      });
    }
    return operatorControlAuthGuard(req, res, next);
  };
  const operatorDashboardMutationAuthGuard = (req, res, next) => {
    if (dashboardEnabled && hasDashboardSession(req)) {
      if (isDashboardSameOriginMutation(req)) return next();
      return res.status(403).json({
        ok: false,
        error: "Dashboard mutation requires same-origin request",
        code: "DASHBOARD_MUTATION_SCOPE_REQUIRED",
      });
    }
    return operatorControlAuthGuard(req, res, next);
  };
  const localReviewExecutor = typeof opts.localReviewExecutor === "function"
    ? opts.localReviewExecutor
    : executeReviewerModelReview;

  const hasAnyToken = Boolean(authToken || executeToken || notifyToken);
  if (hasAnyToken) {
    const anonymousDiscoveryRoutes = new Set([
      "/agent/profile",
      "/agent/services",
      "/agent/portfolio",
      "/assets/logo",
      "/governance",
    ]);
    app.use((req, res, next) => {
      // Health can remain open only on loopback bindings.
      if (req.path === "/health" && isLoopbackHost(bindHost)) return next();
      if (publicSurfaceMode === "discovery" && anonymousDiscoveryRoutes.has(req.path)) return next();
      if (req.path === "/api/a2a/incoming") return next();
      if (dashboardEnabled && ["/dashboard/login", "/dashboard/session", "/assets/dashboard-login.js"].includes(req.path)) return next();
      if (dashboardEnabled && (isDashboardRoute(req.path) || isDashboardPath(req.path)) && hasDashboardSession(req)) return next();

      const presentedToken = headerToken(req);

      if (!presentedToken) {
        if ((req.path === "/dashboard" || req.path === "/dashboard/") && req.method === "GET" && (String(req.headers?.accept || "").includes("text/html") || req.headers?.["sec-fetch-dest"] === "document")) {
          return res.status(401).type("text/html").send(`<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=/dashboard/login"><script>window.location.href='/dashboard/login';</script></head><body style="background:#07090e;color:#45f3ff;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;"><p>Session unauthorized. Redirecting to login...</p><a href="/dashboard/login" style="color:#ffb703;">Click here if not redirected</a></div></body></html>`);
        }
        return res.status(401).json({ ok: false, error: "Unauthorized" });
      }

      // Check master authToken first (gives full access to everything)
      if (tokensEqual(presentedToken, authToken)) return next();

      // Check scoped execution token
      if ((req.path === "/agent/execute" || req.path === "/agent/execute/stream") && tokensEqual(presentedToken, executeToken)) {
        return next();
      }

      // Check scoped /notify routes token (accepts /notify/... or /notify/.../ack)
      const isNotifyRoute = req.path === "/notify" || req.path.startsWith("/notify/");
      if (isNotifyRoute && tokensEqual(presentedToken, notifyToken)) {
        return next();
      }

      res.status(401).json({ ok: false, error: "Unauthorized" });
    });
  }

  let redis = null;
  let queueKeys = makeQueueKeys(queuePrefix);
  let redisReady = false;

  async function initRedis() {
    if (!redisUrl) return;
    try {
      redis = await connectRedis(redisUrl);
      queueKeys = makeQueueKeys(queuePrefix);
      redisReady = true;
    } catch {
      redis = null;
      redisReady = false;
    }
  }

  await initRedis();

  const unifiedAuditLedger = new UnifiedAuditLedger({
    ledgerPath: opts.auditLedgerPath || process.env.DIZZY_UNIFIED_AUDIT_LEDGER_PATH || "runtime/audit/unified_audit_ledger.jsonl",
  });
  const resolvedHitlLedgerDir = opts.hitlLedgerDir || process.env.DIZZY_HITL_LEDGER_DIR || "runtime/hitl";
  const idempotencyDbPath = opts.idempotencyDbPath
    || process.env.DIZZY_IDEMPOTENCY_DB_PATH
    || path.join(resolvedHitlLedgerDir, "route_idempotency.sqlite");
  const routeIdempotencyStore = new IdempotencyGuardStore({
    dbPath: idempotencyDbPath,
    backend: opts.idempotencyBackend || process.env.DIZZY_IDEMPOTENCY_BACKEND || "auto",
  });
  cleanupHooks.push(() => routeIdempotencyStore.close());
  const auditMutateReject = (event) => {
    unifiedAuditLedger.append({
      surface: "security",
      eventType: "MUTATE_PAYLOAD_REJECTED",
      correlationId: `mutate_${String(event.route || "unknown").replace(/[^a-z0-9_-]+/gi, "_")}`,
      status: "rejected",
      summary: `Rejected mutate payload on ${event.route} (${event.code}: ${(event.rejected_fields || []).join(", ")})`,
      receiptSha256: event.payload_sha256 || null,
      metadata: {
        route: event.route,
        code: event.code,
        rejected_fields: event.rejected_fields || [],
      },
    });
  };
  const fieldGuard = (route, config = {}) => createMutateFieldGuard({
    route,
    ...config,
    onReject: auditMutateReject,
  });
  const hitlApprovalGateway = new HitlApprovalGateway({
    ledgerDir: resolvedHitlLedgerDir,
    secret: opts.hitlSecret || process.env.HITL_GATEWAY_SECRET || (authToken.length >= 16 ? authToken : undefined),
  });
  const a2aOutboundReceiptsPath = opts.a2aOutboundReceiptsPath
    || process.env.DIZZY_A2A_OUTBOUND_RECEIPTS_PATH
    || path.join(resolvedHitlLedgerDir, "a2a_outbound_receipts.jsonl");
  const a2aOutboundEd25519PrivateKey = opts.a2aOutboundEd25519PrivateKey
    || process.env.DIZZY_A2A_OUTBOUND_PRIVATE_KEY
    || null;
  const a2aOutboundSignerKeyId = opts.a2aOutboundSignerKeyId
    || process.env.DIZZY_A2A_OUTBOUND_SIGNER_KEY_ID
    || null;
  const costKillSwitch = new CostKillSwitch({
    maxCostPerRequestUsd: opts.maxCostPerRequestUsd,
    maxCostPerSessionUsd: opts.maxCostPerSessionUsd,
    maxCostPerHourUsd: opts.maxCostPerHourUsd,
  });
  const runawayWatchdog = new RunawayExecutionWatchdog({
    hitlGateway: hitlApprovalGateway,
    escalateToHitl: true,
  });
  const MAX_WATCHDOG_ALERTS = 100;
  const watchdogAlerts = [];
  function pushWatchdogAlert(alert) {
    watchdogAlerts.push(alert);
    while (watchdogAlerts.length > MAX_WATCHDOG_ALERTS) {
      watchdogAlerts.shift();
    }
  }
  const eventTriggerRouter = new EventTriggerRouter();
  const operatorInbox = new OperatorInboxStore();

  // Hoist A2A mailbox queue & persistent replay-nonce window so /health and
  // /api/a2a/incoming share restart-durable replay protection.
  const a2aReplayStorePath = opts.a2aReplayStorePath
    || process.env.DIZZY_A2A_REPLAY_STORE_PATH
    || path.join(resolvedHitlLedgerDir, "a2a_replay_window.sqlite");
  const a2aReplayWindowStore = new A2AReplayWindowStore({
    dbPath: a2aReplayStorePath,
    backend: opts.a2aReplayStoreBackend || process.env.DIZZY_A2A_REPLAY_STORE_BACKEND || "auto",
  });
  cleanupHooks.push(() => a2aReplayWindowStore.close());

  const a2aSecret = String(opts.a2aSecret ?? process.env.DIZZY_A2A_SECRET ?? "").trim();
  const a2aTrustStore = opts.a2aTrustStore || (process.env.DIZZY_A2A_TRUST_STORE ? Ed25519TrustStore.fromEnv() : null);
  const a2aSecretValidation = a2aSecret ? validateA2ASecret(a2aSecret) : { ok: false, reason: "DIZZY_A2A_SECRET is required" };
  const hasA2AAuth = a2aSecretValidation.ok || (a2aTrustStore && a2aTrustStore.size() > 0);
  const a2aMailboxQueue = new A2AMailboxQueue({
    requireSignature: opts.a2aRequireSignature ?? parseBool(process.env.DIZZY_A2A_REQUIRE_SIGNATURE, true),
    trustStore: a2aTrustStore,
    secretKey: a2aSecretValidation.ok ? a2aSecret : null,
    allowedAlgorithms: opts.a2aAllowedAlgorithms,
    seenNonces: a2aReplayWindowStore.asEnvelopeSeenNonces(),
  });

  app.get("/health", async (req, res) => {
    const diskHealth = (() => {
      try {
        const stat = fs.statfsSync(process.cwd());
        const freeBytes = Number(stat.bavail) * Number(stat.bsize);
        const totalBytes = Number(stat.blocks) * Number(stat.bsize);
        return {
          status: freeBytes > 64 * 1024 * 1024 ? "healthy" : "low_disk",
          free_bytes: freeBytes,
          total_bytes: totalBytes,
        };
      } catch {
        return { status: "unknown", free_bytes: null, total_bytes: null };
      }
    })();

    const mailboxStats = a2aMailboxQueue.getStats();
    const configuredBackend = String(process.env.DIZZY_BACKEND || "local").trim().toLowerCase();
    const ollamaConfigured = Boolean(process.env.OLLAMA_BASE_URL || configuredBackend === "local");
    const geminiConfigured = Boolean(process.env.GEMINI_API_KEY);
    const openaiConfigured = Boolean(process.env.OPENAI_COMPAT_API_KEY || process.env.OPENAI_COMPAT_BASE_URL);

    const out = {
      ok: diskHealth.status !== "low_disk",
      service: "dizzy-agent-server",
      port,
      bind_host: bindHost,
      auth: {
        configured: Boolean(authToken),
        scheme: authToken ? "bearer" : "none",
        health_exempted: Boolean(authToken) ? isLoopbackHost(bindHost) : true,
      },
      deployment: {
        mode: deploymentMode,
        public_surfaces: publicSurfaceMode,
      },
      browser_origin_guard: {
        enabled: true,
        external_allowlist_configured: normalizeAllowedOrigins(allowedOrigins).size > 0,
      },
      redis: {
        configured: Boolean(redisUrl),
        ready: redisReady,
        prefix: queuePrefix,
      },
      models: {
        configured_backend: configuredBackend,
        local_ollama_configured: ollamaConfigured,
        hosted_gemini_configured: geminiConfigured,
        hosted_openai_compat_configured: openaiConfigured,
        cold_models: [
          ...(ollamaConfigured ? [{ seat: String(process.env.OLLAMA_MODEL || "gemma3:4b"), state: "cold_until_probed" }] : []),
        ],
        fallback_order: ["stronger", "weaker", "local", "cache"],
      },
      mailbox: {
        status: mailboxStats.dead_letter_count > 0 ? "degraded_dead_letters" : "healthy",
        queued_count: mailboxStats.queued_count,
        leased_count: mailboxStats.leased_count,
        dead_letter_count: mailboxStats.dead_letter_count,
        require_signature: mailboxStats.require_signature,
      },
      disk: diskHealth,
      approvals: {
        waiting_for_approval: hitlApprovalGateway.listPending().length,
      },
      budget: {
        state: costKillSwitch.state,
        rolling_hourly_usd: costKillSwitch.getBudgetTelemetry().rolling_hourly_usd,
      },
      safety: {
        warnings: safetyDiagnostics.warnings,
        remote_mutations_enabled: runtimeSafety.allowRemoteMutations,
        self_modify_enabled: runtimeSafety.allowSelfModify,
      },
      rate_limit: {
        enabled: rateLimit.enabled,
        window_ms: rateLimit.windowMs,
        max: rateLimit.max,
        health_exempted: true,
      },
      ingress_budget: {
        enabled: ingressGateway.budget.enabled,
        window_ms: ingressGateway.budget.windowMs,
        max: ingressGateway.budget.max,
        request_cost: ingressGateway.budget.requestCost,
        health_exempted: true,
      },
      daemon_hygiene: (() => {
        const telemetry = sampleDaemonTelemetry();
        return {
          status: (telemetry.status || "healthy").toLowerCase(),
          pressure_level: telemetry.memory?.pressure_level || "normal",
          event_loop: (telemetry.event_loop?.status || "healthy").toLowerCase(),
        };
      })(),
      consistency_class: CONSISTENCY_CLASSES.LOCAL_RECEIPT_VERIFIED,
      consistency_badge: CONSISTENCY_BADGES[CONSISTENCY_CLASSES.LOCAL_RECEIPT_VERIFIED],
    };

    if (redisReady) {
      try {
        await redis.ping();
        out.redis.ping = "ok";
      } catch {
        out.redis.ready = false;
        out.redis.ping = "failed";
        out.ok = false;
      }
    }

    res.json(out);
  });

  app.get("/state", (req, res, next) => {
    const rawZone = req.headers?.["x-dizzy-zone"] || req.query?.zone || "public";
    const zone = rawZone === "private" ? "private" : "public";
    const isLocal = isLoopbackRemoteAddress(req.socket?.remoteAddress);

    const directLocalPrivateAccess = deploymentMode === "direct_local" && isLocal;
    const authenticatedDeployment = ["proxied", "hosted"].includes(deploymentMode) && Boolean(authToken);
    if (zone === "private" && !directLocalPrivateAccess && !authenticatedDeployment) {
      return res.status(403).json({ ok: false, error: "Access denied to private state" });
    }

    try {
      const stateConfig = loadStateConfig(zone);
      res.json({ ok: true, state: stateConfig });
    } catch (e) {
      next(e);
    }
  });


  app.get("/governance", async (req, res, next) => {
    try {
      const docPath = path.resolve(process.cwd(), "INTERACTION_NORMS.md");
      if (!fs.existsSync(docPath)) {
        return res.status(404).type("text/plain").send("Missing INTERACTION_NORMS.md");
      }
      const text = fs.readFileSync(docPath, "utf8");
      res.setHeader("Cache-Control", "no-store");
      res.type("text/markdown").send(text);
    } catch (e) {
      next(e);
    }
  });

  let dashboardCachePruner = null;
  if (!dashboardEnabled) {
    registerDashboardFallbackRoutes(app, { enabled: false });
  } else {
    const dashboardLoader = opts.dashboardModuleLoader || (() => import("./lib/dashboard.mjs"));
    try {
      const dashboard = await dashboardLoader();
      const dashboardRoutes = dashboard.registerDashboardRoutes(app, {
        authToken,
        normalizeIp,
        isLoopbackHost,
        assetPath: opts.dashboardAssetPath,
        scriptAssetPath: opts.dashboardScriptAssetPath,
        loginScriptAssetPath: opts.dashboardLoginScriptAssetPath,
        verifiedHttps,
        hasDashboardSession,
        createDashboardSession,
        clearDashboardSession,
        requestBoundaryAuditGuard,
        routeIdempotencyStore,
        cognitiveMemoryWikiRoot: opts.cognitiveMemoryWikiRoot || process.env.DIZZY_COGNITIVE_MEMORY_WIKI_ROOT || null,
        exportRevocationLogPath: opts.exportRevocationLogPath || undefined,
        onDashboardAudit: (entry, req) => {
          unifiedAuditLedger.append({
            surface: entry.surface || "system",
            eventType: entry.eventType || "DASHBOARD_OPERATOR_ACTION",
            correlationId: String(
              req?.headers?.["x-correlation-id"]
              || entry.correlationId
              || `dash_${Date.now()}`
            ),
            trustZone: "private_self",
            workflowState: entry.workflowState || null,
            status: entry.status || "recorded",
            summary: entry.summary || "",
            receiptSha256: entry.receiptSha256 || null,
            metadata: entry.metadata || {},
          });
        },
        onMutateGuardReject: (validation, req) => {
          unifiedAuditLedger.append({
            surface: "security",
            eventType: "MUTATE_PAYLOAD_REJECTED",
            correlationId: String(req.headers?.["x-correlation-id"] || `mutate_${String(req.path || "dashboard").replace(/[^a-z0-9_-]+/gi, "_")}`),
            status: "rejected",
            summary: `Rejected mutate payload on ${req.path || "/api/operator-continuity/verify"} (${validation.code}: ${(validation.rejected_fields || []).join(", ")})`,
            metadata: {
              route: req.path || "/api/operator-continuity/verify",
              code: validation.code,
              rejected_fields: validation.rejected_fields || [],
            },
          });
        },
        onContinuityExportRevoked: (result, req) => {
          unifiedAuditLedger.append({
            surface: "continuity",
            eventType: "CONTINUITY_EXPORT_REVOKED",
            correlationId: String(req.headers?.["x-correlation-id"] || `cont_revoke_${String(result.export_sha256 || "").slice(0, 12)}`),
            trustZone: "private_self",
            status: "revoked",
            summary: `Continuity export digest ${String(result.export_sha256 || "").slice(0, 12)} permanently revoked (${result.reason || "operator_revoked"})`,
            receiptSha256: result.revocation_receipt?.receipt_sha256 || null,
            metadata: {
              export_sha256: result.export_sha256 || "",
              conversation_key: result.conversation_key || null,
              already_revoked: Boolean(result.already_revoked),
              reason: result.reason || "operator_revoked",
            },
          });
        },
        operatorExecute: (req, body) => runAgentExecute(req, body, { route: "/api/operator-execute" }),
      });
      if (dashboardRoutes && typeof dashboardRoutes.pruneCache === "function") {
        dashboardCachePruner = (pruneOpts) => dashboardRoutes.pruneCache(pruneOpts);
      }
      if (dashboardRoutes && typeof dashboardRoutes.close === "function") {
        cleanupHooks.push(() => dashboardRoutes.close());
      }
    } catch (error) {
      console.warn(`[dashboard] initialization_failed=${String(error?.message ?? error)}`);
      registerDashboardFallbackRoutes(app, {
        enabled: true,
      });
    }
  }

  app.get("/prompt", async (req, res, next) => {
    try {
      const trustZone = String(req.query?.trust_zone ?? "").trim().toLowerCase();
      const { sources } = getCachedChatSystemPrompt({ trustZone });
      const totalBytes = sources.reduce((sum, s) => sum + Number(s.bytes || 0), 0);
      const constitutionalCount = sources.filter((s) => s.role === "constitutional").length;
      const out = {
        ok: true,
        chat_backend: String(process.env.DIZZY_CHAT_BACKEND ?? "").trim() || "",
        gemini_model: String(process.env.GEMINI_MODEL ?? "").trim() || "",
        prompt_pack: String(process.env.DIZZY_PROMPT_PACK ?? "").trim() || "",
        effective_trust_zone: trustZone || "",
        prompt_modes: {
          brevity: String(process.env.DIZZY_BREVITY_MODE ?? "lite").trim() || "lite",
          affect: String(process.env.DIZZY_AFFECT_MODE ?? "attuned").trim() || "attuned",
          reinforcement: String(process.env.DIZZY_REINFORCEMENT_MODE ?? "gold_star").trim() || "gold_star",
        },
        rag: {
          enabled: String(process.env.DIZZY_RAG_ENABLED ?? "1") === "1",
          top_k: Number(process.env.DIZZY_RAG_TOP_K ?? 4) || 4,
        },
        prompt_budget: {
          files: sources.length,
          constitutional_files: constitutionalCount,
          supplemental_files: Math.max(0, sources.length - constitutionalCount),
          total_bytes: totalBytes,
          truncated_files: sources.filter((s) => s.truncated).length,
        },
        prompt_files: sources.map((s) => ({
          path: s.path,
          role: s.role,
          exists: s.exists,
          bytes: s.bytes,
          sha256: s.sha256,
          truncated: s.truncated,
        })),
      };
      res.setHeader("Cache-Control", "no-store");
      res.json(out);
    } catch (e) {
      next(e);
    }
  });

  function memoryGraphAccessGuard(req, res, next) {
    if (!memoryGraphEnabled) return res.status(404).json({ ok: false, error: "Memory graph disabled" });
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress) && !authToken) {
      return res.status(403).json({ ok: false, error: "Memory graph requires local access or authentication" });
    }
    return next();
  }

  app.get("/memory/graph", memoryGraphAccessGuard, async (req, res, next) => {
    try {
      const query = String(req.query.q ?? "").trim();
      if (query) {
        const graph = getRelevantMemoryGraphContext(query, {
          k: Math.max(1, Math.min(10, Number(req.query.k ?? 3) || 3)),
        });
        return res.json({
          ok: true,
          query,
          mode: "query",
          graph: {
            ...graph,
            docs: graph.docs.map(({ excerpt: _excerpt, ...doc }) => doc),
          },
        });
      }
      const graph = getMemoryGraph();
      return res.json({
        ok: true,
        mode: "summary",
        built_at: graph.built_at,
        counts: graph.counts,
        docs: graph.docs.slice(0, 20).map((d) => ({
          path: d.path,
          title: d.title,
          kind: d.kind,
          keywords: d.keywords.slice(0, 6),
          entities: d.entities.slice(0, 6),
        })),
        entities: graph.entities.slice(0, 20),
      });
    } catch (e) {
      next(e);
    }
  });

  app.get("/assets/logo", (req, res) => {
    const logoPath = path.resolve(process.cwd(), "dizzylogofull.png");
    if (!fs.existsSync(logoPath)) {
      return res.status(404).json({ ok: false, error: "Missing dizzylogofull.png" });
    }
    return res.sendFile(logoPath);
  });

  function absoluteUrl(req, routePath) {
    return `${req.protocol}://${req.get("host")}${routePath}`;
  }

  // GET /agent/profile
  app.get("/agent/profile", (req, res) => {
    res.json({
      name: "Dizzy",
      description: "Operator-mediated public surface for bounded visuals and analysis",
      avatar_url: absoluteUrl(req, "/assets/logo"),
      capabilities: ["image_gen", "bounded_analysis"],
      governance: { doc_path: "/governance" },
      delivery_mode: "operator_mediated",
    });
  });

  // GET /agent/services
  app.get("/agent/services", (req, res) => {
    res.json({
      services: [
        { id: "dizzy_image_gen", title: "Narrative Visual", pricing: "informal_quote", category: "image_gen" },
        { id: "dizzy_visual_pack", title: "Visual Pack", pricing: "informal_quote", category: "image_gen" },
      ],
    });
  });

  function summarizeLocalSeatLatency() {
    const bySeat = Object.create(null);
    let recent = [];
    try {
      recent = unifiedAuditLedger.listRecent({ surface: "routing", limit: 200 });
    } catch {
      recent = [];
    }
    for (const entry of recent) {
      const eventType = String(entry?.event_type || "");
      if (
        eventType !== "LOCAL_REVIEW_SUBMITTED"
        && eventType !== "LOCAL_REVIEW_SKIPPED"
        && eventType !== "LOCAL_REVIEW_FAILED"
      ) {
        continue;
      }
      const seatId = String(entry?.metadata?.seat_id || "").trim();
      if (!seatId) continue;
      if (!bySeat[seatId]) {
        bySeat[seatId] = {
          sample_count: 0,
          submitted_count: 0,
          timeout_or_fail_count: 0,
          elapsed_samples_ms: [],
          last_elapsed_ms: null,
          max_elapsed_ms: null,
          avg_elapsed_ms: null,
          cold_start_risk: false,
          last_observed_at: null,
        };
      }
      const bucket = bySeat[seatId];
      bucket.sample_count += 1;
      if (eventType === "LOCAL_REVIEW_SUBMITTED") bucket.submitted_count += 1;
      else bucket.timeout_or_fail_count += 1;
      const rawMs = entry?.metadata?.elapsed_ms;
      const ms = typeof rawMs === "number" && Number.isFinite(rawMs) && rawMs >= 0 ? rawMs : NaN;
      if (Number.isFinite(ms)) {
        const rounded = Math.round(ms);
        bucket.elapsed_samples_ms.push(rounded);
        // listRecent() returns newest-first, so capture the first valid sample as last_elapsed_ms
        if (bucket.last_elapsed_ms === null) bucket.last_elapsed_ms = rounded;
        bucket.max_elapsed_ms = bucket.max_elapsed_ms === null ? rounded : Math.max(bucket.max_elapsed_ms, rounded);
      }
      if (bucket.last_observed_at === null && entry?.timestamp) {
        bucket.last_observed_at = entry.timestamp;
      }
    }
    const out = Object.create(null);
    for (const [seatId, b] of Object.entries(bySeat)) {
      const sum = b.elapsed_samples_ms.reduce((acc, v) => acc + v, 0);
      const avg = b.elapsed_samples_ms.length ? Math.round(sum / b.elapsed_samples_ms.length) : null;
      out[seatId] = {
        sample_count: b.sample_count,
        submitted_count: b.submitted_count,
        timeout_or_fail_count: b.timeout_or_fail_count,
        last_elapsed_ms: b.last_elapsed_ms,
        max_elapsed_ms: b.max_elapsed_ms,
        avg_elapsed_ms: avg,
        cold_start_risk: (b.max_elapsed_ms !== null && b.max_elapsed_ms >= 60_000) || b.timeout_or_fail_count > 0,
        last_observed_at: b.last_observed_at,
      };
    }
    return out;
  }

  app.get("/api/operator/router-divisions", (req, res) => {
    const roles = getAllRoles();
    const observedLatencyBySeat = summarizeLocalSeatLatency();
    const reviewCombinations = getCouncilReviewSelectionOptions().map((item) => ({
      ...item,
      observed_latency: observedLatencyBySeat[item.seat_id] || null,
    }));
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      role_count: Object.keys(roles).length,
      active_model: getChosenModelString("chat"),
      divisions: getAllDivisions(),
      selection_contract: {
        schema_version: "dizzy.operator_model_harness_selection.v1",
        supported_harnesses: ["native_chat", "dizzy_json_review"],
        authority: "configured_options_not_availability_proof",
      },
      executable_combinations: getCouncilSelectionOptions(),
      review_combinations: reviewCombinations,
    });
  });

  app.post("/api/operator/memory-decay", operatorDashboardMutationAuthGuard, requestBoundaryAuditGuard, async (req, res, next) => {
    let releaseIdempotency = null;
    try {
      res.setHeader("Cache-Control", "no-store");
      const fieldCheck = validateMutatePayload(req.body, {
        route: "/api/operator/memory-decay",
        allowedFields: ["dry_run", "confirm", "idempotency_key"],
      });
      if (!fieldCheck.ok) {
        auditMutateReject({
          route: "/api/operator/memory-decay",
          code: fieldCheck.code,
          rejected_fields: fieldCheck.rejected_fields,
          payload_sha256: sha256Hex(
            fieldCheck.code === "PAYLOAD_MAX_DEPTH_EXCEEDED" && req?.rawBody
              ? String(req.rawBody)
              : canonicalStableJson(req.body ?? null, 12)
          ),
        });
        return res.status(fieldCheck.status || 400).json({
          ok: false,
          code: fieldCheck.code,
          error: fieldCheck.error,
          rejected_fields: fieldCheck.rejected_fields || [],
        });
      }
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      const dryRun = body.dry_run !== false;
      const wikiRootPath = opts.cognitiveMemoryWikiRoot || process.env.DIZZY_COGNITIVE_MEMORY_WIKI_ROOT || null;

      if (dryRun) {
        const preview = runCognitiveMemoryDecay({ wikiRootPath, dryRun: true });
        return res.status(200).json(preview);
      }

      if (body.confirm !== true) {
        return res.status(400).json({
          ok: false,
          code: "MEMORY_DECAY_CONFIRM_REQUIRED",
          error: "Committed cognitive memory decay requires explicit confirm: true after dry-run preview.",
        });
      }

      const idem = prepareIdempotencyContext(req, {
        route: "/api/operator/memory-decay",
        fingerprintPayload: () => ({
          dry_run: false,
          confirm: true,
        }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }

      const committed = runCognitiveMemoryDecay({ wikiRootPath, dryRun: false });
      const correlationId = String(req.headers?.["x-correlation-id"] || `mem_decay_${Date.now()}`);
      const auditEntry = unifiedAuditLedger.append({
        surface: "memory_hygiene",
        eventType: "COGNITIVE_MEMORY_DECAY_COMMITTED",
        correlationId,
        trustZone: "private_self",
        status: "ok",
        summary: `Cognitive memory decay archived ${committed.archived_count} and decayed ${committed.decayed_count} wiki entries`,
        receiptSha256: committed.receipt?.receipt_sha256 || null,
        metadata: {
          wiki_exists: committed.wiki_exists,
          archived_count: committed.archived_count,
          decayed_count: committed.decayed_count,
        },
      });
      const responseBody = {
        ...committed,
        correlation_id: correlationId,
        audit_entry_hash: auditEntry.entry_hash,
      };
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
        releaseIdempotency = null;
      }
      return res.status(200).json(responseBody);
    } catch (error) {
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: false });
        releaseIdempotency = null;
      }
      return next(error);
    }
  });

  app.post("/api/operator/local-review", operatorDashboardMutationAuthGuard, requestBoundaryAuditGuard, async (req, res, next) => {
    let releaseIdempotency = null;
    try {
      const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
      if (hasForbiddenLocalReviewInputKey(body)) {
        return res.status(400).json({
          ok: false,
          error: "Local review accepts supplied text only, not file path parameters.",
          code: "LOCAL_REVIEW_FILE_PATH_INPUT_REJECTED",
        });
      }

      const fieldCheck = validateMutatePayload(req.body, {
        route: "/api/operator/local-review",
        allowedFields: [
          "selection",
          "subject",
          "review_goal",
          "supplied_text",
          "diff_text",
          "correlation_id",
          "idempotency_key",
        ],
      });
      if (!fieldCheck.ok) {
        auditMutateReject({
          route: "/api/operator/local-review",
          code: fieldCheck.code,
          rejected_fields: fieldCheck.rejected_fields,
          payload_sha256: sha256Hex(
            fieldCheck.code === "PAYLOAD_MAX_DEPTH_EXCEEDED" && req?.rawBody
              ? String(req.rawBody)
              : canonicalStableJson(req.body ?? null, 12)
          ),
        });
        return res.status(fieldCheck.status || 400).json({
          ok: false,
          code: fieldCheck.code,
          error: fieldCheck.error,
          rejected_fields: fieldCheck.rejected_fields,
        });
      }

      const idem = prepareIdempotencyContext(req, {
        route: "/api/operator/local-review",
        fingerprintPayload: () => ({
          selection: body.selection || {},
          subject: normalizeFreeText(body.subject, 200) || "advisory_review",
          review_goal: normalizeFreeText(body.review_goal, 600) || "Advisory review of supplied evidence",
          supplied_text: String(body.supplied_text ?? body.diff_text ?? "").trim(),
          correlation_id: typeof body.correlation_id === "string" ? body.correlation_id.trim() : "",
        }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }

      const suppliedText = String(body.supplied_text ?? body.diff_text ?? "").trim();
      if (!suppliedText) {
        return res.status(400).json({
          ok: false,
          error: "supplied_text is required for local review.",
          code: "LOCAL_REVIEW_TEXT_REQUIRED",
        });
      }
      if (suppliedText.length > LOCAL_REVIEW_MAX_CHARS) {
        return res.status(413).json({
          ok: false,
          error: `supplied_text exceeds ${LOCAL_REVIEW_MAX_CHARS} characters.`,
          code: "LOCAL_REVIEW_TEXT_TOO_LARGE",
          max_chars: LOCAL_REVIEW_MAX_CHARS,
        });
      }
      const reviewedText = redactReviewLoopText(suppliedText);
      if (reviewedText.length > LOCAL_REVIEW_MAX_CHARS) {
        return res.status(413).json({
          ok: false,
          error: `supplied_text expands beyond ${LOCAL_REVIEW_MAX_CHARS} characters after safety redaction.`,
          code: "LOCAL_REVIEW_REDACTED_TEXT_TOO_LARGE",
          max_chars: LOCAL_REVIEW_MAX_CHARS,
          submitted_chars: suppliedText.length,
          redacted_chars: reviewedText.length,
        });
      }

      const selection = resolveCouncilReviewSelection(body.selection || {});
      if (!selection.ok) {
        return res.status(400).json({
          ok: false,
          error: `Local review selection rejected: ${selection.reason || "invalid_selection"}`,
          code: "LOCAL_REVIEW_SELECTION_REJECTED",
          reason: selection.reason || "invalid_selection",
          selection: selection.selection || null,
        });
      }

      const subject = normalizeFreeText(body.subject, 200) || "advisory_review";
      const reviewGoal = normalizeFreeText(body.review_goal, 600) || "Advisory review of supplied evidence";
      const inputSha256 = sha256Hex(suppliedText);
      const plan = {
        candidate_id: `local_review_${shortHash(`${selection.seat_id}:${inputSha256}:${subject}`)}`,
        domains: ["local_review_harness_v0", "supplied_evidence"],
        blast_radius: "operator_supplied_text_only",
        changed_files: [`supplied:${subject}`],
        allowed_state_transitions: ["ready-for-review", "fixture-required", "quarantine", "split", "reject"],
        autonomy_boundary: {
          authority: LOCAL_REVIEW_AUTHORITY,
          file_reads_observed: false,
          edits_observed: false,
          tests_observed: false,
          promotion_authority: false,
        },
      };
      const rawCorrelationId = typeof body.correlation_id === "string" ? body.correlation_id.trim() : "";
      const correlationId = rawCorrelationId
        ? rawCorrelationId.replace(/[\r\n\0]+/g, "").slice(0, 128)
        : plan.candidate_id;
      const reviewer = {
        role_key: selection.seat_id,
        division_key: selection.division_key || "DIV_VII",
        primary_model: selection.model_id,
        lens: reviewGoal,
        execution_target: {
          executable: true,
          backend: "openai_compat",
          baseUrl: selection.base_url,
          apiKey: selection.api_key || "local_nop",
          model: selection.model_id,
          selected_reason: "operator_resolved_review_selection",
          isLocalIsolationRequired: true,
          base_url_host: (() => {
            try {
              return new URL(selection.base_url).host;
            } catch {
              return "";
            }
          })(),
        },
      };

      const seatBudget = selection.review_budget || {};
      const defaultTimeoutMs = Number(seatBudget.timeout_ms) || 180_000;
      const defaultMaxTokens = Number(seatBudget.max_tokens) || 900;
      const defaultMaxFindings = Number(seatBudget.max_findings) || 3;
      const seatMaxDiffChars = Number(seatBudget.max_diff_chars) || reviewedText.length;
      const envMaxDiffChars = Number(process.env.DIZZY_LOCAL_REVIEW_MAX_DIFF_CHARS || 0);
      const effectiveMaxDiffChars = Math.min(
        reviewedText.length,
        Math.max(500, envMaxDiffChars > 0 ? envMaxDiffChars : seatMaxDiffChars)
      );
      const inputTruncated = effectiveMaxDiffChars < reviewedText.length;

      const reviewStartedAtMs = Date.now();
      const review = await localReviewExecutor({
        plan,
        reviewer,
        diffText: reviewedText,
        allowCloud: false,
        trustZone: "private_self",
        timeoutMs: Math.max(10000, Number(process.env.DIZZY_LOCAL_REVIEW_TIMEOUT_MS || defaultTimeoutMs) || defaultTimeoutMs),
        maxTokens: Math.max(200, Number(process.env.DIZZY_LOCAL_REVIEW_MAX_TOKENS || defaultMaxTokens) || defaultMaxTokens),
        temperature: 0.1,
        reviewProfile: "local_fast",
        maxFindings: defaultMaxFindings,
        maxDiffChars: effectiveMaxDiffChars,
      });
      const reviewElapsedMs = Math.max(0, Date.now() - reviewStartedAtMs);

      const outputSha256 = sha256Hex(JSON.stringify(review || {}));
      const reviewExecuted = review?.status === "submitted";
      const reviewedChars = reviewExecuted ? effectiveMaxDiffChars : 0;
      const omittedChars = reviewExecuted
        ? Math.max(0, reviewedText.length - effectiveMaxDiffChars)
        : reviewedText.length;
      const omittedReason = reviewExecuted
        ? (inputTruncated ? "seat_latency_tier_diff_clamp" : "none")
        : (review?.status === "skipped" ? "not_reviewed_backend_skipped" : "not_reviewed_backend_failed");
      const receipt = makeLocalReviewReceipt({
        status: review?.status || "unknown",
        selection,
        subject,
        reviewGoal,
        inputSha256,
        inputChars: suppliedText.length,
        redactedChars: reviewedText.length,
        reviewedChars,
        omittedChars,
        inputTruncated: reviewExecuted ? inputTruncated : false,
        omittedReason,
        outputSha256,
        elapsedMs: reviewElapsedMs,
        result: review,
      });
      const reviewEventType = review?.status === "submitted"
        ? "LOCAL_REVIEW_SUBMITTED"
        : review?.status === "skipped"
          ? "LOCAL_REVIEW_SKIPPED"
          : "LOCAL_REVIEW_FAILED";
      const findingsCount = Array.isArray(review?.findings) ? review.findings.length : 0;
      const auditEntry = unifiedAuditLedger.append({
        surface: "routing",
        eventType: reviewEventType,
        correlationId,
        trustZone: "private_self",
        status: String(review?.status || "unknown"),
        summary: `Local advisory review (${selection.seat_id}/${selection.model_id}) ${review?.status || "unknown"} for '${subject}' (${findingsCount} findings)`,
        receiptSha256: outputSha256,
        metadata: {
          seat_id: selection.seat_id,
          model_id: selection.model_id,
          harness_id: selection.harness_id,
          latency_tier: selection.latency_tier || "unknown",
          authority: LOCAL_REVIEW_AUTHORITY,
          input_sha256: inputSha256,
          reviewed_chars: reviewedChars,
          omitted_chars: omittedChars,
          elapsed_ms: reviewElapsedMs,
          parse_retry_attempted: Boolean(review?.parse_retry_attempted),
          findings_count: findingsCount,
        },
      });
      const status = review?.status === "submitted"
        ? 200
        : review?.status === "skipped"
          ? 200
          : 502;
      const responseBody = {
        ok: review?.status === "submitted",
        status: review?.status || "unknown",
        authority: LOCAL_REVIEW_AUTHORITY,
        correlation_id: correlationId,
        audit_entry_hash: auditEntry.entry_hash,
        summary: review?.summary || "",
        findings: Array.isArray(review?.findings) ? review.findings : [],
        skipped_reason: review?.skipped_reason || "",
        error: review?.error || "",
        target: review?.target || null,
        ...(review?.weight_integrity ? { weight_integrity: review.weight_integrity } : {}),
        receipt,
      };
      if (releaseIdempotency) {
        releaseIdempotency({
          shouldCache: status === 200 && review?.status === "submitted",
          status,
          body: responseBody,
        });
        releaseIdempotency = null;
      }
      res.setHeader("Cache-Control", "no-store");
      return res.status(status).json(responseBody);
    } catch (error) {
      return next(error);
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  app.get("/api/operator/receipts-telemetry", (req, res) => {
    try {
      function readJsonFileIfPresent(filePath) {
        if (!fs.existsSync(filePath)) return null;
        try {
          return JSON.parse(fs.readFileSync(filePath, "utf8"));
        } catch {
          return null;
        }
      }

      function latencyBand(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return "unknown";
        if (n < 1000) return "under_1s";
        if (n < 5000) return "1s_to_5s";
        return "over_5s";
      }

      function summarizeReceipt(receipt = {}) {
        const routingPolicy = summarizeRoutingPolicyMetadata(receipt.routing_policy);
        return {
          schema_version: receipt.schema_version || "",
          task_id: receipt.task_id || "",
          timestamp: receipt.timestamp || receipt.created_at || "",
          task_class: receipt.task_class || "",
          chosen_model: receipt.chosen_model || receipt.model || "unknown",
          trust_zone: receipt.trust_zone || "private_self",
          estimated_cost_band: receipt.estimated_cost_band || receipt.cost_band || "unknown",
          latency_ms: Number.isFinite(Number(receipt.latency_ms)) ? Math.max(0, Math.round(Number(receipt.latency_ms))) : 0,
          provider_health: receipt.provider_health || "unknown",
          persisted: Boolean(receipt.persisted),
          selection: receipt.selection || routingPolicy?.selection || null,
          routing_policy: routingPolicy,
        };
      }

      function buildSeatSmokeMatrix({ receipts = [], options = [] } = {}) {
        const bySeat = new Map();
        for (const option of options) {
          if (!option?.seat_id || option.enabled === false) continue;
          bySeat.set(option.seat_id, {
            seat_id: option.seat_id,
            label: option.label || option.seat_id,
            model_id: option.model_id || "",
            harness_id: option.harness_id || "native_chat",
            adapter: option.adapter || "",
            provider_boundary: option.provider_boundary || "",
            last_status: "not_observed",
            last_observed_at: "",
            last_model_result: "",
            last_route: "",
            last_attempt_status: "",
            last_error: "",
            last_latency_ms: 0,
            evidence_source: "recent_router_receipts",
          });
        }

        for (const receipt of receipts) {
          const policy = receipt?.routing_policy;
          const selection = policy?.selection || receipt?.selection || null;
          const seatId = String(selection?.requested_seat_id || selection?.selected_seat_id || "").trim();
          if (!seatId || !bySeat.has(seatId)) continue;
          const existing = bySeat.get(seatId);
          const attempts = Array.isArray(policy?.attempts) ? policy.attempts : [];
          const lastAttempt = attempts.length ? attempts[attempts.length - 1] : null;
          const policyStatus = String(policy?.status || "").trim().toLowerCase();
          const attemptStatus = String(lastAttempt?.status || "").trim().toLowerCase();
          const succeeded = policyStatus === "succeeded" || attemptStatus === "succeeded";
          const failed = policyStatus === "blocked" || policyStatus === "failed" || attemptStatus === "failed" || attemptStatus === "blocked";
          bySeat.set(seatId, {
            ...existing,
            last_status: succeeded ? "succeeded" : failed ? "failed" : "observed",
            last_observed_at: receipt.timestamp || "",
            last_model_result: receipt.chosen_model || "",
            last_route: policy?.selected_model_or_route || lastAttempt?.route_id || "",
            last_attempt_status: lastAttempt?.status || policy?.status || "",
            last_error: lastAttempt?.error || policy?.fail_closed_reason || "",
            last_latency_ms: Number.isFinite(Number(receipt.latency_ms)) ? Math.max(0, Math.round(Number(receipt.latency_ms))) : 0,
          });
        }

        return Array.from(bySeat.values());
      }

      function summarizeReviewCycle(receipt) {
        if (!receipt || typeof receipt !== "object") return null;
        return {
          run_id: receipt.run_id || "",
          candidate_id: receipt.candidate_id || "",
          created_at: receipt.created_at || "",
          state_transition: receipt.reconciliation?.state_transition || receipt.state_transition || "unknown",
          reason: receipt.reconciliation?.reason || receipt.reason || "",
          authority: receipt.reconciliation?.authority || receipt.authority || "evidence_surfaced_not_authority",
          review_count: Array.isArray(receipt.reviews) ? receipt.reviews.length : Number(receipt.review_count || 0),
          harness_count: Array.isArray(receipt.harnesses) ? receipt.harnesses.length : Number(receipt.harness_count || 0),
        };
      }

      function summarizeCouncilVerdict(receipt) {
        if (!receipt || typeof receipt !== "object") return null;
        const gitBinding = receipt.git_binding && typeof receipt.git_binding === "object"
          ? {
              schema_version: receipt.git_binding.schema_version || "",
              branch: receipt.git_binding.branch || "unknown",
              head_commit: receipt.git_binding.head_commit || "unknown",
              is_dirty: Boolean(receipt.git_binding.is_dirty),
              status_count: Array.isArray(receipt.git_binding.status_short) ? receipt.git_binding.status_short.length : 0,
              binding_sha256: receipt.git_binding.binding_sha256 || "",
            }
          : null;
        return {
          verdict: receipt.verdict || "UNKNOWN",
          timestamp: receipt.timestamp || "",
          syntax_status: receipt.layers?.syntax?.status || "UNKNOWN",
          governance_status: receipt.layers?.governance?.status || "UNKNOWN",
          execution_status: receipt.layers?.execution?.status || "UNKNOWN",
          execution_suite_count: Array.isArray(receipt.layers?.execution?.details) ? receipt.layers.execution.details.length : 0,
          git_binding: gitBinding,
        };
      }

      const receiptsPath = path.resolve(process.cwd(), process.env.DIZZY_ROUTER_RECEIPT_PATH || "runtime/router_receipts.jsonl");
      const receiptWindowLimit = 50;
      let receiptLogTotalCount = 0;
      let recentReceipts = [];
      if (fs.existsSync(receiptsPath)) {
        const allLines = fs.readFileSync(receiptsPath, "utf8").split(/\r?\n/).filter(Boolean);
        receiptLogTotalCount = allLines.length;
        const lines = allLines.slice(-receiptWindowLimit);
        for (const line of lines) {
          try {
            recentReceipts.push(summarizeReceipt(JSON.parse(line)));
          } catch {
            // ignore malformed lines
          }
        }
      }

      const reviewCyclePath = path.resolve(process.cwd(), "reviews/review_cycle_latest.json");
      const latestReviewCycle = summarizeReviewCycle(readJsonFileIfPresent(reviewCyclePath));

      const councilVerdictPath = path.resolve(process.cwd(), "reviews/oss_council_verdict_latest.json");
      const latestCouncilVerdict = summarizeCouncilVerdict(readJsonFileIfPresent(councilVerdictPath));

      const adversarialPath = path.resolve(process.cwd(), "reviews/adversarial_verification_latest.json");
      const latestAdversarial = readJsonFileIfPresent(adversarialPath);

      const negativeCapPath = path.resolve(process.cwd(), "reviews/negative_capability_latest.json");
      const latestNegativeCap = readJsonFileIfPresent(negativeCapPath);

      const circuitBreakerPath = path.resolve(process.cwd(), "reviews/circuit_breaker_latest.json");
      const latestCircuitBreaker = readJsonFileIfPresent(circuitBreakerPath);

      const paretoFrontier = [];

      const circuitBreakers = latestCircuitBreaker ? [
        { route_id: "siliconflow_tier1_cloud", state: latestCircuitBreaker.circuit_state || "CLOSED", consecutive_failures: latestCircuitBreaker.consecutive_failures || 0, tripped_count: 1, last_failure_reason: latestCircuitBreaker.failure_reason }
      ] : [];

      const modelsSummary = {};
      const trustZonesSummary = {};
      const costBandsSummary = {};
      const latencyBandsSummary = {};
      const routingPolicyStatuses = {};
      const selectedTiersSummary = {};
      let totalLatencyMs = 0;
      let latencyCount = 0;

      for (const r of recentReceipts) {
        const m = r.chosen_model || "unknown";
        modelsSummary[m] = (modelsSummary[m] || 0) + 1;
        const tz = r.trust_zone || "private_self";
        trustZonesSummary[tz] = (trustZonesSummary[tz] || 0) + 1;
        const costBand = r.estimated_cost_band || "unknown";
        costBandsSummary[costBand] = (costBandsSummary[costBand] || 0) + 1;
        const band = latencyBand(r.latency_ms);
        latencyBandsSummary[band] = (latencyBandsSummary[band] || 0) + 1;
        if (r.routing_policy) {
          const policyStatus = r.routing_policy.status || "unknown";
          routingPolicyStatuses[policyStatus] = (routingPolicyStatuses[policyStatus] || 0) + 1;
          const selectedTier = r.routing_policy.selected_tier || "UNKNOWN";
          selectedTiersSummary[selectedTier] = (selectedTiersSummary[selectedTier] || 0) + 1;
        }
        if (typeof r.latency_ms === "number" && r.latency_ms > 0) {
          totalLatencyMs += r.latency_ms;
          latencyCount++;
        }
      }

      function getCurrentGitCheckout() {
        try {
          const headCommit = execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: process.cwd(),
            encoding: "utf8",
            timeout: 2000,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          const branch = execFileSync("git", ["branch", "--show-current"], {
            cwd: process.cwd(),
            encoding: "utf8",
            timeout: 2000,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim() || "detached";
          const status = execFileSync("git", ["status", "--porcelain"], {
            cwd: process.cwd(),
            encoding: "utf8",
            timeout: 2000,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          return {
            head_commit: headCommit,
            branch,
            is_dirty: status.length > 0,
          };
        } catch {
          return null;
        }
      }

      function evaluateCouncilFreshness(councilVerdict, currentGit) {
        const observedAt = new Date().toISOString();
        if (!councilVerdict || !councilVerdict.git_binding) {
          return {
            status: "UNAVAILABLE",
            label: "No Council Receipt",
            is_fresh: false,
            reason: "Council audit receipt or Git binding not found on disk",
            observed_at: observedAt,
            receipt_age_seconds: null,
          };
        }

        const binding = councilVerdict.git_binding;
        const receiptTime = councilVerdict.timestamp ? new Date(councilVerdict.timestamp).getTime() : 0;
        const ageSec = receiptTime > 0 ? Math.max(0, Math.round((Date.now() - receiptTime) / 1000)) : null;

        if (!currentGit || !currentGit.head_commit) {
          return {
            status: "UNVERIFIED",
            label: "Checkout Unverified",
            is_fresh: false,
            reason: "Current local Git checkout could not be read",
            receipt_age_seconds: ageSec,
            observed_at: observedAt,
          };
        }

        const receiptHeadShort = String(binding.head_commit || "").slice(0, 8);
        const currentHeadShort = String(currentGit.head_commit || "").slice(0, 8);

        if (binding.head_commit !== currentGit.head_commit) {
          return {
            status: "STALE",
            label: "Stale (HEAD Diverged)",
            is_fresh: false,
            head_match: false,
            receipt_commit: receiptHeadShort,
            current_commit: currentHeadShort,
            reason: `Receipt commit ${receiptHeadShort} diverges from checkout HEAD ${currentHeadShort}`,
            receipt_age_seconds: ageSec,
            observed_at: observedAt,
          };
        }

        if (currentGit.is_dirty && !binding.is_dirty) {
          return {
            status: "DIRTY_DRIFT",
            label: "Dirty Worktree Drift",
            is_fresh: false,
            head_match: true,
            receipt_commit: receiptHeadShort,
            current_commit: currentHeadShort,
            reason: "Checkout has uncommitted changes since council audit receipt was generated",
            receipt_age_seconds: ageSec,
            observed_at: observedAt,
          };
        }

        return {
          status: "FRESH",
          label: "Fresh (HEAD Aligned)",
          is_fresh: true,
          head_match: true,
          receipt_commit: receiptHeadShort,
          current_commit: currentHeadShort,
          reason: "Council audit receipt matches current checkout HEAD",
          receipt_age_seconds: ageSec,
          observed_at: observedAt,
        };
      }

      const currentCheckout = getCurrentGitCheckout();
      const councilFreshness = evaluateCouncilFreshness(latestCouncilVerdict, currentCheckout);
      const seatSmokeMatrix = buildSeatSmokeMatrix({
        receipts: recentReceipts,
        options: getCouncilSelectionOptions(),
      });

      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        receipt_count: recentReceipts.length,
        receipt_window_limit: receiptWindowLimit,
        receipt_log_total_count: receiptLogTotalCount,
        telemetry_generated_at: new Date().toISOString(),
        current_checkout: currentCheckout,
        council_freshness: councilFreshness,
        summary: {
          models: modelsSummary,
          trust_zones: trustZonesSummary,
          cost_bands: costBandsSummary,
          latency_bands: latencyBandsSummary,
          routing_policy_statuses: routingPolicyStatuses,
          selected_tiers: selectedTiersSummary,
          avg_latency_ms: latencyCount > 0 ? Math.round(totalLatencyMs / latencyCount) : 0,
        },
        pareto_frontier: paretoFrontier,
        circuit_breakers: circuitBreakers,
        seat_smoke_matrix: seatSmokeMatrix,
        latest_adversarial_verification: latestAdversarial,
        latest_negative_capability: latestNegativeCap,
        recent_receipts: recentReceipts.slice(-10).reverse(),
        latest_review_cycle: latestReviewCycle,
        latest_council_verdict: latestCouncilVerdict,
        authority: "evidence_surfaced_not_authority",
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: "receipts_telemetry_unavailable" });
    }
  });

  app.get("/api/operator/tension-map", (req, res) => {
    try {
      const topicId = String(req.query?.topic_id || "current_consensus");
      const map = buildTensionMap({ topicId });
      const svg = renderTensionMapSvg(map);
      res.json({
        ok: true,
        demonstration: true,
        message: "This endpoint provides illustrative demonstration data until visibly integrated.",
        tension_map: map,
        svg,
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: "tension_map_unavailable" });
    }
  });

  app.get("/api/operator/job-opportunities", (req, res) => {
    try {
      const sampleFeed = [
        { id: "opp_midnight_zk", boardSource: "midnight_network", company: "Midnight Network", title: "Senior ZK & Privacy Protocol Engineer", salaryOrPayout: "$190,000", description: "Shielded contracts and halo2 zero-knowledge proofs." },
        { id: "opp_solana_agent", boardSource: "solana_jobs", company: "Solana Ecosystem", title: "Rust Autonomous Agent Systems Lead", salaryOrPayout: "$160,000", description: "High throughput on-chain agent infrastructure in Rust and Anchor." },
        { id: "opp_dragonfly_defi", boardSource: "dragonfly_xyz", company: "Dragonfly Portfolio", title: "Smart Contract Formal Verification Engineer", salaryOrPayout: "$175,000", description: "Solidity and EVM invariant testing with Foundry." },
      ];

      const normalized = sampleFeed.map((item) => {
        const opp = normalizeJobListing(item);
        const task = convertOpportunityToBountyTask(opp);
        return { sample_only: true, opportunity: opp, task_conversion: task };
      });

      res.json({
        ok: true,
        sample_only: true,
        demonstration: true,
        message: "This endpoint provides illustrative demonstration data until visibly integrated.",
        count: normalized.length,
        opportunities: normalized,
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: "job_opportunities_unavailable" });
    }
  });

  // GET /agent/portfolio
  app.get("/agent/portfolio", (req, res) => {
    res.json({
      works: [],
    });
  });

  async function enqueueTool({ tool, payload, effect, notify, idempotencyKey, trustZone }) {
    if (!redisReady) {
      throw new Error("Redis not ready. Set REDIS_URL and run Redis.");
    }
    const maxRetries = Number(process.env.DIZZY_MAX_RETRIES || 3);
    const result = await enqueueJob(redis, queueKeys, payload, {
      type: "tool",
      tool,
      effect,
      maxRetries,
      notify,
      idempotencyKey,
      trustZone,
    });
    if (Array.isArray(result)) {
      return { jobId: result[0], deduplicated: result[1] === 0 };
    }
    return { jobId: result, deduplicated: false };
  }

  // External A2A boundary proof (W-0108 / W-0118). Uses hoisted a2aMailboxQueue & trust-store policy.
  const a2aIngressHandlers = hasA2AAuth
    ? [
        a2aBoundaryGuard({
          secretKey: a2aSecretValidation.ok ? a2aSecret : null,
          trustStore: a2aTrustStore,
          allowedAlgorithms: opts.a2aAllowedAlgorithms,
          nonceCache: a2aReplayWindowStore.asIngressNonceCache(),
        }),
        requestBoundaryAuditGuard,
      ]
    : [(_req, res) => res.status(503).json({ ok: false, error: a2aSecretValidation.reason || "DIZZY_A2A_SECRET is required" })];
  app.post("/api/a2a/incoming", ...a2aIngressHandlers, async (req, res, next) => {
    try {
      const isEnvelope = req.body?.schema_version === A2A_SIGNED_ENVELOPE_SCHEMA;
      const isMessage = req.body?.schema_version === A2A_MESSAGE_SCHEMA || req.body?.schema === "dizzy.a2a_message.v1";

      if (!isEnvelope && !isMessage) {
        return res.status(400).json({ ok: false, error: "Invalid A2A schema" });
      }

      if (isMessage && !isEnvelope) {
        return res.status(400).json({ ok: false, error: "Signed A2A envelope required for mailbox admission" });
      }

      const envelopeCheck = validateMutatePayload(req.body, {
        route: "/api/a2a/incoming",
        allowedFields: [
          "schema_version",
          "envelope_id",
          "message_id",
          "sender_id",
          "recipient_id",
          "signature_algorithm",
          "signer_key_id",
          "signed_payload_sha256",
          "detached_signature",
          "timestamp",
          "nonce",
          "message",
        ],
        maxDepth: 24,
      });
      if (!envelopeCheck.ok) {
        auditMutateReject({
          route: "/api/a2a/incoming",
          code: envelopeCheck.code,
          rejected_fields: envelopeCheck.rejected_fields,
          payload_sha256: sha256Hex(
            envelopeCheck.code === "PAYLOAD_MAX_DEPTH_EXCEEDED" && req?.rawBody
              ? String(req.rawBody)
              : canonicalStableJson(req.body ?? null, 12)
          ),
        });
        return res.status(envelopeCheck.status || 400).json({
          ok: false,
          code: envelopeCheck.code,
          error: envelopeCheck.error,
          rejected_fields: envelopeCheck.rejected_fields || [],
        });
      }

      // Durable idempotency tombstone across restarts & post-ACK retries:
      // once a message_id has already been checkpointed or finalized in HitlApprovalGateway,
      // reject re-admission into the ephemeral mailbox while still allowing orphaned 'running'
      // (checkpoint_id === null) runs to recover cleanly through dispatch-next.
      const incomingMessageId = String(req.body?.message_id || req.body?.message?.message_id || "").trim();
      const existingHitlRun = incomingMessageId ? hitlApprovalGateway.getRun(incomingMessageId) : null;
      if (existingHitlRun && (existingHitlRun.checkpoint_id || existingHitlRun.workflow_state !== "running")) {
        const verification = verifyA2AMessageEnvelope(req.body, {
          trustStore: a2aMailboxQueue.trustStore,
          secretKey: a2aMailboxQueue.secretKey,
          allowedAlgorithms: a2aMailboxQueue.allowedAlgorithms,
          maxClockSkewMs: a2aMailboxQueue.maxClockSkewMs,
          seenNonces: a2aMailboxQueue.seenNonces,
        });
        if (!verification.ok) {
          return res.status(400).json({ ok: false, error: `A2A envelope verification failed: ${verification.reason}` });
        }
        unifiedAuditLedger.append({
          surface: "a2a_mailbox",
          eventType: "A2A_ENVELOPE_DEDUPLICATED",
          correlationId: incomingMessageId,
          workflowState: existingHitlRun.workflow_state,
          status: "deduplicated",
          summary: `Deduplicated retried A2A message '${incomingMessageId}' already in HITL state '${existingHitlRun.workflow_state}'`,
        });
        return res.json({
          ok: true,
          deduplicated: true,
          reason: "already_handed_off_to_hitl",
          receipt: {
            schema_version: "dizzy.a2a_mailbox_receipt.v1",
            action: "DEDUPLICATED",
            message_id: incomingMessageId,
            checkpoint_id: existingHitlRun.checkpoint_id || null,
            workflow_state: existingHitlRun.workflow_state,
            timestamp: new Date().toISOString(),
          },
        });
      }

      try {
        const receipt = a2aMailboxQueue.enqueue(req.body);
        unifiedAuditLedger.append({
          surface: "a2a_mailbox",
          eventType: "A2A_ENVELOPE_ENQUEUED",
          correlationId: receipt.message_id,
          status: receipt.sanitization_status || "ENQUEUED",
          summary: `Enqueued signed A2A message from '${receipt.sender_id}' to '${receipt.recipient_id}'`,
          receiptSha256: receipt.sanitization_receipt_sha256 || null,
        });
        return res.json({ ok: true, receipt });
      } catch (err) {
        unifiedAuditLedger.append({
          surface: "a2a_mailbox",
          eventType: "A2A_ENVELOPE_BLOCKED",
          status: "blocked",
          summary: String(err?.message || "A2A message rejected"),
        });
        return res.status(400).json({ ok: false, error: err.message });
      }
    } catch (e) {
      next(e);
    }
  });

  app.get("/api/a2a/mailbox/stats", operatorDashboardReadAuthGuard, (req, res) => {
    res.json({
      ok: true,
      stats: a2aMailboxQueue.getStats(),
      replay_window: a2aReplayWindowStore.getStats(),
    });
  });

  app.get("/api/operator/council-bridge-status", operatorDashboardReadAuthGuard, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      bridge_status: buildCouncilBridgeStatus({
        mailboxStats: a2aMailboxQueue.getStats(),
        a2aAuthConfigured: hasA2AAuth,
      }),
    });
  });

  app.get("/api/operator/trajectory-diagnostics", operatorDashboardReadAuthGuard, (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const includeAccepted = parseBool(req.query.include_accepted);
      const maxRows = parseInt(req.query.max_rows, 10) || 500;
      const diagnostics = inspectTrajectoryLedger({ includeAccepted, maxRows });
      res.json({
        ok: true,
        diagnostics
      });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/operator/daemon-hygiene", operatorDashboardReadAuthGuard, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      telemetry: sampleDaemonTelemetry(),
    });
  });

  app.post(
    "/api/operator/daemon-hygiene/prune",
    operatorDashboardMutationAuthGuard,
    fieldGuard("/api/operator/daemon-hygiene/prune", { allowedFields: ["force", "idempotency_key"] }),
    async (req, res, next) => {
    let releaseIdempotency = null;
    try {
      const force = Boolean(req.body?.force);
      const idem = prepareIdempotencyContext(req, {
        route: "/api/operator/daemon-hygiene/prune",
        fingerprintPayload: () => ({ force }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }
      const receipt = await pruneOperationalResidue({
        force,
        cachePruner: dashboardCachePruner || undefined,
      });
      unifiedAuditLedger.append({
        surface: "system",
        eventType: "DAEMON_HYGIENE_PRUNED",
        status: "ok",
        summary: `Pruned operational residue (force=${force})`,
        receiptSha256: receipt?.receipt_sha256 || null,
      });
      const responseBody = { ok: true, receipt };
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
        releaseIdempotency = null;
      }
      res.json(responseBody);
    } catch (err) {
      next(err);
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  // Unified Operator Inbox (approvals, blockers, spend stops, questions in ONE calm view)
  app.get("/api/operator/inbox", operatorDashboardReadAuthGuard, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const mStats = a2aMailboxQueue.getStats();
    const bridgeStatus = buildCouncilBridgeStatus({
      mailboxStats: mStats,
      a2aAuthConfigured: hasA2AAuth,
    });
    const inbox = operatorInbox.buildInboxSnapshot({
      hitlGateway: hitlApprovalGateway,
      costKillSwitch,
      watchdogAlerts,
      deadLetterCount: mStats.dead_letter_count,
      councilBridgeStatus: bridgeStatus,
    });
    res.json({ ok: true, inbox });
  });

  app.post(
    "/api/operator/a2a/dispatch-next",
    operatorDashboardMutationAuthGuard,
    fieldGuard("/api/operator/a2a/dispatch-next", { allowedFields: ["recipient_id", "idempotency_key"] }),
    (req, res) => {
      let releaseIdempotency = null;
      try {
        const recipientId = String(req.body?.recipient_id || "oss_council").trim() || "oss_council";
        const idem = prepareIdempotencyContext(req, {
          route: "/api/operator/a2a/dispatch-next",
          fingerprintPayload: () => ({ recipient_id: recipientId }),
        });
        if (!idem.ok) {
          return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
        }
        if (idem.present) {
          const decision = routeIdempotencyStore.begin(idem);
          if (decision.action === "replay") {
            res.setHeader("Idempotency-Replayed", "true");
            return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
          }
          if (decision.action === "conflict") {
            if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
            return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
          }
          releaseIdempotency = decision.release;
        }
        const result = dispatchNextA2AToCouncilHitl({
          a2aMailboxQueue,
          hitlApprovalGateway,
          unifiedAuditLedger,
          recipientId,
        });
        if (releaseIdempotency) {
          releaseIdempotency({
            shouldCache: Boolean(result?.dispatched || result?.deduplicated),
            status: 200,
            body: result,
          });
          releaseIdempotency = null;
        }
        return res.json(result);
      } catch (err) {
        const status = err?.code === "COUNCIL_ENGINE_UNAVAILABLE" ? 503 : 400;
        return res.status(status).json({
          ok: false,
          code: err?.code || "A2A_COUNCIL_DISPATCH_FAILED",
          error: String(err?.message || "Failed to dispatch A2A task to CouncilEngine"),
        });
      } finally {
        if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
      }
    }
  );

  app.get("/api/operator/a2a/receipts", operatorDashboardReadAuthGuard, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const correlationId = String(req.query?.correlation_id || "").trim();
    const recipientId = String(req.query?.recipient_id || "").trim();
    const limit = parsePositiveInt(req.query?.limit, 50);
    const receipts = readSignedOutboundA2AReceipts({
      outboxPath: a2aOutboundReceiptsPath,
      correlationId,
      recipientId,
      limit,
    });
    return res.json({
      ok: true,
      count: receipts.length,
      receipts,
    });
  });

  app.post(
    "/api/operator/inbox/resolve",
    operatorDashboardMutationAuthGuard,
    fieldGuard("/api/operator/inbox/resolve", {
      allowedFields: [
        "action",
        "resume_token",
        "run_id",
        "action_type",
        "action_payload",
        "context",
        "question_id",
        "answer",
        "approver_id",
        "actor_id",
        "reason",
        "idempotency_key",
      ],
      forbiddenNested: {
        context: [
          ...PRIVILEGED_ESCALATION_KEYS,
          "a2a_message_id",
          "a2a_lease_token",
          "a2a_sender_id",
          "a2a_recipient_id",
          "sender_id",
          "recipient_id",
          "run_id",
          "sanitization_status",
          "sanitization_receipt_sha256",
        ],
        action_payload: [...PRIVILEGED_ESCALATION_KEYS],
      },
    }),
    (req, res) => {
      let releaseIdempotency = null;
      try {
        const idem = prepareIdempotencyContext(req, {
          route: "/api/operator/inbox/resolve",
          fingerprintPayload: () => ({
            action: String(req.body?.action || "").trim().toLowerCase(),
            resume_token: String(req.body?.resume_token || ""),
            run_id: req.body?.run_id ?? null,
            action_type: req.body?.action_type ?? null,
            action_payload: req.body?.action_payload ?? null,
            context: req.body?.context ?? null,
            question_id: req.body?.question_id ?? null,
            answer: req.body?.answer ?? null,
            approver_id: req.body?.approver_id ?? null,
            actor_id: req.body?.actor_id ?? null,
            reason: req.body?.reason ?? null,
          }),
        });
        if (!idem.ok) {
          return res.status(idem.status || 400).json({
            ok: false,
            code: idem.code,
            error: idem.error,
          });
        }
        if (idem.present) {
          const decision = routeIdempotencyStore.begin(idem);
          if (decision.action === "replay") {
            res.setHeader("Idempotency-Replayed", "true");
            return res.status(decision.status).json({
              ...decision.body,
              idempotent_replay: true,
            });
          }
          if (decision.action === "conflict") {
            if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
            return res.status(decision.status).json({
              ok: false,
              code: decision.code,
              error: decision.error,
            });
          }
          releaseIdempotency = decision.release;
        }

        const sendIdempotentJson = (status, body) => {
          if (releaseIdempotency) {
            releaseIdempotency({
              shouldCache: status >= 200 && status < 300,
              status,
              body,
            });
            releaseIdempotency = null;
          }
          return res.status(status).json(body);
        };

      const action = String(req.body?.action || "").trim().toLowerCase();
      if (action === "request_approval") {
        const created = hitlApprovalGateway.createCheckpoint({
          actionType: String(req.body?.action_type || "operator_gated_action"),
          actionPayload: req.body?.action_payload || {},
          context: req.body?.context || {},
        });
        unifiedAuditLedger.append({
          surface: "hitl_approval",
          eventType: "CHECKPOINT_CREATED",
          correlationId: created.checkpoint.checkpoint_id,
          workflowState: created.checkpoint.workflow_state,
          status: "waiting_for_approval",
          summary: `Created HITL checkpoint for '${created.checkpoint.action_type}'`,
          receiptSha256: created.receipt.receipt_sha256,
        });
        return sendIdempotentJson(200, { ok: true, result: created });
      }

      if (action === "approve" || action === "reject") {
        const resolved = hitlApprovalGateway.resolveCheckpoint({
          resumeToken: String(req.body?.resume_token || ""),
          action: action.toUpperCase(),
          approverId: String(req.body?.approver_id || "operator_dashboard"),
          reason: req.body?.reason || null,
        });
        unifiedAuditLedger.append({
          surface: "hitl_approval",
          eventType: action === "approve" ? "CHECKPOINT_APPROVED" : "CHECKPOINT_REJECTED",
          correlationId: resolved.run_id || resolved.checkpoint_id,
          workflowState: resolved.workflow_state,
          status: resolved.workflow_state,
          summary: `Operator ${resolved.workflow_state} checkpoint '${resolved.checkpoint_id}'`,
          receiptSha256: resolved.resolution_receipt.resolution_sha256,
        });
        const a2aAck = action === "reject"
          ? acknowledgeLinkedA2ALease({
            runId: resolved.run_id || null,
            outcome: "REJECTED_BY_OPERATOR",
            hitlApprovalGateway,
            a2aMailboxQueue,
            unifiedAuditLedger,
          })
          : null;
        const outboundA2AReceipt = action === "reject"
          ? createSignedOutboundA2AReceipt({
            runId: resolved.run_id || null,
            outcome: "REJECTED_BY_OPERATOR",
            checkpointId: resolved.checkpoint_id,
            workflowState: resolved.workflow_state,
            actorId: String(req.body?.approver_id || "operator_dashboard"),
            reason: req.body?.reason || null,
            resolutionReceiptSha256: resolved.resolution_receipt?.resolution_sha256 || null,
            hitlApprovalGateway,
            a2aMailboxQueue,
            unifiedAuditLedger,
            ed25519PrivateKey: a2aOutboundEd25519PrivateKey,
            signerKeyId: a2aOutboundSignerKeyId,
            outboxPath: a2aOutboundReceiptsPath,
          })
          : null;
        return sendIdempotentJson(200, {
          ok: true,
          result: resolved,
          ...(a2aAck ? { a2a_ack: a2aAck } : {}),
          ...(outboundA2AReceipt ? { outbound_a2a_receipt: outboundA2AReceipt } : {}),
        });
      }

      if (action === "resume") {
        const resumed = hitlApprovalGateway.resumeCheckpoint({
          resumeToken: String(req.body?.resume_token || ""),
          runId: req.body?.run_id || null,
          actorId: String(req.body?.actor_id || "operator_dashboard"),
        });
        unifiedAuditLedger.append({
          surface: "hitl_approval",
          eventType: "CHECKPOINT_RESUMED",
          correlationId: resumed.run_id || resumed.checkpoint_id,
          workflowState: resumed.workflow_state,
          status: "resumed",
          summary: `Resumed approved checkpoint '${resumed.checkpoint_id}'`,
        });
        const a2aAck = acknowledgeLinkedA2ALease({
          runId: resumed.run_id || req.body?.run_id || null,
          outcome: "APPROVED_AND_RESUMED",
          hitlApprovalGateway,
          a2aMailboxQueue,
          unifiedAuditLedger,
        });
        const storedCheckpoint = hitlApprovalGateway.checkpoints?.get?.(resumed.checkpoint_id);
        const outboundA2AReceipt = createSignedOutboundA2AReceipt({
          runId: resumed.run_id || req.body?.run_id || null,
          outcome: "APPROVED_AND_RESUMED",
          checkpointId: resumed.checkpoint_id,
          workflowState: resumed.workflow_state,
          actorId: String(req.body?.actor_id || "operator_dashboard"),
          resolutionReceiptSha256:
            resumed.resolution_receipt?.resolution_sha256
            || storedCheckpoint?.resolution?.resolution_sha256
            || resumed.audit_entry_hash
            || null,
          hitlApprovalGateway,
          a2aMailboxQueue,
          unifiedAuditLedger,
          ed25519PrivateKey: a2aOutboundEd25519PrivateKey,
          signerKeyId: a2aOutboundSignerKeyId,
          outboxPath: a2aOutboundReceiptsPath,
        });
        return sendIdempotentJson(200, {
          ok: true,
          result: resumed,
          ...(a2aAck ? { a2a_ack: a2aAck } : {}),
          ...(outboundA2AReceipt ? { outbound_a2a_receipt: outboundA2AReceipt } : {}),
        });
      }

      if (action === "cancel") {
        const cancelled = hitlApprovalGateway.cancelRun({
          runId: req.body?.run_id || null,
          resumeToken: req.body?.resume_token || null,
          actorId: String(req.body?.actor_id || req.body?.approver_id || "operator_dashboard"),
          reason: req.body?.reason || "Cancelled by operator",
        });
        unifiedAuditLedger.append({
          surface: "hitl_approval",
          eventType: "CHECKPOINT_CANCELLED",
          correlationId: cancelled.run_id || cancelled.checkpoint_id,
          workflowState: cancelled.workflow_state,
          status: "cancelled",
          summary: `Operator cancelled checkpoint '${cancelled.checkpoint_id || cancelled.run_id}'`,
          receiptSha256: cancelled.audit_entry_hash || null,
        });
        const a2aAck = acknowledgeLinkedA2ALease({
          runId: cancelled.run_id || req.body?.run_id || null,
          outcome: "CANCELLED_BY_OPERATOR",
          hitlApprovalGateway,
          a2aMailboxQueue,
          unifiedAuditLedger,
        });
        const outboundA2AReceipt = createSignedOutboundA2AReceipt({
          runId: cancelled.run_id || req.body?.run_id || null,
          outcome: "CANCELLED_BY_OPERATOR",
          checkpointId: cancelled.checkpoint_id,
          workflowState: cancelled.workflow_state,
          actorId: String(req.body?.actor_id || req.body?.approver_id || "operator_dashboard"),
          reason: req.body?.reason || "Cancelled by operator",
          resolutionReceiptSha256: cancelled.audit_entry_hash || null,
          hitlApprovalGateway,
          a2aMailboxQueue,
          unifiedAuditLedger,
          ed25519PrivateKey: a2aOutboundEd25519PrivateKey,
          signerKeyId: a2aOutboundSignerKeyId,
          outboxPath: a2aOutboundReceiptsPath,
        });
        return sendIdempotentJson(200, {
          ok: true,
          result: cancelled,
          ...(a2aAck ? { a2a_ack: a2aAck } : {}),
          ...(outboundA2AReceipt ? { outbound_a2a_receipt: outboundA2AReceipt } : {}),
        });
      }

      if (action === "answer_question") {
        const answered = operatorInbox.answerQuestion({
          questionId: req.body?.question_id,
          answer: req.body?.answer,
          actorId: req.body?.actor_id || "operator_dashboard",
        });
        return sendIdempotentJson(200, { ok: true, result: answered });
      }

      return res.status(400).json({
        ok: false,
        code: "INVALID_INBOX_ACTION",
        error: "Unsupported inbox action. Expected approve, reject, resume, cancel, request_approval, or answer_question.",
      });
    } catch (err) {
      const status = err?.code === "ILLEGAL_STATE_TRANSITION" ? 409 : 400;
      return res.status(status).json({
        ok: false,
        code: err?.code || "INBOX_RESOLUTION_FAILED",
        error: String(err?.message || "Failed to resolve inbox item"),
      });
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  // Inspect / Replay Debug Session endpoint (kept separate from main conversation UI)
  app.get("/api/operator/audit-replay", operatorDashboardReadAuthGuard, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const correlationId = String(req.query?.correlation_id || "").trim();
    const replay = unifiedAuditLedger.replayCorrelation(correlationId);
    res.json({ ok: true, replay });
  });

  // Trajectory Replay Debugger & Comparative Divergence Endpoints
  app.get("/api/operator/trajectory-replay", operatorDashboardReadAuthGuard, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const correlationId = String(req.query?.correlation_id || "").trim();
    const replay = unifiedAuditLedger.replayCorrelation(correlationId);
    const session = hydrateTrajectorySessionFromAuditReplay(replay);
    let forkedSnapshot = null;
    if (req.query?.fork_at !== undefined && String(req.query.fork_at).trim() !== "") {
      const forkStep = Number(req.query.fork_at);
      if (!Number.isInteger(forkStep) || forkStep < 0 || forkStep >= session.hops.length) {
        return res.status(400).json({
          ok: false,
          code: "INVALID_FORK_STEP_INDEX",
          error: `fork_at must be an integer between 0 and ${Math.max(0, session.hops.length - 1)} (session has ${session.hops.length} hop(s)).`,
        });
      }
      forkedSnapshot = session.forkAt(forkStep).getSnapshot();
    }
    return res.json({
      ok: true,
      correlation_id: replay.correlation_id,
      chain_verified: replay.chain_verified,
      session: session.getSnapshot(),
      ...(forkedSnapshot ? { forked_session: forkedSnapshot } : {}),
    });
  });

  app.post(
    "/api/operator/trajectory-replay/compare",
    operatorDashboardMutationAuthGuard,
    fieldGuard("/api/operator/trajectory-replay/compare", {
      allowedFields: [
        "golden_correlation_id",
        "candidate_correlation_id",
        "golden_hops",
        "candidate_hops",
        "fork_step_index",
        "semantic_threshold",
        "cost_regression_tolerance",
        "idempotency_key",
      ],
      maxDepth: 20,
    }),
    (req, res) => {
      let releaseIdempotency = null;
      try {
        res.setHeader("Cache-Control", "no-store");
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const goldenCorrelationId = String(body.golden_correlation_id || "").trim();
        const candidateCorrelationId = String(body.candidate_correlation_id || "").trim();
        const hasForkStep = body.fork_step_index !== undefined && body.fork_step_index !== null && String(body.fork_step_index).trim() !== "";
        const forkStepIndex = hasForkStep ? Number(body.fork_step_index) : null;

        if (hasForkStep && (!Number.isInteger(forkStepIndex) || forkStepIndex < 0)) {
          return res.status(400).json({
            ok: false,
            code: "INVALID_FORK_STEP_INDEX",
            error: "fork_step_index must be a non-negative integer when provided.",
          });
        }
        if (body.golden_hops !== undefined && (!Array.isArray(body.golden_hops) || body.golden_hops.length > 500)) {
          return res.status(400).json({
            ok: false,
            code: "INVALID_TRAJECTORY_HOPS",
            error: "golden_hops must be an array of at most 500 hops.",
          });
        }
        if (body.candidate_hops !== undefined && (!Array.isArray(body.candidate_hops) || body.candidate_hops.length > 500)) {
          return res.status(400).json({
            ok: false,
            code: "INVALID_TRAJECTORY_HOPS",
            error: "candidate_hops must be an array of at most 500 hops.",
          });
        }

        const idem = prepareIdempotencyContext(req, {
          route: "/api/operator/trajectory-replay/compare",
          fingerprintPayload: () => ({
            golden_correlation_id: goldenCorrelationId,
            candidate_correlation_id: candidateCorrelationId,
            golden_hops: body.golden_hops ?? null,
            candidate_hops: body.candidate_hops ?? null,
            fork_step_index: forkStepIndex,
            semantic_threshold: body.semantic_threshold ?? null,
            cost_regression_tolerance: body.cost_regression_tolerance ?? null,
          }),
        });
        if (!idem.ok) {
          return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
        }
        if (idem.present) {
          const decision = routeIdempotencyStore.begin(idem);
          if (decision.action === "replay") {
            res.setHeader("Idempotency-Replayed", "true");
            return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
          }
          if (decision.action === "conflict") {
            if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
            return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
          }
          releaseIdempotency = decision.release;
        }

        let goldenSession = null;
        let goldenHops = [];
        if (Array.isArray(body.golden_hops)) {
          goldenHops = body.golden_hops;
        } else {
          goldenSession = hydrateTrajectorySessionFromAuditReplay(
            unifiedAuditLedger.replayCorrelation(goldenCorrelationId)
          );
          goldenHops = goldenSession.hops;
        }

        let forkedSnapshot = null;
        if (hasForkStep) {
          if (!goldenSession) {
            goldenSession = hydrateTrajectorySessionFromAuditReplay({
              correlation_id: goldenCorrelationId || "supplied_golden",
              steps: [],
            });
            for (const hop of goldenHops) goldenSession.recordHop(hop);
          }
          if (forkStepIndex >= goldenSession.hops.length) {
            return res.status(400).json({
              ok: false,
              code: "INVALID_FORK_STEP_INDEX",
              error: `fork_step_index ${forkStepIndex} exceeds golden trajectory hop count (${goldenSession.hops.length}).`,
            });
          }
          forkedSnapshot = goldenSession.forkAt(forkStepIndex).getSnapshot();
        }

        let candidateHops = [];
        if (Array.isArray(body.candidate_hops)) {
          candidateHops = body.candidate_hops;
        } else if (candidateCorrelationId) {
          candidateHops = hydrateTrajectorySessionFromAuditReplay(
            unifiedAuditLedger.replayCorrelation(candidateCorrelationId)
          ).hops;
        } else if (forkedSnapshot) {
          candidateHops = forkedSnapshot.hops;
        } else {
          candidateHops = goldenHops;
        }

        const diffReceipt = compareTrajectories(goldenHops, candidateHops, {
          semanticThreshold: Number.isFinite(Number(body.semantic_threshold))
            ? Number(body.semantic_threshold)
            : undefined,
          costRegressionTolerance: Number.isFinite(Number(body.cost_regression_tolerance))
            ? Number(body.cost_regression_tolerance)
            : undefined,
        });

        unifiedAuditLedger.append({
          surface: "routing",
          eventType: "TRAJECTORY_REPLAY_COMPARED",
          correlationId: goldenCorrelationId || candidateCorrelationId || "traj_compare",
          status: diffReceipt.primary_classification,
          summary: `Trajectory compare classified as ${diffReceipt.primary_classification} (${diffReceipt.divergence_count} divergence(s))`,
          receiptSha256: diffReceipt.receipt_sha256,
          metadata: {
            golden_correlation_id: goldenCorrelationId || "recent_tail",
            candidate_correlation_id: candidateCorrelationId || (forkedSnapshot ? "forked_from_golden" : "self"),
            fork_step_index: forkStepIndex,
            divergence_count: diffReceipt.divergence_count,
          },
        });

        const responseBody = {
          ok: true,
          diff_receipt: diffReceipt,
          golden_hop_count: goldenHops.length,
          candidate_hop_count: candidateHops.length,
          ...(forkedSnapshot ? { forked_session: forkedSnapshot } : {}),
        };
        if (releaseIdempotency) {
          releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
          releaseIdempotency = null;
        }
        return res.json(responseBody);
      } catch (err) {
        return res.status(400).json({
          ok: false,
          code: "TRAJECTORY_COMPARE_FAILED",
          error: String(err?.message || "Failed to compare trajectories"),
        });
      } finally {
        if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
      }
    }
  );

  // Spending Caps & Alerts
  app.get("/api/operator/budget-status", operatorDashboardReadAuthGuard, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const sessionId = String(req.query?.session_id || "default_session").trim();
    res.json({ ok: true, budget: costKillSwitch.getBudgetTelemetry({ sessionId }) });
  });

  app.post(
    "/api/operator/budget-reset",
    operatorDashboardMutationAuthGuard,
    fieldGuard("/api/operator/budget-reset", { allowedFields: ["session_id", "reason", "idempotency_key"] }),
    (req, res) => {
      let releaseIdempotency = null;
      try {
        const sessionId = req.body?.session_id || null;
        const idem = prepareIdempotencyContext(req, {
          route: "/api/operator/budget-reset",
          fingerprintPayload: () => ({
            session_id: sessionId,
            reason: req.body?.reason ?? null,
          }),
        });
        if (!idem.ok) {
          return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
        }
        if (idem.present) {
          const decision = routeIdempotencyStore.begin(idem);
          if (decision.action === "replay") {
            res.setHeader("Idempotency-Replayed", "true");
            return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
          }
          if (decision.action === "conflict") {
            if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
            return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
          }
          releaseIdempotency = decision.release;
        }
        const receipt = costKillSwitch.reset({
          authorizationKey: authToken && authToken.length >= 16 ? authToken : "local_loopback_operator_auth_key",
          sessionId,
        });
        unifiedAuditLedger.append({
          surface: "cost_guard",
          eventType: "COST_KILL_SWITCH_RESET",
          status: "reset",
          summary: "Operator reset Cost Kill-Switch",
          receiptSha256: receipt.receipt_sha256,
        });
        const responseBody = { ok: true, receipt };
        if (releaseIdempotency) {
          releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
          releaseIdempotency = null;
        }
        res.json(responseBody);
      } catch (err) {
        res.status(400).json({ ok: false, error: String(err?.message || "Failed to reset budget guard") });
      } finally {
        if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
      }
    }
  );

  // Task / Thread Subscriptions & Structured External Event Triggers
  app.get("/api/operator/subscriptions", operatorDashboardReadAuthGuard, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, subscriptions: eventTriggerRouter.listSubscriptions() });
  });

  app.post(
    "/api/operator/subscriptions",
    operatorDashboardMutationAuthGuard,
    fieldGuard("/api/operator/subscriptions", {
      allowedFields: ["task_id", "thread_id", "worker_id", "trust_zone", "allowed_sources", "ttl_ms", "idempotency_key"],
      allowTrustZone: true,
    }),
    (req, res) => {
    let releaseIdempotency = null;
    try {
      const idem = prepareIdempotencyContext(req, {
        route: "/api/operator/subscriptions",
        fingerprintPayload: () => ({
          task_id: req.body?.task_id ?? null,
          thread_id: req.body?.thread_id ?? null,
          worker_id: req.body?.worker_id ?? null,
          trust_zone: req.body?.trust_zone || "private_self",
          allowed_sources: req.body?.allowed_sources || null,
          ttl_ms: req.body?.ttl_ms || null,
        }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }
      const sub = eventTriggerRouter.subscribeTask({
        taskId: req.body?.task_id,
        threadId: req.body?.thread_id,
        workerId: req.body?.worker_id,
        trustZone: req.body?.trust_zone || "private_self",
        allowedSources: req.body?.allowed_sources || null,
        ttlMs: req.body?.ttl_ms || null,
      });
      unifiedAuditLedger.append({
        surface: "event_trigger",
        eventType: "EVENT_SUBSCRIPTION_CREATED",
        correlationId: sub.subscription_id,
        trustZone: sub.trust_zone,
        status: "subscribed",
        summary: `Subscribed worker '${sub.worker_id}' to task='${sub.task_id || "-"}' thread='${sub.thread_id || "-"}'`,
      });
      const responseBody = { ok: true, subscription: sub };
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
        releaseIdempotency = null;
      }
      res.json(responseBody);
    } catch (err) {
      res.status(400).json({ ok: false, error: String(err?.message || "Invalid subscription request") });
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  app.post("/api/events/trigger", operatorControlAuthGuard, async (req, res) => {
    let releaseIdempotency = null;
    try {
      const safetyCheck = validateMutatePayload(req.body ?? {}, {
        route: "/api/events/trigger",
        allowTrustZone: true,
        maxDepth: 20,
      });
      if (!safetyCheck.ok) {
        auditMutateReject({
          route: "/api/events/trigger",
          code: safetyCheck.code,
          rejected_fields: safetyCheck.rejected_fields,
          payload_sha256: sha256Hex(
            safetyCheck.code === "PAYLOAD_MAX_DEPTH_EXCEEDED" && req?.rawBody
              ? String(req.rawBody)
              : canonicalStableJson(req.body ?? null, 12)
          ),
        });
        return res.status(safetyCheck.status || 400).json({
          ok: false,
          code: safetyCheck.code,
          error: safetyCheck.error,
          rejected_fields: safetyCheck.rejected_fields || [],
        });
      }
      const idem = prepareIdempotencyContext(req, {
        route: "/api/events/trigger",
        fingerprintPayload: () => ({
          event_id: req.body?.event_id ?? null,
          event_type: req.body?.event_type ?? null,
          source: req.body?.source ?? null,
          trust_zone: req.body?.trust_zone ?? null,
          task_id: req.body?.task_id ?? null,
          thread_id: req.body?.thread_id ?? null,
          payload: req.body?.payload ?? null,
        }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }
      const outcome = await eventTriggerRouter.ingestEvent(req.body || {});
      unifiedAuditLedger.append({
        surface: "event_trigger",
        eventType: outcome.accepted ? "EXTERNAL_EVENT_ACCEPTED" : "EXTERNAL_EVENT_DROPPED",
        correlationId: String(req.body?.task_id || req.body?.thread_id || req.body?.event_id || ""),
        trustZone: String(req.body?.trust_zone || "outside_contact"),
        workflowState: outcome.workflow_state,
        status: outcome.workflow_state,
        summary: outcome.accepted
          ? `Event '${req.body?.event_type}' routed (${outcome.workflow_state})`
          : `Event dropped by deterministic code filter: ${outcome.drop_reason}`,
        receiptSha256: outcome.receipt.receipt_sha256,
      });
      const responseBody = { ok: true, outcome };
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
        releaseIdempotency = null;
      }
      res.json(responseBody);
    } catch (err) {
      res.status(400).json({ ok: false, error: String(err?.message || "Event trigger failed") });
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  // Watchdog Progress & Seat Health Check
  app.post(
    "/api/operator/watchdog-check",
    operatorDashboardMutationAuthGuard,
    fieldGuard("/api/operator/watchdog-check", {
      allowedFields: ["seat_health", "tool", "args", "state_delta", "summary", "idempotency_key"],
    }),
    (req, res) => {
    let releaseIdempotency = null;
    try {
      const idem = prepareIdempotencyContext(req, {
        route: "/api/operator/watchdog-check",
        fingerprintPayload: () => ({
          seat_health: req.body?.seat_health ?? null,
          tool: req.body?.tool ?? null,
          args: req.body?.args ?? null,
          state_delta: req.body?.state_delta ?? null,
          summary: req.body?.summary ?? null,
        }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }
      const seatHealth = req.body?.seat_health;
      if (seatHealth && typeof seatHealth === "object" && seatHealth.healthy === false) {
        const seatId = normalizeIdentifier(seatHealth.seat_id || "unknown_seat", "unknown_seat");
        const reasonMsg = normalizeFreeText(seatHealth.reason || `Unhealthy seat '${seatId}' detected`, 240);
        const alertId = `wd_seat_${Date.now()}`;
        pushWatchdogAlert({
          alert_id: alertId,
          state: "UNHEALTHY_SEAT_ESCALATED",
          reason_code: "UNHEALTHY_SEAT",
          message: reasonMsg,
          correlation_id: `seat_${seatId}`,
          timestamp: new Date().toISOString(),
        });
        const entry = unifiedAuditLedger.append({
          surface: "watchdog",
          eventType: "WATCHDOG_UNHEALTHY_SEAT",
          correlationId: `seat_${seatId}`,
          status: "UNHEALTHY_SEAT_ESCALATED",
          summary: reasonMsg,
        });
        const responseBody = {
          ok: true,
          watchdog: {
            ok: false,
            status: "UNHEALTHY_SEAT_ESCALATED",
            seat_id: seatId,
            error: reasonMsg,
            audit_entry_hash: entry.entry_hash,
          },
        };
        if (releaseIdempotency) {
          releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
          releaseIdempotency = null;
        }
        return res.json(responseBody);
      }

      const stepOutcome = runawayWatchdog.recordStep({
        tool: String(req.body?.tool || "unknown_tool"),
        args: req.body?.args || {},
        stateDelta: req.body?.state_delta || null,
        summary: String(req.body?.summary || ""),
      });
      if (!stepOutcome.ok && !stepOutcome.already_halted) {
        pushWatchdogAlert({
          alert_id: `wd_${Date.now()}`,
          state: stepOutcome.status,
          reason_code: runawayWatchdog.tripReason || "spin_detected",
          message: stepOutcome.error || "Watchdog halted non-progressing loop",
          correlation_id: runawayWatchdog.sessionId,
          timestamp: new Date().toISOString(),
        });
        unifiedAuditLedger.append({
          surface: "watchdog",
          eventType: "WATCHDOG_HALT_OR_ESCALATION",
          correlationId: runawayWatchdog.sessionId,
          status: stepOutcome.status,
          summary: stepOutcome.error || "Watchdog halted execution",
          receiptSha256: stepOutcome.receipt?.evidence_sha256 || null,
        });
      }
      const responseBody = { ok: true, watchdog: stepOutcome };
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
        releaseIdempotency = null;
      }
      return res.json(responseBody);
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  app.post(
    "/api/a2a/mailbox/dequeue",
    operatorControlAuthGuard,
    fieldGuard("/api/a2a/mailbox/dequeue", {
      allowedFields: ["recipientId", "limit", "leaseTimeoutMs"],
    }),
    (req, res) => {
    try {
      const messages = a2aMailboxQueue.dequeue({
        recipientId: req.body?.recipientId,
        limit: req.body?.limit,
        leaseTimeoutMs: req.body?.leaseTimeoutMs,
      });
      // Consumer projection: treat dequeued payloads as untrusted data and provide a sanitized copy
      const projectedMessages = messages.map(msg => {
        const hasPayload = msg.message && Object.prototype.hasOwnProperty.call(msg.message, "payload");
        return {
          ...msg,
          sanitized_payload: hasPayload ? sanitizePromptInjection(msg.message.payload) : undefined,
        };
      });
      if (projectedMessages.length > 0) {
        unifiedAuditLedger.append({
          surface: "a2a_mailbox",
          eventType: "A2A_MAILBOX_DEQUEUED",
          status: "leased",
          summary: `Leased ${projectedMessages.length} A2A message(s) for recipient '${req.body?.recipientId || "*"}'`,
        });
      }
      res.json({ ok: true, messages: projectedMessages });
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });

  app.post(
    "/api/a2a/mailbox/ack",
    operatorControlAuthGuard,
    fieldGuard("/api/a2a/mailbox/ack", {
      allowedFields: ["messageId", "leaseToken", "outcome", "idempotency_key"],
    }),
    (req, res) => {
    let releaseIdempotency = null;
    try {
      const idem = prepareIdempotencyContext(req, {
        route: "/api/a2a/mailbox/ack",
        fingerprintPayload: () => ({
          messageId: req.body?.messageId ?? null,
          leaseToken: req.body?.leaseToken ?? null,
          outcome: req.body?.outcome ?? null,
        }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }
      const receipt = a2aMailboxQueue.acknowledge({
        messageId: req.body?.messageId,
        leaseToken: req.body?.leaseToken,
        outcome: req.body?.outcome,
      });
      if (receipt.ok === false) {
        return res.status(400).json({ ok: false, error: receipt.error });
      }
      unifiedAuditLedger.append({
        surface: "a2a_mailbox",
        eventType: "A2A_MAILBOX_ACKNOWLEDGED",
        correlationId: String(req.body?.messageId || ""),
        status: "acknowledged",
        summary: `Acknowledged A2A lease for message '${req.body?.messageId}'`,
      });
      const responseBody = { ok: true, receipt };
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: responseBody });
        releaseIdempotency = null;
      }
      res.json(responseBody);
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  // Single dispatch path (Telegram/model wiring can call this later).
  app.post(
    "/dispatch/incoming",
    operatorDashboardChatAuthGuard,
    requestBoundaryAuditGuard,
    fieldGuard("/dispatch/incoming", {
      allowedFields: [
        "channel",
        "from",
        "text",
        "meta",
        "selection",
        "model_selection",
        "provenance_requested",
        "provenance_enabled",
        "request_mode",
        "citations",
        "runtime_context",
      ],
      forbiddenNested: {
        runtime_context: [
          ...PRIVILEGED_ESCALATION_KEYS,
          "trusted_local",
          "continuity_mode",
          "data_boundary",
          "skills",
          "boundary_crossing",
        ],
        meta: [...PRIVILEGED_ESCALATION_KEYS],
      },
    }),
    async (req, res, next) => {
    try {
      const rawIdempotencyKey = req.header("idempotency-key");
      let idempotencyKey = undefined;
      if (rawIdempotencyKey !== undefined) {
        const trimmed = rawIdempotencyKey.trim();
        if (!trimmed || trimmed.length > 128 || !/^[!-~]{1,128}$/.test(trimmed)) {
          return res.status(400).json({ ok: false, error: "Invalid Idempotency-Key header format" });
        }
        const channel = normalizeIdentifier(req.body?.channel ?? "local", "local");
        const from = req.body?.from != null ? normalizeIdentifier(req.body.from, "anon") : "anon";
        idempotencyKey = `route:/dispatch/incoming|channel:${channel}|from:${from}|key:${trimmed}`;
      }

      const message = buildIncomingMessage(req.body, req, { channel: "local" });

      const out = await handleIncomingMessage({
        message,
        enqueue: ({ tool, payload, effect, notify, trustZone }) =>
          enqueueTool({ tool, payload, effect, notify, idempotencyKey, trustZone }),
      });

      const capabilities = getTrustZoneCapabilities(message);
      const routerReceipt = buildRouterReceipt(req, capabilities, out?.execution_metadata);

      res.json({ ok: true, ...out, router_receipt: routerReceipt });
    } catch (e) {
      next(e);
    }
  });

  // Job status endpoint
  app.get("/jobs/:id", async (req, res, next) => {
    try {
      if (!redisReady) return res.status(503).json({ ok: false, error: "Redis not ready" });
      const job = await getJob(redis, queueKeys, req.params.id);
      if (!job) return res.status(404).json({ ok: false, error: "Not found" });
      res.json({ ok: true, job: shapeJobForResponse(job) });
    } catch (e) {
      next(e);
    }
  });

  // Notification reads are non-destructive; clients acknowledge exact receipts after delivery.
  app.get("/notify/:channel", async (req, res, next) => {
    try {
      if (!redisReady) return res.status(503).json({ ok: false, error: "Redis not ready" });
      const channel = normalizeIdentifier(req.params.channel || "local", "local");
      const limit = Math.max(1, Math.min(200, Number(req.query.limit || 50)));
      const key = queueKeys.notify(channel);
      const items = await redis.lRange(key, 0, limit - 1);

      const notifications = items.map((s) => {
        const ackReceipt = crypto.createHash("sha1").update(s).digest("hex");
        try {
          return { ...JSON.parse(s), ack_receipt: ackReceipt };
        } catch {
          return { kind: "raw", raw: s, ack_receipt: ackReceipt };
        }
      });

      res.json({ ok: true, channel, notifications });
    } catch (e) {
      next(e);
    }
  });

  app.post(
    "/notify/:channel/ack",
    fieldGuard("/notify/:channel/ack", { allowedFields: ["receipts", "idempotency_key"] }),
    async (req, res, next) => {
    try {
      if (!redisReady) return res.status(503).json({ ok: false, error: "Redis not ready" });
      const channel = normalizeIdentifier(req.params.channel || "local", "local");
      const receipts = Array.isArray(req.body?.receipts) ? req.body.receipts : [];
      const key = queueKeys.notify(channel);
      const acknowledged = await acknowledgeNotifications(redis, key, receipts);
      res.json({ ok: true, channel, acknowledged });
    } catch (e) {
      if (e?.code === "NOTIFY_ACK_CONFLICT") {
        return res.status(409).json({ ok: false, error: String(e.message) });
      }
      next(e);
    }
  });

  function buildRouterReceipt(req, capabilities, executionMetadata = null, taskClass = "route_classify", activatedModes = ["route_classify"]) {
    let chosenModel = executionMetadata?.chosen_model || (executionMetadata ? getChosenModelString("chat") : "none:no_model_execution");
    const isNoneModel = !chosenModel || chosenModel === "none" || chosenModel.startsWith("none");
    const noExecutionReason = isNoneModel
      ? String(chosenModel).replace(/^none:?/, "").trim() || "no_model_execution"
      : "";

    let costBand = executionMetadata?.estimated_cost_band || (isNoneModel ? "free" : "unknown");
    let dataBoundary = executionMetadata?.data_boundary || (isNoneModel ? "none" : capabilities.data_boundary || "none");
    let modelOriginRisk = executionMetadata?.model_origin_risk || "unknown";
    let fallback = executionMetadata?.fallback || {
      configured: false,
      used: false,
      path: "none",
      blocked_reason: noExecutionReason
    };
    const routingPolicy = summarizeRoutingPolicyMetadata(executionMetadata?.routing_policy);

    const receipt = {
      schema_version: "dizzy.router_receipt.v1",
      task_id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      task_class: taskClass,
      activated_modes: activatedModes,
      chosen_model: chosenModel,
      data_boundary: dataBoundary,
      model_origin_risk: modelOriginRisk,
      estimated_cost_band: costBand,
      latency_ms: Number.isFinite(Number(executionMetadata?.latency_ms)) ? Math.max(0, Math.round(Number(executionMetadata.latency_ms))) : 0,
      prompt_prefix_hash: typeof executionMetadata?.prompt_prefix_hash === "string" ? executionMetadata.prompt_prefix_hash : "none",
      provider_health: typeof executionMetadata?.provider_health === "string" ? executionMetadata.provider_health : (isNoneModel ? "unconfigured" : "healthy"),
      reason: executionMetadata?.reason || (isNoneModel ? `no_model_execution:${noExecutionReason}` : "default_triage_routing_to_chat"),
      fallback,
      selection: routingPolicy?.selection || executionMetadata?.selection || null,
      routing_policy: routingPolicy,
      trust_zone: capabilities.trust_zone || "paid_public",
      durable_memory_allowed: capabilities.durable_memory_allowed ?? false,
      voice_consent: false,
      persisted: false
    };

    let persisted = false;
    if (capabilities.retention_scope !== "ephemeral") {
      try {
        const persistedReceipt = { ...receipt, persisted: true };
        if (capabilities.retention_scope === "conversation_only") {
          const key = buildExecuteConversationKey(req.body);
          const convoPath = conversationPathForKey(key);
          fs.mkdirSync(path.dirname(convoPath), { recursive: true });
          fs.appendFileSync(convoPath, `${JSON.stringify({ t: new Date().toISOString(), role: "system", event: "router_receipt", payload: persistedReceipt })}\n`, "utf8");
          persisted = true;
        } else {
          const receiptsPath = path.resolve(process.cwd(), process.env.DIZZY_ROUTER_RECEIPT_PATH || "runtime/router_receipts.jsonl");
          fs.mkdirSync(path.dirname(receiptsPath), { recursive: true });
          fs.appendFileSync(receiptsPath, `${JSON.stringify(persistedReceipt)}\n`, "utf8");
          persisted = true;
        }
      } catch (e) {
        console.error(`[router_receipt] Failed to persist router receipt: ${e.message}`);
      }
    }
    receipt.persisted = persisted;
    return receipt;
  }

  async function runAgentExecute(req, body = req.body ?? {}, { signal, route = "/agent/execute" } = {}) {
    const canonicalRoute = String(route || "/agent/execute");
    const fieldCheck = validateMutatePayload(body, {
      route: canonicalRoute,
      allowedFields: [
        "brief",
        "continuity_mode",
        "client_id",
        "service_id",
        "conversation_key",
        "idempotency_key",
      ],
    });
    if (!fieldCheck.ok) {
      auditMutateReject({
        route: canonicalRoute,
        code: fieldCheck.code,
        rejected_fields: fieldCheck.rejected_fields,
        payload_sha256: sha256Hex(
          fieldCheck.code === "PAYLOAD_MAX_DEPTH_EXCEEDED" && req?.rawBody
            ? String(req.rawBody)
            : canonicalStableJson(body ?? null, 12)
        ),
      });
      return {
        status: fieldCheck.status || 400,
        body: {
          ok: false,
          code: fieldCheck.code,
          error: fieldCheck.error,
          rejected_fields: fieldCheck.rejected_fields,
        },
      };
    }

    const { brief } = body ?? {};
    let client_id = body?.client_id;
    let service_id = body?.service_id;

    if (enforceIdentityHeaders) {
      const clientIp = normalizeIp(req.socket?.remoteAddress || req.ip);
      const headersTrusted = trustedProxies.includes(clientIp);
      if (headersTrusted) {
        client_id = req.header("x-dizzy-client-id");
        service_id = req.header("x-dizzy-service-id");
      } else {
        client_id = undefined;
        service_id = undefined;
      }
    }

    const continuityMode = String(body?.continuity_mode ?? "ephemeral").trim().toLowerCase();
    const continuityAllowed = continuityMode === "client";
    if (continuityAllowed && (!String(client_id ?? "").trim() || !String(service_id ?? "").trim())) {
      return { status: 400, body: { ok: false, error: "continuity_mode=client requires client_id and service_id" } };
    }
    const conversationKey = buildExecuteConversationKey({ ...body, client_id, service_id });
    const runtimeContext = {
      trust_zone: "paid_public",
      continuity_mode: continuityAllowed ? "client" : "ephemeral",
      conversation_key: conversationKey,
    };

    const clientIdScope = client_id ? client_id : "anon";
    const serviceIdScope = service_id ? service_id : "none";
    const idem = prepareIdempotencyContext(req, {
      route: canonicalRoute,
      scope: {
        has_client_id: client_id !== undefined && client_id !== null && String(client_id) !== "",
        client_id: client_id ?? null,
        has_service_id: service_id !== undefined && service_id !== null && String(service_id) !== "",
        service_id: service_id ?? null,
      },
      fingerprintPayload: () => ({
        brief: String(brief ?? ""),
        continuity_mode: continuityAllowed ? "client" : "ephemeral",
        client_id: client_id ?? null,
        service_id: service_id ?? null,
        conversation_key: body?.conversation_key ?? null,
      }),
    });
    if (!idem.ok) {
      return { status: idem.status || 400, body: { ok: false, code: idem.code, error: idem.error } };
    }

    let idempotencyKey = undefined;
    let releaseIdempotency = null;
    if (idem.present) {
      idempotencyKey = `route:${canonicalRoute}|client:${clientIdScope}|service:${serviceIdScope}|key:${idem.key}`;
      const decision = routeIdempotencyStore.begin(idem);
      if (decision.action === "replay") {
        return {
          status: decision.status,
          headers: { "Idempotency-Replayed": "true" },
          body: { ...decision.body, idempotent_replay: true },
        };
      }
      if (decision.action === "conflict") {
        return {
          status: decision.status,
          ...(decision.retryAfterSec ? { headers: { "Retry-After": String(decision.retryAfterSec) } } : {}),
          body: { ok: false, code: decision.code, error: decision.error },
        };
      }
      releaseIdempotency = decision.release;
    }

    try {
      scheduleClientContinuityPrune();
      const message = buildIncomingMessage(
        { text: brief, meta: { service_id, client_id } },
        req,
        {
          channel: "execute",
          from: client_id ? `client:${normalizeIdentifier(client_id, "anon")}` : null,
          runtime_context: runtimeContext,
        },
      );
      const capabilities = getTrustZoneCapabilities(message, "paid_public");
      const beforeConversationRows = capabilities.retention_scope !== "ephemeral"
        ? countJsonlRows(conversationPathForKey(conversationKey))
        : 0;
      const out = await handleIncomingMessage({
        message,
        enqueue: ({ tool, payload, effect, notify, trustZone }) =>
          enqueueTool({ tool, payload, effect, notify, idempotencyKey, trustZone }),
        signal,
      });
      const capabilityReceipt = out?.capability_receipt || buildCapabilityReceipt(message);
      const routerReceipt = buildRouterReceipt(req, capabilities, out?.execution_metadata);

      if (!signal?.aborted && capabilities.retention_scope !== "ephemeral") {
        persistMissingExecuteTranscript({ conversationKey, beforeRows: beforeConversationRows, brief, out });
        durableAppendJsonl(executionHistoryPath(), {
          t: new Date().toISOString(),
          route: "/agent/execute",
          surface_route: canonicalRoute,
          trust_zone: "paid_public",
          service_id: service_id == null ? null : normalizeIdentifier(service_id, "service"),
          client_id: client_id == null ? null : normalizeIdentifier(client_id, "client"),
          continuity_mode: capabilities.continuity_mode === "client" ? "client" : "ephemeral",
          retention_scope: capabilities.retention_scope,
          repo_retrieval_allowed: capabilities.repo_retrieval_allowed,
          durable_memory_allowed: capabilities.durable_memory_allowed,
          capability_receipt: capabilityReceipt,
          router_receipt: routerReceipt,
          conversation_key: conversationKey,
          result_kind: out?.kind || "",
        });
      }

      const responseBody = {
        ok: true,
        service_id: service_id ?? null,
        continuity_mode: capabilities.continuity_mode === "client" ? "client" : "ephemeral",
        retention_scope: capabilities.retention_scope,
        expiry_policy: capabilities.expiry_policy,
        repo_retrieval_allowed: capabilities.repo_retrieval_allowed,
        durable_memory_allowed: capabilities.durable_memory_allowed,
        capability_receipt: capabilityReceipt,
        router_receipt: routerReceipt,
        conversation_key: conversationKey,
        ...out,
      };
      if (releaseIdempotency) {
        releaseIdempotency({
          shouldCache: !signal?.aborted && responseBody.ok !== false,
          status: 200,
          body: responseBody,
        });
        releaseIdempotency = null;
      }
      return {
        status: 200,
        body: responseBody,
      };
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  }

  // POST /agent/execute delegates to dispatch for now.
  app.post("/agent/execute", operatorControlAuthGuard, requestBoundaryAuditGuard, async (req, res, next) => {
    try {
      const result = await runAgentExecute(req, req.body ?? {}, { route: "/agent/execute" });
      if (result.headers && typeof result.headers === "object") {
        for (const [k, v] of Object.entries(result.headers)) {
          res.setHeader(k, v);
        }
      }
      return res.status(result.status).json(result.body);
    } catch (e) {
      return next(e);
    }
  });

  app.post(
    "/agent/execute/stream",
    operatorControlAuthGuard,
    requestBoundaryAuditGuard,
    fieldGuard("/agent/execute/stream", {
      allowedFields: [
        "brief",
        "continuity_mode",
        "client_id",
        "service_id",
        "conversation_key",
        "idempotency_key",
      ],
    }),
    async (req, res, next) => {
    const rawStreamIdempotencyKey = String(req.header("idempotency-key") ?? "").trim();
    const streamId = rawStreamIdempotencyKey && /^[!-~]{1,128}$/.test(rawStreamIdempotencyKey)
      ? `agent_execute_${crypto.createHash("sha256").update(`route:/agent/execute/stream|key:${rawStreamIdempotencyKey}`, "utf8").digest("hex").toUpperCase().slice(0, 32)}`
      : `agent_execute_${crypto.randomUUID()}`;
    const startedAtMs = Date.now();
    const controller = new AbortController();
    const latencyTracker = new StreamingLatencyTracker({
      streamId,
      stallThresholdMs: streamStallThresholdMs,
      stallAbortMs: streamStallAbortMs,
    });
    let eventSeq = 0;
    let framesAttempted = 0;
    let framesWritten = 0;
    let bytesWritten = 0;
    let backpressureCount = 0;
    let disconnectPersisted = false;

    const transitionStreamAbort = (reason, nowMs = Date.now()) => {
      if (!latencyTracker.stateMachine.isTerminal()) {
        latencyTracker.abort(reason, nowMs);
      }
    };

    const transitionStreamComplete = (nowMs = Date.now(), reason = "result_emitted") => {
      if (!latencyTracker.stateMachine.isTerminal()) {
        latencyTracker.complete(nowMs, reason);
      }
    };

    const persistStreamReceipt = (receipt) => {
      if (!streamReceiptPath) return false;
      const receiptPath = path.isAbsolute(streamReceiptPath)
        ? streamReceiptPath
        : path.resolve(process.cwd(), streamReceiptPath);
      try {
        durableAppendJsonl(receiptPath, receipt);
        return true;
      } catch (e) {
        const errMsg = redactTextPayload(String(e?.message ?? e)).slice(0, 240);
        console.warn(`[stream_receipt] persist_failed=${errMsg}`);
        return false;
      }
    };

    const makeReceipt = ({
      eventId,
      eventType,
      status,
      reason,
      errorCode,
      completedAtMs,
    } = {}) => {
      const metrics = latencyTracker.getMetrics();
      return buildStreamReceipt({
        streamId,
        eventId,
        eventType,
        route: "/agent/execute/stream",
        method: req.method,
        status,
        reason,
        requestBody: req.body,
        headers: {
          "idempotency-key": req.header("idempotency-key"),
          "last-event-id": req.header("last-event-id"),
        },
        retryMs: streamRetryMs,
        framesAttempted,
        framesWritten,
        bytesWritten,
        backpressureCount,
        maxItlMs: metrics.max_itl_ms,
        avgItlMs: metrics.avg_itl_ms,
        stallCount: metrics.stall_count,
        startedAtMs,
        completedAtMs,
        errorCode,
      });
    };

    const reserveEventId = () => {
      eventSeq += 1;
      return nextStreamEventId(streamId, eventSeq);
    };

    const writeEvent = async (event, data, { eventId, retry, maxFrameBytes } = {}) => {
      if (controller.signal.aborted || res.writableEnded || latencyTracker.stateMachine.isTerminal()) {
        return { ok: false, status: "aborted", bytes: 0 };
      }
      const id = eventId || reserveEventId();
      const frame = buildSseFrame({ id, event, data, retry });
      framesAttempted += 1;
      const nowMs = Date.now();
      const latencyStatus = latencyTracker.recordFrame(nowMs);
      if (!latencyStatus.ok) {
        transitionStreamAbort(latencyStatus.reason || "stream_stall_timeout", nowMs);
        const failureEventId = reserveEventId();
        persistStreamReceipt(makeReceipt({
          eventId: failureEventId,
          eventType: "stream_partial_failure",
          status: "failed",
          reason: latencyStatus.reason,
          errorCode: latencyStatus.errorCode,
          completedAtMs: nowMs,
        }));
        if (!res.writableEnded) res.end();
        return { ok: false, status: "stream_stall_timeout", bytes: 0 };
      }
      const result = await writeSseFrame(res, frame, {
        signal: controller.signal,
        maxFrameBytes: maxFrameBytes ?? streamMaxFrameBytes,
        drainTimeoutMs: streamDrainTimeoutMs,
        onBackpressure: () => {
          backpressureCount += 1;
          persistStreamReceipt(makeReceipt({
            eventId: id,
            eventType: "backpressure",
            status: "backpressure",
            reason: "response_buffer_full",
          }));
        },
      });
      if (result.ok) {
        framesWritten += 1;
        bytesWritten += result.bytes;
      }
      return result;
    };

    const writeReceiptEvent = async ({ eventType, status, reason, errorCode, completedAtMs } = {}) => {
      const eventId = reserveEventId();
      const receipt = makeReceipt({ eventId, eventType, status, reason, errorCode, completedAtMs });
      persistStreamReceipt(receipt);
      const result = await writeEvent("stream_receipt", { receipt }, {
        eventId,
        retry: eventSeq === 1 ? streamRetryMs : undefined,
      });
      return { receipt, result };
    };

    const persistDisconnectReceipt = (reason) => {
      if (disconnectPersisted || latencyTracker.stateMachine.isTerminal()) return;
      disconnectPersisted = true;
      const nowMs = Date.now();
      transitionStreamAbort(reason, nowMs);
      const eventId = reserveEventId();
      persistStreamReceipt(makeReceipt({
        eventId,
        eventType: "client_disconnect",
        status: "client_aborted",
        reason,
        completedAtMs: nowMs,
      }));
    };

    const abortStream = (reason) => {
      if (latencyTracker.stateMachine.isTerminal() || res.writableEnded) return;
      persistDisconnectReceipt(reason);
      controller.abort(reason);
    };

    try {
      configureSseResponse(res);
      req.on("aborted", () => abortStream("request_aborted"));
      res.on("close", () => {
        if (!res.writableEnded) abortStream("response_closed_before_stream_complete");
      });

      const started = await writeReceiptEvent({
        eventType: "stream_start",
        status: "started",
        reason: "request_accepted",
      });
      if (!started.result.ok) {
        transitionStreamAbort(started.result.status === "frame_too_large" ? "frame_too_large" : "stream_start_aborted");
        if (!res.writableEnded) res.end();
        return;
      }

      const result = await runAgentExecute(req, req.body ?? {}, {
        signal: controller.signal,
        route: "/agent/execute/stream",
      });
      if (controller.signal.aborted || res.writableEnded) {
        transitionStreamAbort("request_aborted");
        return;
      }

      const resultEvent = result.status >= 400 ? "agent_error" : "agent_result";
      const resultWrite = await writeEvent(resultEvent, {
        status: result.status,
        body: result.body,
      }, { maxFrameBytes: streamMaxResultFrameBytes });
      if (!resultWrite.ok) {
        if (resultWrite.status === "stream_stall_timeout" || disconnectPersisted || latencyTracker.stateMachine.isTerminal()) {
          if (!res.writableEnded) res.end();
          return;
        }
        const failureMap = {
          frame_too_large: ["failed", "result_frame_too_large", "FRAME_TOO_LARGE"],
          drain_timeout: ["failed", "stream_drain_timeout", "STREAM_DRAIN_TIMEOUT"],
          write_failed: ["failed", "stream_write_failed", "STREAM_WRITE_FAILED"],
          closed: ["client_aborted", "stream_write_closed", "STREAM_WRITE_CLOSED"],
          aborted: ["client_aborted", "frame_write_aborted", "STREAM_WRITE_ABORTED"],
        };
        const [failureStatus, reason, errorCode] = failureMap[resultWrite.status] || ["failed", "stream_execution_failed", "STREAM_EXECUTION_FAILED"];
        const failureNowMs = Date.now();
        transitionStreamAbort(reason, failureNowMs);
        const failureEventId = reserveEventId();
        persistStreamReceipt(makeReceipt({
          eventId: failureEventId,
          eventType: "stream_partial_failure",
          status: failureStatus,
          reason,
          errorCode,
          completedAtMs: failureNowMs,
        }));
        if (!res.writableEnded) res.end();
        return;
      }

      const completedAtMs = Date.now();
      const completeStatus = result.status >= 400 ? "failed" : "completed";
      const completeReason = result.status >= 400 ? "agent_execute_rejected" : "result_emitted";
      const completeEventId = reserveEventId();
      const completeReceipt = makeReceipt({
        eventId: completeEventId,
        eventType: "stream_complete",
        status: completeStatus,
        reason: completeReason,
        completedAtMs,
      });
      const completeWrite = await writeEvent("stream_receipt", { receipt: completeReceipt }, {
        eventId: completeEventId,
      });
      if (completeWrite.ok) {
        transitionStreamComplete(completedAtMs, completeReason);
        persistStreamReceipt(completeReceipt);
      } else if (!disconnectPersisted && !latencyTracker.stateMachine.isTerminal()) {
        transitionStreamAbort(completeWrite.status || "stream_complete_write_failed", Date.now());
        persistStreamReceipt(makeReceipt({
          eventId: reserveEventId(),
          eventType: "stream_partial_failure",
          status: "failed",
          reason: completeWrite.status || "stream_complete_write_failed",
          errorCode: "STREAM_COMPLETE_WRITE_FAILED",
          completedAtMs: Date.now(),
        }));
      }
      if (!res.writableEnded) res.end();
    } catch (e) {
      const errorCode = String(e?.code || e?.name || "STREAM_EXECUTION_FAILED").slice(0, 80);
      try {
        if (!res.headersSent) {
          transitionStreamAbort("stream_error_before_headers");
          return next(e);
        }
        if (!controller.signal.aborted && !res.writableEnded) {
          await writeReceiptEvent({
            eventType: "stream_error",
            status: "failed",
            reason: "stream_execution_failed",
            errorCode,
            completedAtMs: Date.now(),
          });
          res.end();
        }
      } catch {
        // Best-effort SSE failure reporting only; the stable JSON route remains authoritative.
      } finally {
        transitionStreamAbort("stream_execution_failed");
      }
    }
  });

  app.delete(
    "/agent/continuity",
    operatorControlAuthGuard,
    fieldGuard("/agent/continuity", {
      allowedFields: ["client_id", "service_id", "conversation_key", "idempotency_key"],
    }),
    async (req, res, next) => {
    let releaseIdempotency = null;
    try {
      const idem = prepareIdempotencyContext(req, {
        route: "/agent/continuity",
        fingerprintPayload: () => ({
          client_id: req.body?.client_id ?? null,
          service_id: req.body?.service_id ?? null,
          conversation_key: req.body?.conversation_key ?? null,
        }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }
      const result = await deleteClientContinuity({
        client_id: req.body?.client_id,
        service_id: req.body?.service_id,
        conversation_key: req.body?.conversation_key,
        reason: "operator_delete",
      });
      if (!result.ok) return res.status(400).json(result);
      unifiedAuditLedger.append({
        surface: "continuity",
        eventType: "AGENT_CONTINUITY_DELETED",
        correlationId: `cont_del_${result.conversation_key || "unknown"}`,
        workflowState: result.workflow_state || "deleted_by_operator",
        status: result.deleted ? "deleted" : "noop",
        summary: `Deleted client continuity '${result.conversation_key}' via /agent/continuity`,
        receiptSha256: result.transition_receipt?.receipt_sha256 || null,
      });
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: result });
        releaseIdempotency = null;
      }
      return res.json(result);
    } catch (e) {
      return next(e);
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  app.get("/agent/continuity/export", operatorControlAuthGuard, async (req, res, next) => {
    try {
      const result = exportClientContinuity({
        client_id: req.query?.client_id,
        service_id: req.query?.service_id,
        conversation_key: req.query?.conversation_key,
      });
      if (!result.ok) return res.status(400).json(result);
      res.setHeader("Cache-Control", "no-store");
      return res.json(result);
    } catch (e) {
      return next(e);
    }
  });

  app.post(
    "/agent/continuity/prune",
    operatorControlAuthGuard,
    fieldGuard("/agent/continuity/prune", { allowedFields: ["idempotency_key"] }),
    async (req, res, next) => {
    let releaseIdempotency = null;
    try {
      const idem = prepareIdempotencyContext(req, {
        route: "/agent/continuity/prune",
        fingerprintPayload: () => ({ action: "prune" }),
      });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present) {
        const decision = routeIdempotencyStore.begin(idem);
        if (decision.action === "replay") {
          res.setHeader("Idempotency-Replayed", "true");
          return res.status(decision.status).json({ ...decision.body, idempotent_replay: true });
        }
        if (decision.action === "conflict") {
          if (decision.retryAfterSec) res.setHeader("Retry-After", String(decision.retryAfterSec));
          return res.status(decision.status).json({ ok: false, code: decision.code, error: decision.error });
        }
        releaseIdempotency = decision.release;
      }
      const result = await pruneClientContinuity();
      unifiedAuditLedger.append({
        surface: "continuity",
        eventType: "AGENT_CONTINUITY_PRUNED",
        workflowState: result?.deleted > 0 ? "pruned_expired" : "reused_scoped_context",
        status: "pruned",
        summary: `Pruned ${result?.deleted ?? 0} expired client continuity record(s)`,
      });
      if (releaseIdempotency) {
        releaseIdempotency({ shouldCache: true, status: 200, body: result });
        releaseIdempotency = null;
      }
      return res.json(result);
    } catch (e) {
      return next(e);
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  });

  app.use((req, res) => {
    return sendRouteNotFound(req, res);
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) {
      return next(err);
    }
    const errMsg = String(err?.message ?? err).slice(0, 500);
    const redacted = redactTextPayload(errMsg);
    console.error(`[Server Error] ${redacted}`);
    const kind = routeNotFoundKind(req.path);
    const accept = String(req.headers?.accept || "");
    if (!["api", "agent", "dispatch", "asset"].includes(kind) && accept.includes("text/html")) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(500).type("text/html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dizzy Service Unavailable</title></head>
<body style="background:#06080d;color:#f8fafc;font-family:system-ui,sans-serif;padding:2rem;"><main><h1>Local runtime error</h1><p>Dizzy encountered a local operational error and halted this request safely.</p><p>No raw stack details are exposed on this surface. Return to <a href="/dashboard" style="color:#45f3ff;">/dashboard</a> or inspect local logs.</p></main></body></html>`);
    }
    return res.status(500).json({ ok: false, error: "Internal server error" });
  });

  let runtimeClosed = false;
  async function closeRuntime() {
    if (runtimeClosed) return;
    runtimeClosed = true;
    for (const close of cleanupHooks.slice().reverse()) {
      try {
        await close();
      } catch {
        // Shutdown remains best effort for optional sidecars.
      }
    }
  }

  return { app, port, bindHost, redisReady, queuePrefix, redisUrl, authConfigured: Boolean(authToken), rateLimit, ingressGateway, close: closeRuntime };
}

export async function startServer(opts = {}) {
  const rt = await createRuntime(opts);
  const bindHost = String(opts.bindHost ?? process.env.DIZZY_BIND_HOST ?? "127.0.0.1");
  const server = rt.app.listen(rt.port, bindHost);
  server.once("close", () => {
    void rt.close?.();
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : rt.port;

  return {
    ...rt,
    server,
    boundPort,
    stop: async () => {
      await new Promise((resolve) => server.close(() => resolve()));
      await rt.close?.();
    },
  };
}

export function installGracefulShutdown(started, {
  processRef = process,
  timeoutMs = 10_000,
  onExit = (code) => processRef.exit(code),
  logger = console,
} = {}) {
  let shuttingDown = false;
  let exitPromise = null;

  const handleSignal = (signal) => {
    if (shuttingDown) return exitPromise;
    shuttingDown = true;
    logger?.log?.(`[shutdown] Received ${signal}; draining HTTP server and closing runtime...`);
    const forceTimer = setTimeout(() => {
      logger?.error?.(`[shutdown] Timed out after ${timeoutMs}ms; forcing exit.`);
      onExit(1);
    }, Math.max(500, Number(timeoutMs) || 10_000));
    forceTimer.unref?.();

    exitPromise = Promise.resolve()
      .then(() => started?.stop?.())
      .then(() => {
        clearTimeout(forceTimer);
        onExit(0);
      })
      .catch((err) => {
        clearTimeout(forceTimer);
        logger?.error?.(`[shutdown] Graceful stop failed: ${String(err?.message || err)}`);
        onExit(1);
      });
    return exitPromise;
  };

  const onSigterm = () => handleSignal("SIGTERM");
  const onSigint = () => handleSignal("SIGINT");
  processRef.on("SIGTERM", onSigterm);
  processRef.on("SIGINT", onSigint);

  return {
    trigger: handleSignal,
    detach: () => {
      processRef.off?.("SIGTERM", onSigterm);
      processRef.off?.("SIGINT", onSigint);
    },
  };
}

if (isMainModule()) {
  const started = await startServer({});
  installGracefulShutdown(started);
  console.log(`Dizzy agent server listening on ${process.env.DIZZY_BIND_HOST ?? "127.0.0.1"}:${started.boundPort}`);
  console.log(`[health] http://127.0.0.1:${started.boundPort}/health`);
}
