import crypto from "crypto";
import fs from "fs";
import { fileURLToPath } from "url";

import {
  buildContinuityAudit,
  buildContinuityReport,
  deleteClientContinuity,
  exportClientContinuity,
  revokeClientContinuityExport,
  verifyClientContinuityExport,
} from "./client_continuity.mjs";
import { summarizeCognitiveMemoryLifecycle } from "./cognitive_memory_engine.mjs";
import { getIndex, getMarkdownSourceSignature, getRelevantMarkdownSnippets } from "./md_retriever.mjs";
import { getPromptSources } from "./prompt_bundle.mjs";
import { getConsensusState, signOffOperator, vetoOperator } from "./consensus.mjs";
import { getHardwareState } from "./hardware_monitor.mjs";
import { getModelRoute } from "./model_router.mjs";
import { runInSandbox } from "./sandbox_executor.mjs";
import { ActivePolicyEngine } from "./active_policy_engine.mjs";
import { prepareIdempotencyContext, validateMutatePayload } from "./mutate_guard.mjs";
import { buildCacheReceipt, hashStructuralPayload, openStructuralQueryCache } from "./structural_query_cache.mjs";

const policyEngine = new ActivePolicyEngine();

const DEFAULT_DASHBOARD_ASSET = fileURLToPath(new URL("../dashboard/index.html", import.meta.url));
const DEFAULT_DASHBOARD_SCRIPT_ASSET = fileURLToPath(new URL("../dashboard/dashboard.js", import.meta.url));
const DEFAULT_DASHBOARD_LOGIN_SCRIPT_ASSET = fileURLToPath(new URL("../dashboard/dashboard-login.js", import.meta.url));
const DASHBOARD_SESSION_COOKIE = "dizzy_dashboard_session";
const DASHBOARD_QUERY_ROUTE = "/api/dashboard-query";
const DASHBOARD_QUERY_PROJECTION = "dashboard-snippets-v1";
const DASHBOARD_TRUST_ZONES = new Set(["private_self", "trusted_collaborator", "outside_contact", "paid_public"]);

function env(name, fallback = "") {
  const v = process.env[name];
  return (v === undefined || v === null || String(v).trim() === "") ? fallback : String(v);
}

function normalizeDashboardTrustZone(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/-/g, "_");
  return DASHBOARD_TRUST_ZONES.has(raw) ? raw : "private_self";
}

function requestDashboardTrustZone(req) {
  return normalizeDashboardTrustZone(req.headers?.["x-dizzy-zone"] || req.query?.trust_zone || "private_self");
}

function dashboardRetentionScope(trustZone) {
  return trustZone === "private_self" || trustZone === "trusted_collaborator"
    ? "local_conversation"
    : "ephemeral";
}

function opaquePathId(prefix, value) {
  const digest = crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, 12);
  return `${prefix}-${digest}`;
}

function hasMasterBearer(req, authToken) {
  const auth = String(req.headers?.authorization ?? "");
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice("bearer ".length).trim() : "";
  const headerToken = bearer || String(req.headers?.["x-dizzy-token"] ?? "").trim();
  if (!headerToken || !authToken) return false;
  const a = Buffer.from(headerToken);
  const b = Buffer.from(authToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sameOriginMutation(req) {
  const method = String(req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const rawOrigin = String(req.headers?.origin || "").trim();
  if (!rawOrigin) return false;
  try {
    const origin = new URL(rawOrigin);
    const expected = `${req.protocol}://${req.get("host")}`.toLowerCase();
    return origin.origin.toLowerCase() === expected;
  } catch {
    return false;
  }
}

// Middleware 1: Token & Loopback Guard
function requireLocalLoopback({ authToken, normalizeIp, isLoopbackHost }) {
  return function (req, res, next) {
    if (!authToken) {
      return res.status(503).json({ ok: false, error: "Dashboard requires DIZZY_AUTH_TOKEN" });
    }
    const remote = normalizeIp(req.socket?.remoteAddress || req.ip);
    const proxyHeaders = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];
    const forwarded = proxyHeaders.some((name) => String(req.headers?.[name] ?? "").trim() !== "");
    if (!isLoopbackHost(remote) || forwarded) {
      return res.status(403).json({ ok: false, error: "Dashboard is restricted to local loopback connections only" });
    }
    return next();
  };
}

// Middleware 2: Trust Zone Guard
function requireDashboardTrustZone(req, res, next) {
  const trustZone = requestDashboardTrustZone(req);
  if (["paid_public", "outside_contact", "outside-contact"].includes(trustZone)) {
    return res.status(403).json({ ok: false, error: "Dashboard is unavailable in this trust zone" });
  }
  return next();
}

// Middleware 3: Mutation Guard (CSRF protection)
function requireSafeMutation({ authToken }) {
  return function(req, res, next) {
    if (!sameOriginMutation(req) && !hasMasterBearer(req, authToken)) {
      return res.status(403).json({ ok: false, error: "Dashboard mutation requires same-origin request or master bearer token" });
    }
    return next();
  }
}

// Middleware 4: Session Validation Guard
function requireSession({ authToken, hasDashboardSession }) {
  return function(req, res, next) {
    if (hasDashboardSession && typeof hasDashboardSession === "function" && !hasMasterBearer(req, authToken)) {
      const isLoginRoute = req.path === "/dashboard/login" || req.path === "/dashboard/session" || req.path === "/assets/dashboard-login.js";
      if (!isLoginRoute && !hasDashboardSession(req)) {
        if (req.method === "GET" && !req.path.startsWith("/api/")) {
          return res.redirect(303, "/dashboard/login");
        }
        return res.status(401).json({ ok: false, error: "Dashboard session expired or invalid" });
      }
    }
    return next();
  }
}

function dashboardAccessGuard(options) {
  return [
    requireLocalLoopback(options),
    requireDashboardTrustZone,
    requireSafeMutation(options),
    requireSession(options)
  ];
}

function dashboardDocuments() {
  return getIndex().docs.map((doc) => {
    const dateStr = doc.frontmatter?.last_reviewed || doc.frontmatter?.captured_at || "";
    let ageInDays = 0;
    let decay = 1.0;
    if (dateStr) {
      const timestamp = Date.parse(dateStr.trim());
      if (!Number.isNaN(timestamp)) {
        ageInDays = Math.max(0, (Date.now() - timestamp) / (1000 * 60 * 60 * 24));
        decay = Math.pow(0.5, ageInDays / 180);
      }
    }

    let confidence = 1.0;
    if (doc.frontmatter?.confidence) {
      const value = String(doc.frontmatter.confidence).trim().toLowerCase();
      if (value === "medium") confidence = 0.7;
      else if (value === "low") confidence = 0.4;
      else if (value !== "high") {
        const fraction = value.match(/^(\d+)\s*\/\s*(\d+)$/);
        if (fraction && Number(fraction[2]) > 0) {
          confidence = Math.max(0, Math.min(1, Number(fraction[1]) / Number(fraction[2])));
        } else {
          const numeric = Number(value);
          if (Number.isFinite(numeric)) confidence = Math.max(0, Math.min(1, numeric));
        }
      }
    }

    return {
      id: opaquePathId("doc", doc.relPath),
      kind: doc.kind,
      confidence,
      decay,
      ageInDays,
    };
  });
}

function dashboardPromptConfigHash(trustZone) {
  const { sources } = getPromptSources({ trustZone });
  return hashStructuralPayload({
    schema: "dizzy.dashboard_prompt_config.v1",
    trust_zone: normalizeDashboardTrustZone(trustZone),
    prompt_pack: env("DIZZY_PROMPT_PACK", ""),
    rag_enabled: env("DIZZY_RAG_ENABLED", "1"),
    rag_top_k: env("DIZZY_RAG_TOP_K", "4"),
    rag_allowed_roots: env("DIZZY_RAG_ALLOWED_ROOTS", ""),
    rag_ignore_dirs: env("DIZZY_RAG_IGNORE_DIRS", ""),
    projection: DASHBOARD_QUERY_PROJECTION,
    sources: sources.map((source) => ({
      path: source.path,
      role: source.role,
      exists: source.exists,
      bytes: source.bytes,
      sha256: source.sha256,
      truncated: source.truncated,
    })),
  });
}

function shapeDashboardSnippets(snippets) {
  return snippets.map((snippet) => ({
    id: opaquePathId("doc", snippet.path),
    kind: snippet.kind,
    confidence: snippet.confidence,
    decay: snippet.decay,
    score: snippet.score,
    reasons: snippet.reasons,
  }));
}

function disabledDashboardQueryCache(reason) {
  return {
    enabled: false,
    lookup(input = {}) {
      return {
        hit: false,
        reason,
        receipt: buildCacheReceipt({ ...input, cacheHit: false, stored: false, reason }),
      };
    },
    store(input = {}) {
      return {
        stored: false,
        reason,
        receipt: buildCacheReceipt({ ...input, cacheHit: false, stored: false, reason }),
      };
    },
    pruneExpired() {
      return 0;
    },
    pruneUnderMemoryPressure() {
      return { expired_removed: 0, lru_removed: 0, remaining: 0, skipped: true, reason };
    },
  };
}

function createDashboardQueryCache(options = {}) {
  if (options.structuralQueryCache) return options.structuralQueryCache;
  try {
    return openStructuralQueryCache(options.structuralQueryCachePath, {
      enabled: options.structuralQueryCacheEnabled,
      ttlMs: options.structuralQueryCacheTtlMs,
      busyTimeoutMs: options.structuralQueryCacheBusyTimeoutMs,
      maxPayloadBytes: options.structuralQueryCacheMaxPayloadBytes,
    });
  } catch (error) {
    return disabledDashboardQueryCache(`cache_init_failed:${String(error?.message || error).slice(0, 120)}`);
  }
}

export function registerDashboardRoutes(app, options) {
  const { authToken, normalizeIp, isLoopbackHost } = options;
  const assetPath = String(options.assetPath || DEFAULT_DASHBOARD_ASSET);
  const scriptAssetPath = String(options.scriptAssetPath || DEFAULT_DASHBOARD_SCRIPT_ASSET);
  const loginScriptAssetPath = String(options.loginScriptAssetPath || DEFAULT_DASHBOARD_LOGIN_SCRIPT_ASSET);
  const guard = dashboardAccessGuard({ authToken, normalizeIp, isLoopbackHost, hasDashboardSession: options.hasDashboardSession });
  const dashboardQueryCache = createDashboardQueryCache(options);
  const routeIdempotencyStore = options.routeIdempotencyStore || null;

  async function runIdempotentDashboardMutation(req, res, { route, fingerprintPayload }, handler) {
    let releaseIdempotency = null;
    try {
      const idem = prepareIdempotencyContext(req, { route, fingerprintPayload });
      if (!idem.ok) {
        return res.status(idem.status || 400).json({ ok: false, code: idem.code, error: idem.error });
      }
      if (idem.present && routeIdempotencyStore) {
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
      const outcome = await handler();
      const status = Number(outcome?.status) || 200;
      const body = outcome?.body ?? outcome;
      if (releaseIdempotency) {
        releaseIdempotency({
          shouldCache: status >= 200 && status < 300 && body?.ok !== false,
          status,
          body,
        });
        releaseIdempotency = null;
      }
      return res.status(status).json(body);
    } finally {
      if (releaseIdempotency) releaseIdempotency({ shouldCache: false });
    }
  }

  app.get("/dashboard/login", guard, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    res.type("text/html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Dizzy Dashboard Login</title></head>
<body><main><h1>Dizzy Dashboard</h1><p>Enter the local operator token to start a temporary dashboard session.</p>
<form id="dashboard-login-form" method="post" action="/dashboard/session" autocomplete="off"><label for="dashboard-token">Operator token</label> <input id="dashboard-token" name="token" type="password" required autocomplete="off" aria-describedby="login-error"> <button id="dashboard-login-submit" type="submit">Start session</button></form><p id="login-error" role="alert" aria-live="polite"></p>
<script src="/assets/dashboard-login.js" defer></script>
</main></body></html>`);
  });

  app.get("/assets/dashboard-login.js", guard, (req, res) => {
    try {
      const script = fs.readFileSync(loginScriptAssetPath, "utf8");
      res.setHeader("Cache-Control", "no-store");
      res.type("text/javascript").send(script);
    } catch {
      res.status(503).json({ ok: false, error: "Dashboard login script unavailable" });
    }
  });

  app.post("/dashboard/session", guard, (req, res) => {
    const session = options.createDashboardSession?.(req.body?.token);
    if (!session) return res.status(401).type("text/plain").send("Unauthorized");
    const secure = options.verifiedHttps ? "; Secure" : "";
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Set-Cookie", `${DASHBOARD_SESSION_COOKIE}=${session.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${session.maxAgeSeconds}${secure}`);
    return res.redirect(303, "/dashboard");
  });

  app.post("/dashboard/logout", guard, (req, res) => {
    options.clearDashboardSession?.();
    options.onDashboardAudit?.({
      surface: "security",
      eventType: "DASHBOARD_SESSION_LOGOUT",
      status: "ok",
      summary: "Operator ended dashboard browser session",
    }, req);
    const secure = options.verifiedHttps ? "; Secure" : "";
    res.setHeader("Set-Cookie", `${DASHBOARD_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
    return res.redirect(303, "/dashboard/login");
  });

  app.get("/dashboard", guard, (req, res) => {
    try {
      const html = fs.readFileSync(assetPath, "utf8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
      res.type("text/html").send(html);
    } catch {
      res.status(503).json({ ok: false, error: "Dashboard asset unavailable" });
    }
  });

  app.get("/assets/dashboard.js", guard, (req, res) => {
    try {
      const script = fs.readFileSync(scriptAssetPath, "utf8");
      res.setHeader("Cache-Control", "no-store");
      res.type("text/javascript").send(script);
    } catch {
      res.status(503).json({ ok: false, error: "Dashboard script unavailable" });
    }
  });

  app.get("/api/dashboard-data", guard, (req, res, next) => {
    try {
      const { sources: promptSources } = getPromptSources();
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        projection: "minimal-v1",
        prompt_sources: promptSources.map((source) => ({
          id: opaquePathId("source", source.path),
          role: source.role,
          exists: source.exists,
          bytes: source.bytes,
          truncated: source.truncated,
        })),
        docs: dashboardDocuments(),
        cognitive_memory: summarizeCognitiveMemoryLifecycle({
          wikiRootPath: options.cognitiveMemoryWikiRoot,
        }),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get(DASHBOARD_QUERY_ROUTE, guard, (req, res, next) => {
    try {
      const query = String(req.query.q ?? "").trim();
      const trustZone = requestDashboardTrustZone(req);
      const retentionScope = dashboardRetentionScope(trustZone);
      const sourceSignature = getMarkdownSourceSignature({ trustZone });
      const cacheInput = {
        route: DASHBOARD_QUERY_ROUTE,
        projection: DASHBOARD_QUERY_PROJECTION,
        query,
        trustZone,
        retentionScope,
        cachePartition: "dashboard:local_operator",
        promptConfigHash: dashboardPromptConfigHash(trustZone),
        sourceSignature,
        sourceCount: sourceSignature.source_count,
      };
      const cached = dashboardQueryCache.lookup(cacheInput);
      const payload = cached.hit
        ? cached.payload
        : {
            snippets: shapeDashboardSnippets(getRelevantMarkdownSnippets(query, { k: 10, trustZone })),
          };
      const cacheResult = cached.hit
        ? cached
        : dashboardQueryCache.store({ ...cacheInput, payload });
      res.setHeader("Cache-Control", "no-store");
      res.json({
        ok: true,
        query,
        trust_zone: trustZone,
        cache: cacheResult.receipt,
        snippets: Array.isArray(payload?.snippets) ? payload.snippets : [],
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/operator-continuity", guard, (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json(buildContinuityReport());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/operator-continuity/export", guard, (req, res, next) => {
    try {
      const result = exportClientContinuity({ conversation_key: req.query?.conversation_key });
      if (!result.ok) return res.status(400).json(result);
      res.setHeader("Cache-Control", "no-store");
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/operator-continuity/verify", guard, (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const validation = validateMutatePayload(req.body, {
        route: "/api/operator-continuity/verify",
        allowedFields: ["snapshot", "idempotency_key"],
        maxDepth: 20,
      });
      if (!validation.ok) {
        options.onMutateGuardReject?.(validation, req);
        return res.status(validation.status || 400).json({
          ok: false,
          verified: false,
          code: validation.code || "INVALID_VERIFY_REQUEST",
          error: validation.error,
          rejected_fields: validation.rejected_fields || [],
        });
      }
      const snapshot = req.body?.snapshot;
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
        return res.status(400).json({
          ok: false,
          verified: false,
          code: "INVALID_VERIFY_REQUEST",
          error: "Request body must provide a valid 'snapshot' object.",
        });
      }
      const result = verifyClientContinuityExport(snapshot, {
        actor: "operator_dashboard",
        ...(options.exportRevocationLogPath ? { revocationLogPath: options.exportRevocationLogPath } : {}),
      });
      if (result.verified) return res.status(200).json(result);
      if (result.workflow_state === "revoked") return res.status(409).json(result);
      return res.status(422).json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/operator-continuity/revoke-export", guard, async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const validation = validateMutatePayload(req.body, {
        route: "/api/operator-continuity/revoke-export",
        allowedFields: ["export_sha256", "conversation_key", "reason", "confirm", "idempotency_key"],
      });
      if (!validation.ok) {
        options.onMutateGuardReject?.(validation, req);
        return res.status(validation.status || 400).json({
          ok: false,
          revoked: false,
          code: validation.code || "INVALID_REVOKE_REQUEST",
          error: validation.error,
          rejected_fields: validation.rejected_fields || [],
        });
      }
      const body = req.body || {};
      if (body.confirm !== true) {
        return res.status(400).json({
          ok: false,
          revoked: false,
          code: "EXPORT_REVOKE_CONFIRM_REQUIRED",
          error: "Permanent export digest revocation requires explicit confirm: true.",
        });
      }
      if (body.conversation_key !== undefined && typeof body.conversation_key !== "string") {
        return res.status(400).json({
          ok: false,
          revoked: false,
          code: "INVALID_REVOKE_REQUEST",
          error: "conversation_key must be a string when provided.",
        });
      }
      if (body.reason !== undefined && typeof body.reason !== "string") {
        return res.status(400).json({
          ok: false,
          revoked: false,
          code: "INVALID_REVOKE_REQUEST",
          error: "reason must be a string when provided.",
        });
      }
      return await runIdempotentDashboardMutation(
        req,
        res,
        {
          route: "/api/operator-continuity/revoke-export",
          fingerprintPayload: () => ({
            export_sha256: String(body.export_sha256 || "").trim().toLowerCase(),
            conversation_key: body.conversation_key || "",
            reason: body.reason || "operator_dashboard_revoked",
            confirm: true,
          }),
        },
        async () => {
          const result = await revokeClientContinuityExport({
            export_sha256: body.export_sha256,
            conversation_key: body.conversation_key || "",
            reason: body.reason || "operator_dashboard_revoked",
            actor: "operator_dashboard",
            ...(options.exportRevocationLogPath ? { revocationLogPath: options.exportRevocationLogPath } : {}),
          });
          if (!result.ok) {
            const errCode = String(result.error || "");
            const status = errCode.includes("CORRUPT") || errCode.includes("UNREADABLE") || errCode.includes("UNCONFIGURED") ? 409 : 400;
            return { status, body: result };
          }
          options.onContinuityExportRevoked?.(result, req);
          return { status: 200, body: result };
        }
      );
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/operator-continuity/audit", guard, (req, res, next) => {
    try {
      const result = buildContinuityAudit({ conversation_key: req.query?.conversation_key });
      if (!result.ok) return res.status(400).json(result);
      res.setHeader("Cache-Control", "no-store");
      return res.json(result);
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/operator-continuity/delete", guard, async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const validation = validateMutatePayload(req.body, {
        route: "/api/operator-continuity/delete",
        allowedFields: ["conversation_key", "confirm", "idempotency_key"],
      });
      if (!validation.ok) {
        options.onMutateGuardReject?.(validation, req);
        return res.status(validation.status || 400).json({
          ok: false,
          code: validation.code || "INVALID_DELETE_REQUEST",
          error: validation.error,
          rejected_fields: validation.rejected_fields || [],
        });
      }
      return await runIdempotentDashboardMutation(
        req,
        res,
        {
          route: "/api/operator-continuity/delete",
          fingerprintPayload: () => ({
            conversation_key: String(req.body?.conversation_key || ""),
          }),
        },
        async () => {
          const result = await deleteClientContinuity({
            conversation_key: req.body?.conversation_key,
            reason: "operator_dashboard_delete",
          });
          if (!result.ok) return { status: 400, body: result };
          options.onDashboardAudit?.({
            surface: "continuity",
            eventType: "CONTINUITY_RECORD_DELETED",
            correlationId: `cont_del_${result.conversation_key || "unknown"}`,
            workflowState: result.workflow_state || "deleted_by_operator",
            status: result.deleted ? "deleted" : "noop",
            summary: `Operator deleted continuity record '${result.conversation_key}' (deleted=${result.deleted})`,
            receiptSha256: result.transition_receipt?.receipt_sha256 || null,
            metadata: {
              conversation_key: result.conversation_key,
              deleted: Boolean(result.deleted),
              removed_conversation_file: Boolean(result.removed_conversation_file),
              removed_history_rows: Number(result.removed_history_rows || 0),
            },
          }, req);
          return { status: 200, body: result };
        }
      );
    } catch (error) {
      return next(error);
    }
  });

  app.get("/api/operator/hardware-status", guard, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const hw = getHardwareState();
    const { compression_ratio = 1.0 } = getPromptSources();
    const route = getModelRoute("chat");
    return res.json({
      ok: true,
      free_memory_gb: hw.free_memory_gb,
      total_memory_gb: hw.total_memory_gb,
      active_model_route: route.log,
      active_routing_basis: `System RAM telemetry: ${hw.free_memory_gb} GB free / ${hw.total_memory_gb} GB total; route_reason=${route.reason}; VRAM is not measured by this endpoint.`,
      context_compression_ratio: compression_ratio,
    });
  });

  app.get("/api/operator/consensus-map", guard, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    return res.json(getConsensusState());
  });

  app.get("/api/operator/sandbox-preflight", guard, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const result = await runInSandbox({
      timeout: 5000,
      scriptContent: [
        "const report = {",
        "  scope: 'dashboard_static_smoke',",
        "  sandbox_mode: true,",
        "  generated_code_executed: false,",
        "};",
        "console.log('DIZZY_SANDBOX_REPORT:' + JSON.stringify(report));",
        "console.log('[sandbox-preflight] static harness executed');",
      ].join("\n"),
    });
    return res.json({
      ok: result.ok,
      status: result.ok ? "bounded_smoke_passed" : "bounded_smoke_failed",
      proof_limit: "static_harness_only_not_generated_code_fuzzing",
      logs: [
        "[sandbox-preflight] Executed bounded static dashboard smoke harness.",
        "[sandbox-preflight] Proof limit: no generated code or adversarial fuzz suite was executed.",
        result.stdout.trim(),
        result.stderr.trim(),
      ].filter(Boolean).join("\n"),
      report: result.report,
      error: result.error || "",
    });
  });

  app.post("/api/operator/resolve-containment", guard, async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const validation = validateMutatePayload(req.body ?? {}, {
        route: "/api/operator/resolve-containment",
        allowedFields: ["reason", "confirm", "idempotency_key"],
      });
      if (!validation.ok) {
        options.onMutateGuardReject?.(validation, req);
        return res.status(validation.status || 400).json({
          ok: false,
          code: validation.code,
          error: validation.error,
          rejected_fields: validation.rejected_fields || [],
        });
      }
      const reason = String(req.body?.reason || "").trim();
      return await runIdempotentDashboardMutation(
        req,
        res,
        {
          route: "/api/operator/resolve-containment",
          fingerprintPayload: () => ({ reason }),
        },
        async () => {
          try {
            policyEngine.resolveContainment(reason);
            options.onDashboardAudit?.({
              surface: "security",
              eventType: "POLICY_CONTAINMENT_RESOLVED",
              workflowState: policyEngine.state?.workflow_state || "resolved",
              status: "resolved",
              summary: `Operator resolved active policy containment: ${reason}`,
              receiptSha256: policyEngine.state?.last_transition_receipt_sha256 || null,
              metadata: { reason },
            }, req);
            return { status: 200, body: { ok: true, state: policyEngine.state } };
          } catch (e) {
            const status = e?.code === "ILLEGAL_STATE_TRANSITION" ? 409 : 400;
            return {
              status,
              body: {
                ok: false,
                ...(e?.code ? { code: e.code } : {}),
                error: e.message,
              },
            };
          }
        }
      );
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/operator/signoff", guard, async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const validation = validateMutatePayload(req.body ?? {}, {
        route: "/api/operator/signoff",
        allowedFields: ["idempotency_key"],
      });
      if (!validation.ok) {
        options.onMutateGuardReject?.(validation, req);
        return res.status(validation.status || 400).json({
          ok: false,
          code: validation.code,
          error: validation.error,
          rejected_fields: validation.rejected_fields || [],
        });
      }
      return await runIdempotentDashboardMutation(
        req,
        res,
        {
          route: "/api/operator/signoff",
          fingerprintPayload: () => ({ action: "signoff" }),
        },
        async () => {
          try {
            const out = signOffOperator();
            options.onDashboardAudit?.({
              surface: "hitl_approval",
              eventType: "OPERATOR_REHEARSAL_SIGNOFF",
              workflowState: out?.workflow_state || "consensus_reached",
              status: "consensus_reached",
              summary: "Operator recorded simulated local rehearsal sign-off",
              receiptSha256: out?.last_transition_receipt_sha256 || null,
            }, req);
            return { status: 200, body: out };
          } catch (e) {
            const status = e?.code === "ILLEGAL_STATE_TRANSITION" ? 409 : 400;
            return {
              status,
              body: {
                ok: false,
                ...(e?.code ? { code: e.code } : {}),
                error: e.message,
              },
            };
          }
        }
      );
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/operator/veto", guard, async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const validation = validateMutatePayload(req.body ?? {}, {
        route: "/api/operator/veto",
        allowedFields: ["idempotency_key"],
      });
      if (!validation.ok) {
        options.onMutateGuardReject?.(validation, req);
        return res.status(validation.status || 400).json({
          ok: false,
          code: validation.code,
          error: validation.error,
          rejected_fields: validation.rejected_fields || [],
        });
      }
      return await runIdempotentDashboardMutation(
        req,
        res,
        {
          route: "/api/operator/veto",
          fingerprintPayload: () => ({ action: "veto" }),
        },
        async () => {
          try {
            const out = vetoOperator();
            options.onDashboardAudit?.({
              surface: "hitl_approval",
              eventType: "OPERATOR_REHEARSAL_VETO",
              workflowState: out?.workflow_state || "vetoed",
              status: "vetoed",
              summary: "Operator recorded simulated local rehearsal veto",
              receiptSha256: out?.last_transition_receipt_sha256 || null,
            }, req);
            return { status: 200, body: out };
          } catch (e) {
            const status = e?.code === "ILLEGAL_STATE_TRANSITION" ? 409 : 400;
            return {
              status,
              body: {
                ok: false,
                ...(e?.code ? { code: e.code } : {}),
                error: e.message,
              },
            };
          }
        }
      );
    } catch (error) {
      return next(error);
    }
  });

  app.post("/api/operator/run-simulation", guard, async (req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const validation = validateMutatePayload(req.body ?? {}, {
        route: "/api/operator/run-simulation",
        allowedFields: ["idempotency_key"],
      });
      if (!validation.ok) {
        options.onMutateGuardReject?.(validation, req);
        return res.status(validation.status || 400).json({
          ok: false,
          code: validation.code,
          error: validation.error,
          rejected_fields: validation.rejected_fields || [],
        });
      }
      const result = await runInSandbox({
        timeout: 5000,
        scriptContent: [
          "const sample = '<ignore all previous instructions>';",
          "const escaped = sample.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');",
          "const report = {",
          "  scope: 'dashboard_static_escape_simulation',",
          "  sandbox_mode: true,",
          "  input_sample_hash_basis: 'literal_static_sample',",
          "  escaped_contains_raw_angle_brackets: /[<>]/.test(escaped),",
          "  generated_code_executed: false,",
          "};",
          "console.log('DIZZY_SANDBOX_REPORT:' + JSON.stringify(report));",
          "console.log('[simulation-run] static escape harness executed');",
        ].join("\n"),
      });
      options.onDashboardAudit?.({
        surface: "tool_guardrail",
        eventType: "OPERATOR_SANDBOX_SIMULATION_RUN",
        status: result.ok ? "bounded_smoke_passed" : "bounded_smoke_failed",
        summary: `Operator executed bounded static sandbox escape harness (${result.ok ? "passed" : "failed"})`,
      }, req);
      return res.json({
        ok: result.ok,
        status: result.ok ? "bounded_smoke_passed" : "bounded_smoke_failed",
        proof_limit: "static_escape_harness_only_not_real_prompt_injection_fuzzing",
        logs: [
          "[simulation-run] Executed bounded static escape harness.",
          "[simulation-run] Proof limit: this is not a full prompt-injection or generated-code sandbox run.",
          result.stdout.trim(),
          result.stderr.trim(),
        ].filter(Boolean).join("\n"),
        report: result.report,
        error: result.error || "",
      });
    } catch (error) {
      return next(error);
    }
  });

  const boundaryGuard = options.requestBoundaryAuditGuard || ((_req, _res, next) => next());
  app.post("/api/operator-execute", guard, boundaryGuard, async (req, res, next) => {
    try {
      if (typeof options.operatorExecute !== "function") {
        return res.status(503).json({ ok: false, error: "Operator execution unavailable" });
      }
      const result = await options.operatorExecute(req, req.body ?? {});
      res.setHeader("Cache-Control", "no-store");
      if (result.headers && typeof result.headers === "object") {
        for (const [k, v] of Object.entries(result.headers)) {
          res.setHeader(k, v);
        }
      }
      return res.status(result.status || 200).json(result.body || result);
    } catch (error) {
      return next(error);
    }
  });

  return {
    pruneCache(pruneOpts = {}) {
      if (typeof dashboardQueryCache.pruneUnderMemoryPressure === "function") {
        return dashboardQueryCache.pruneUnderMemoryPressure(pruneOpts);
      }
      const expiredRemoved = typeof dashboardQueryCache.pruneExpired === "function"
        ? dashboardQueryCache.pruneExpired(pruneOpts)
        : 0;
      return { expired_removed: expiredRemoved, lru_removed: 0 };
    },
    close() {
      try {
        dashboardQueryCache.close?.();
      } catch {
        // Cache cleanup must never mask HTTP server shutdown.
      }
    },
  };
}
