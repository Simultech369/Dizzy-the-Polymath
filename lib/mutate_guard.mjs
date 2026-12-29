/**
 * Shared Mutate Payload Guard & Route Idempotency Store (Wave 3 & Wave 4).
 *
 * Enforces two fail-closed control-plane invariants across primary mutating routes:
 *   1. Mass-Assignment & Prototype-Pollution Rejection:
 *      - Rejects non-plain-object bodies and prototype keys (`__proto__`, `constructor`, `prototype`).
 *      - Rejects privileged escalation keys (`authority`, `promotion_authority`, `workflow_state`,
 *        `approved_by`, `bypass_hitl`, `bypass_sandbox`, `trust_zone` unless explicitly allowed).
 *      - Enforces per-route top-level field allowlists and optional nested-object forbidden keys.
 *   2. Unified Route Idempotency with In-Flight Locking & Canonical Fingerprinting:
 *      - Accepts `Idempotency-Key` header (and optional `body.idempotency_key` fallback).
 *      - Computes deterministic sorted-key SHA-256 fingerprints over request payloads.
 *      - Blocks concurrent duplicate async calls with `409 IDEMPOTENCY_IN_FLIGHT` (+ `Retry-After`).
 *      - Rejects mismatched payload reuse with `409 IDEMPOTENCY_KEY_CONFLICT`.
 *      - Caches only successful responses (configurable predicate) and replays with
 *        `Idempotency-Replayed: true` and `idempotent_replay: true`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { durableAppendJsonl } from "./durable_write_policy.mjs";

const require = createRequire(import.meta.url);
let cachedDatabaseSync = undefined;

function loadDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    ({ DatabaseSync: cachedDatabaseSync } = require("node:sqlite"));
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

export const MUTATE_GUARD_RECEIPT_SCHEMA = "dizzy.mutate_guard_receipt.v1";

export const PROTOTYPE_POLLUTION_KEYS = Object.freeze([
  "__proto__",
  "constructor",
  "prototype",
]);

export const PRIVILEGED_ESCALATION_KEYS = Object.freeze([
  "authority",
  "promotion_authority",
  "fiduciary_authority",
  "workflow_state",
  "approved_by",
  "approval_status",
  "role",
  "is_admin",
  "admin",
  "bypass_hitl",
  "bypass_sandbox",
  "skip_verification",
  "trust_zone",
]);

export const ALLOWED_TRUST_ZONES = new Set([
  "private_self",
  "trusted_collaborator",
  "outside_contact",
  "paid_public",
]);

const PROTOTYPE_KEY_SET = new Set(PROTOTYPE_POLLUTION_KEYS);
const PRIVILEGED_KEY_SET = new Set(PRIVILEGED_ESCALATION_KEYS);
const IDEMPOTENCY_KEY_RE = /^[!-~]{1,128}$/;

export function canonicalStableJson(value, maxDepth = 32, depth = 0) {
  if (depth > maxDepth) return '"<max_depth_exceeded>"';
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStableJson(item, maxDepth, depth + 1)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStableJson(value[k], maxDepth, depth + 1)}`).join(",")}}`;
}

function safeCloneResponseBody(value) {
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return null;
    }
  }
}

function findForbiddenNestedKeysRecursive(value, deniedSet, {
  maxDepth = 12,
  depth = 0,
  prefix = "",
  hits = [],
} = {}) {
  if (depth > maxDepth || !value || typeof value !== "object" || hits.length >= 10) return hits;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      findForbiddenNestedKeysRecursive(value[i], deniedSet, {
        maxDepth,
        depth: depth + 1,
        prefix: `${prefix}[${i}]`,
        hits,
      });
      if (hits.length >= 10) return hits;
    }
    return hits;
  }
  for (const key of Object.keys(value)) {
    const pathLabel = prefix ? `${prefix}.${key}` : key;
    if (deniedSet.has(String(key).toLowerCase())) {
      hits.push(pathLabel);
      if (hits.length >= 10) return hits;
      continue;
    }
    findForbiddenNestedKeysRecursive(value[key], deniedSet, {
      maxDepth,
      depth: depth + 1,
      prefix: pathLabel,
      hits,
    });
    if (hits.length >= 10) return hits;
  }
  return hits;
}

export function sha256HexLower(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findPrototypeKeysRecursive(value, { maxDepth = 12, depth = 0, prefix = "", hits = [] } = {}) {
  if (depth > maxDepth) {
    hits.push(`${prefix || "$"}<max_depth_exceeded>`);
    return hits;
  }
  if (!value || typeof value !== "object") return hits;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      findPrototypeKeysRecursive(value[i], {
        maxDepth,
        depth: depth + 1,
        prefix: `${prefix}[${i}]`,
        hits,
      });
      if (hits.length >= 10) return hits;
    }
    return hits;
  }
  for (const key of Object.keys(value)) {
    const pathLabel = prefix ? `${prefix}.${key}` : key;
    if (PROTOTYPE_KEY_SET.has(key)) {
      hits.push(pathLabel);
      if (hits.length >= 10) return hits;
      continue;
    }
    findPrototypeKeysRecursive(value[key], {
      maxDepth,
      depth: depth + 1,
      prefix: pathLabel,
      hits,
    });
    if (hits.length >= 10) return hits;
  }
  return hits;
}

/**
 * Validates a mutating JSON body against prototype pollution, privileged mass-assignment
 * fields, optional top-level allowlists, and optional forbidden nested keys.
 */
export function validateMutatePayload(body, {
  route = "unknown",
  allowedFields = null,
  allowTrustZone = false,
  forbiddenNested = null,
  maxDepth = 12,
} = {}) {
  if (body === undefined || body === null) {
    return { ok: true, normalized_body: {} };
  }
  if (!isPlainObject(body)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_MUTATE_PAYLOAD",
      error: `Request body for ${route} must be a JSON object.`,
      rejected_fields: ["$"],
    };
  }

  const protoHits = findPrototypeKeysRecursive(body, { maxDepth });
  if (protoHits.length > 0) {
    const maxDepthHit = protoHits.some((h) => h.endsWith("<max_depth_exceeded>"));
    return {
      ok: false,
      status: 400,
      code: maxDepthHit ? "PAYLOAD_MAX_DEPTH_EXCEEDED" : "PROTOTYPE_POLLUTION_BLOCKED",
      error: maxDepthHit
        ? `Request payload for ${route} exceeds maximum allowed nesting depth (${maxDepth}).`
        : `Forbidden prototype key rejected on ${route}: ${protoHits.join(", ")}`,
      rejected_fields: protoHits,
    };
  }

  const allowedSet = Array.isArray(allowedFields) ? new Set(allowedFields) : null;
  const privilegedHits = [];
  const unknownHits = [];

  for (const key of Object.keys(body)) {
    const normalized = String(key).toLowerCase();
    const isPrivileged = PRIVILEGED_KEY_SET.has(normalized)
      && !(allowTrustZone && key === "trust_zone");
    if (isPrivileged) {
      privilegedHits.push(key);
      continue;
    }
    if (allowedSet && !allowedSet.has(key)) {
      unknownHits.push(key);
    }
  }

  if (privilegedHits.length > 0) {
    return {
      ok: false,
      status: 400,
      code: "PRIVILEGED_FIELD_REJECTED",
      error: `Privileged or mass-assignment field(s) rejected on ${route}: ${privilegedHits.join(", ")}`,
      rejected_fields: privilegedHits,
    };
  }

  if (allowTrustZone && Object.prototype.hasOwnProperty.call(body, "trust_zone") && body.trust_zone != null) {
    if (typeof body.trust_zone !== "string" || !ALLOWED_TRUST_ZONES.has(body.trust_zone)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_TRUST_ZONE",
        error: `Invalid trust_zone on ${route}. Expected exact canonical trust zone string.`,
        rejected_fields: ["trust_zone"],
      };
    }
  }

  if (unknownHits.length > 0) {
    return {
      ok: false,
      status: 400,
      code: "UNKNOWN_MUTATE_FIELD_REJECTED",
      error: `Unrecognized field(s) rejected on ${route}: ${unknownHits.join(", ")}`,
      rejected_fields: unknownHits,
    };
  }

  if (forbiddenNested && typeof forbiddenNested === "object") {
    const nestedHits = [];
    for (const [parentKey, deniedKeys] of Object.entries(forbiddenNested)) {
      const child = body[parentKey];
      if (!child || typeof child !== "object") continue;
      const deniedSet = new Set(Array.from(deniedKeys || []).map((k) => String(k).toLowerCase()));
      findForbiddenNestedKeysRecursive(child, deniedSet, {
        maxDepth,
        depth: 1,
        prefix: parentKey,
        hits: nestedHits,
      });
      if (nestedHits.length >= 10) break;
    }
    if (nestedHits.length > 0) {
      return {
        ok: false,
        status: 400,
        code: "PRIVILEGED_FIELD_REJECTED",
        error: `Reserved nested field(s) rejected on ${route}: ${nestedHits.join(", ")}`,
        rejected_fields: nestedHits,
      };
    }
  }

  return { ok: true, normalized_body: body };
}

/**
 * Express middleware factory enforcing strict mutate field validation and optional audit hook.
 */
export function createMutateFieldGuard({
  route,
  allowedFields = null,
  allowTrustZone = false,
  forbiddenNested = null,
  maxDepth = 12,
  onReject = null,
} = {}) {
  return function mutateFieldGuardMiddleware(req, res, next) {
    const validation = validateMutatePayload(req.body, {
      route: route || req.path || "unknown",
      allowedFields,
      allowTrustZone,
      forbiddenNested,
      maxDepth,
    });
    if (!validation.ok) {
      let payloadSha256 = null;
      if (validation.code === "PAYLOAD_MAX_DEPTH_EXCEEDED" && req?.rawBody) {
        payloadSha256 = sha256HexLower(Buffer.isBuffer(req.rawBody) ? req.rawBody.toString("utf8") : String(req.rawBody));
      } else {
        try {
          payloadSha256 = sha256HexLower(canonicalStableJson(req.body ?? null, maxDepth));
        } catch {
          payloadSha256 = sha256HexLower(req?.rawBody ? String(req.rawBody) : "<unhashable_payload>");
        }
      }
      if (typeof onReject === "function") {
        try {
          onReject({
            schema_version: MUTATE_GUARD_RECEIPT_SCHEMA,
            route: route || req.path || "unknown",
            code: validation.code,
            rejected_fields: validation.rejected_fields,
            payload_sha256: payloadSha256,
          });
        } catch {
          // Audit logging failure must not weaken fail-closed rejection.
        }
      }
      return res.status(validation.status || 400).json({
        ok: false,
        code: validation.code,
        error: validation.error,
        rejected_fields: validation.rejected_fields,
      });
    }
    return next();
  };
}

/**
 * Extracts and validates Idempotency-Key from HTTP header and optional body fallback.
 */
export function extractIdempotencyKey(req, { allowBodyKey = true } = {}) {
  const headerRaw = typeof req?.header === "function"
    ? req.header("idempotency-key")
    : (req?.headers?.["idempotency-key"] ?? req?.headers?.["Idempotency-Key"]);
  const bodyRaw = allowBodyKey && req?.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body.idempotency_key
    : undefined;

  if (headerRaw === undefined && bodyRaw === undefined) {
    return { ok: true, present: false, key: null };
  }

  const headerKey = headerRaw !== undefined ? String(headerRaw).trim() : null;
  const bodyKey = bodyRaw !== undefined && bodyRaw !== null ? String(bodyRaw).trim() : null;

  if (headerRaw !== undefined && (!headerKey || !IDEMPOTENCY_KEY_RE.test(headerKey))) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_IDEMPOTENCY_KEY",
      error: "Invalid Idempotency-Key header format",
    };
  }
  if (bodyRaw !== undefined && bodyRaw !== null && (!bodyKey || !IDEMPOTENCY_KEY_RE.test(bodyKey))) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_IDEMPOTENCY_KEY",
      error: "Invalid idempotency_key field format",
    };
  }
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    return {
      ok: false,
      status: 400,
      code: "IDEMPOTENCY_KEY_MISMATCH",
      error: "Idempotency-Key header and body idempotency_key do not match.",
    };
  }

  const resolved = headerKey || bodyKey;
  if (!resolved) {
    return { ok: true, present: false, key: null };
  }
  return { ok: true, present: true, key: resolved };
}

/**
 * Bounded TTL idempotency cache with active in-flight lock protection and optional
 * restart-durable SQLite (`node:sqlite` WAL) / JSONL persistence.
 */
export class IdempotencyGuardStore {
  constructor({
    ttlMs = 15 * 60 * 1000,
    maxEntries = 1000,
    inFlightTimeoutMs = 5 * 60 * 1000,
    maxBodyBytes = 65_536,
    dbPath = null,
    jsonlPath = null,
    backend = null,
    now = () => Date.now(),
  } = {}) {
    this.ttlMs = Math.max(1000, Number(ttlMs) || 15 * 60 * 1000);
    this.maxEntries = Math.max(10, Number(maxEntries) || 1000);
    this.inFlightTimeoutMs = Math.max(5000, Number(inFlightTimeoutMs) || 5 * 60 * 1000);
    this.maxBodyBytes = Math.max(1024, Number(maxBodyBytes) || 65_536);
    this.now = typeof now === "function" ? now : () => Date.now();
    this.completed = new Map();
    this.inFlight = new Map();
    this.closed = false;
    this._db = null;
    this.storePath = null;
    this._jsonlStaleLines = 0;

    const requestedBackend = backend
      ? String(backend).trim().toLowerCase()
      : (dbPath || jsonlPath ? "auto" : "memory");

    if (requestedBackend === "memory") {
      this.backend = "memory";
      return;
    }

    const DatabaseSync = requestedBackend === "jsonl" ? null : loadDatabaseSync();
    if (requestedBackend === "sqlite" && !DatabaseSync) {
      throw new Error("IdempotencyGuardStore backend='sqlite' requested, but node:sqlite is unavailable");
    }

    if (DatabaseSync && requestedBackend !== "jsonl") {
      this.backend = "sqlite";
      this.storePath = path.resolve(process.cwd(), String(dbPath || "runtime/hitl/route_idempotency.sqlite"));
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      this._db = new DatabaseSync(this.storePath);
      this._db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS route_idempotency (
          cache_key TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          status INTEGER NOT NULL,
          body_json TEXT NOT NULL,
          stored_at_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_route_idempotency_expires
          ON route_idempotency (expires_at_ms);
      `);
      this._stmtPruneExpired = this._db.prepare("DELETE FROM route_idempotency WHERE expires_at_ms < ?");
      this._stmtPruneCap = this._db.prepare(`
        DELETE FROM route_idempotency
        WHERE cache_key NOT IN (
          SELECT cache_key FROM route_idempotency ORDER BY stored_at_ms DESC LIMIT ?
        )
      `);
      this._stmtGet = this._db.prepare(
        "SELECT fingerprint, status, body_json, stored_at_ms, expires_at_ms FROM route_idempotency WHERE cache_key = ? AND expires_at_ms >= ?"
      );
      this._stmtUpsert = this._db.prepare(`
        INSERT OR REPLACE INTO route_idempotency
          (cache_key, fingerprint, status, body_json, stored_at_ms, expires_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      this._stmtCount = this._db.prepare("SELECT COUNT(*) AS cnt FROM route_idempotency WHERE expires_at_ms >= ?");
      this.prune(this.now());
    } else {
      this.backend = "jsonl";
      const fallbackPath = jsonlPath
        || (String(dbPath || "").endsWith(".jsonl")
          ? String(dbPath)
          : `${String(dbPath || "runtime/hitl/route_idempotency").replace(/\.sqlite$/i, "")}.jsonl`);
      this.storePath = path.resolve(process.cwd(), fallbackPath);
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      this._hydrateJsonl();
    }
  }

  _hydrateJsonl() {
    if (!this.storePath || !fs.existsSync(this.storePath)) return;
    const nowMs = this.now();
    const lines = fs.readFileSync(this.storePath, "utf8").split(/\r?\n/).filter(Boolean);
    let stale = 0;
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec !== "object" || typeof rec.cache_key !== "string" || typeof rec.fingerprint !== "string") {
          stale += 1;
          continue;
        }
        const expiresAt = Number(rec.expires_at_ms);
        if (!Number.isFinite(expiresAt)) {
          this.completed.set(rec.cache_key, {
            fingerprint: rec.fingerprint,
            status: Number(rec.status) || 200,
            corrupt: true,
            storedAt: Number.isFinite(Number(rec.stored_at_ms)) ? Number(rec.stored_at_ms) : nowMs,
            expiresAt: nowMs + this.ttlMs,
          });
          continue;
        }
        if (expiresAt < nowMs) {
          stale += 1;
          continue;
        }
        if (rec.oversized === true || rec.body?.__dizzy_oversized_sentinel === true) {
          this.completed.set(rec.cache_key, {
            fingerprint: rec.fingerprint,
            status: Number(rec.status) || 200,
            oversized: true,
            storedAt: Number.isFinite(Number(rec.stored_at_ms)) ? Number(rec.stored_at_ms) : nowMs,
            expiresAt,
          });
          continue;
        }
        if (!rec.body || typeof rec.body !== "object" || Array.isArray(rec.body)) {
          this.completed.set(rec.cache_key, {
            fingerprint: rec.fingerprint,
            status: Number(rec.status) || 200,
            corrupt: true,
            storedAt: Number.isFinite(Number(rec.stored_at_ms)) ? Number(rec.stored_at_ms) : nowMs,
            expiresAt,
          });
          continue;
        }
        this.completed.set(rec.cache_key, {
          fingerprint: rec.fingerprint,
          status: Number(rec.status) || 200,
          body: rec.body,
          storedAt: Number.isFinite(Number(rec.stored_at_ms)) ? Number(rec.stored_at_ms) : nowMs,
          expiresAt,
        });
      } catch {
        stale += 1;
      }
    }
    this._jsonlStaleLines = stale;
    this.prune(nowMs);
  }

  _compactJsonlIfNeeded(nowMs) {
    if (this.backend !== "jsonl" || !this.storePath || this._jsonlStaleLines < 64) return;
    const lines = [];
    for (const [k, entry] of this.completed.entries()) {
      if ((entry.expiresAt ?? (entry.storedAt + this.ttlMs)) < nowMs) continue;
      if (entry.corrupt) continue;
      lines.push(JSON.stringify({
        cache_key: k,
        fingerprint: entry.fingerprint,
        status: entry.status,
        ...(entry.oversized
          ? { oversized: true, body: { __dizzy_oversized_sentinel: true } }
          : { body: entry.body }),
        stored_at_ms: entry.storedAt,
        expires_at_ms: entry.expiresAt ?? (entry.storedAt + this.ttlMs),
      }));
    }
    const tmp = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, lines.length ? `${lines.join("\n")}\n` : "", "utf8");
    try {
      fs.renameSync(tmp, this.storePath);
    } catch {
      fs.copyFileSync(tmp, this.storePath);
      try { fs.unlinkSync(tmp); } catch {}
    }
    this._jsonlStaleLines = 0;
  }

  _readPersistent(cacheKey, nowMs) {
    if (this.backend !== "sqlite" || !this._db || this.closed) return null;
    const row = this._stmtGet.get(cacheKey, nowMs);
    if (!row) return null;
    try {
      const parsedBody = JSON.parse(row.body_json);
      if (parsedBody && typeof parsedBody === "object" && parsedBody.__dizzy_oversized_sentinel === true) {
        return {
          fingerprint: row.fingerprint,
          status: Number(row.status) || 200,
          oversized: true,
          storedAt: Number(row.stored_at_ms) || nowMs,
          expiresAt: Number(row.expires_at_ms) || (nowMs + this.ttlMs),
        };
      }
      if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        return {
          fingerprint: row.fingerprint,
          status: Number(row.status) || 200,
          corrupt: true,
          storedAt: Number(row.stored_at_ms) || nowMs,
          expiresAt: Number(row.expires_at_ms) || (nowMs + this.ttlMs),
        };
      }
      return {
        fingerprint: row.fingerprint,
        status: Number(row.status) || 200,
        body: parsedBody,
        storedAt: Number(row.stored_at_ms) || nowMs,
        expiresAt: Number(row.expires_at_ms) || (nowMs + this.ttlMs),
      };
    } catch {
      return {
        fingerprint: row.fingerprint,
        status: Number(row.status) || 200,
        corrupt: true,
        storedAt: Number(row.stored_at_ms) || nowMs,
        expiresAt: Number(row.expires_at_ms) || (nowMs + this.ttlMs),
      };
    }
  }

  _writePersistent(cacheKey, entry) {
    if (this.closed) return;
    let bodyJson;
    if (entry.oversized) {
      bodyJson = JSON.stringify({ __dizzy_oversized_sentinel: true });
    } else {
      try {
        bodyJson = JSON.stringify(entry.body);
      } catch {
        return;
      }
    }
    if (!bodyJson) return;
    const expiresAt = entry.expiresAt ?? (entry.storedAt + this.ttlMs);
    try {
      if (this.backend === "sqlite" && this._db) {
        this._stmtUpsert.run(cacheKey, entry.fingerprint, entry.status, bodyJson, entry.storedAt, expiresAt);
        this._stmtPruneCap.run(this.maxEntries);
      } else if (this.backend === "jsonl" && this.storePath) {
        durableAppendJsonl(this.storePath, {
          cache_key: cacheKey,
          fingerprint: entry.fingerprint,
          status: entry.status,
          ...(entry.oversized
            ? { oversized: true, body: { __dizzy_oversized_sentinel: true } }
            : { body: entry.body }),
          stored_at_ms: entry.storedAt,
          expires_at_ms: expiresAt,
        });
        this._jsonlStaleLines += 1;
      }
    } catch (err) {
      console.warn(`[idempotency_store] persistent write failed (${this.backend}): ${String(err?.message || err)}`);
    }
  }

  prune(nowMs = this.now()) {
    for (const [k, entry] of this.completed.entries()) {
      if ((entry.expiresAt ?? (entry.storedAt + this.ttlMs)) < nowMs) {
        this.completed.delete(k);
        if (this.backend === "jsonl") this._jsonlStaleLines += 1;
      }
    }
    for (const [k, entry] of this.inFlight.entries()) {
      if (nowMs - entry.startedAt > this.inFlightTimeoutMs) {
        this.inFlight.delete(k);
      }
    }
    while (this.completed.size > this.maxEntries) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined) break;
      this.completed.delete(oldestKey);
      if (this.backend === "jsonl") this._jsonlStaleLines += 1;
    }
    if (this.backend === "sqlite" && this._db && !this.closed) {
      this._stmtPruneExpired.run(nowMs);
    } else if (this.backend === "jsonl") {
      this._compactJsonlIfNeeded(nowMs);
    }
  }

  /**
   * Checks cache & acquires an in-flight lock if new.
   * Returns:
   *   - { action: "replay", status, body }
   *   - { action: "conflict", code, status, error, retryAfterSec? }
   *   - { action: "proceed", release(result?) }
   */
  begin({ cacheKey, fingerprint }) {
    if (this.closed && this.backend !== "memory") {
      return {
        action: "conflict",
        status: 503,
        code: "IDEMPOTENCY_STORE_CLOSED",
        error: "Idempotency store is closed; refusing to execute unguarded mutation.",
      };
    }
    const nowMs = this.now();
    this.prune(nowMs);

    const cached = this.completed.get(cacheKey) || this._readPersistent(cacheKey, nowMs);
    if (cached) {
      if (cached.corrupt) {
        return {
          action: "conflict",
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: "Persisted idempotency record is unreadable; refusing to re-execute committed side effect.",
        };
      }
      if (cached.fingerprint !== fingerprint) {
        return {
          action: "conflict",
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: "Idempotency-Key was already used with a different request payload.",
        };
      }
      if (cached.oversized) {
        return {
          action: "conflict",
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: "Committed response exceeded replay cache size limit; refusing to re-execute committed side effect.",
        };
      }
      const clonedReplay = safeCloneResponseBody(cached.body);
      return {
        action: "replay",
        status: cached.status,
        body: clonedReplay !== null ? clonedReplay : cached.body,
      };
    }

    const active = this.inFlight.get(cacheKey);
    if (active) {
      if (active.fingerprint !== fingerprint) {
        return {
          action: "conflict",
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: "Idempotency-Key is already in flight with a different request payload.",
        };
      }
      return {
        action: "conflict",
        status: 409,
        code: "IDEMPOTENCY_IN_FLIGHT",
        error: "An identical request with this Idempotency-Key is already in flight.",
        retryAfterSec: 2,
      };
    }

    const lockEntry = { fingerprint, startedAt: nowMs };
    this.inFlight.set(cacheKey, lockEntry);
    let settled = false;

    const release = ({ shouldCache = false, status = 200, body = null } = {}) => {
      if (settled) return;
      settled = true;
      const owned = this.inFlight.get(cacheKey) === lockEntry;
      if (owned) {
        this.inFlight.delete(cacheKey);
      }
      const hasExisting = this.completed.has(cacheKey) || Boolean(this._readPersistent(cacheKey, this.now()));
      const canStore = owned || (!hasExisting && !this.inFlight.has(cacheKey));
      if (shouldCache && status >= 200 && status < 300 && body && typeof body === "object" && canStore) {
        let serializedBytes = 0;
        let serializable = true;
        try {
          const rawJson = JSON.stringify(body);
          serializedBytes = rawJson ? Buffer.byteLength(rawJson, "utf8") : 0;
        } catch {
          serializable = false;
        }
        if (serializable) {
          const storedAt = this.now();
          const isOversized = serializedBytes > this.maxBodyBytes;
          const entry = isOversized
            ? {
                fingerprint,
                status,
                oversized: true,
                storedAt,
                expiresAt: storedAt + this.ttlMs,
              }
            : (() => {
                const cloned = safeCloneResponseBody(body);
                if (cloned === null) return null;
                return {
                  fingerprint,
                  status,
                  body: cloned,
                  storedAt,
                  expiresAt: storedAt + this.ttlMs,
                };
              })();
          if (entry) {
            this.completed.set(cacheKey, entry);
            this._writePersistent(cacheKey, entry);
            this.prune(storedAt);
          }
        }
      }
    };

    return { action: "proceed", release };
  }

  getStats() {
    const nowMs = this.now();
    this.prune(nowMs);
    const completedCount = (this.backend === "sqlite" && this._db && !this.closed)
      ? Number(this._stmtCount.get(nowMs)?.cnt || 0)
      : this.completed.size;
    return {
      backend: this.backend,
      store_path: this.storePath,
      completed_entries: completedCount,
      in_flight_entries: this.inFlight.size,
      max_entries: this.maxEntries,
      ttl_ms: this.ttlMs,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this._db) {
      try {
        this._db.close();
      } catch {
        // Ignore close errors during shutdown.
      }
      this._db = null;
    }
  }
}

/**
 * Computes a route-scoped idempotency cache key and canonical payload fingerprint.
 */
export function prepareIdempotencyContext(req, {
  route,
  scope = "",
  fingerprintPayload,
  allowBodyKey = true,
} = {}) {
  const extracted = extractIdempotencyKey(req, { allowBodyKey });
  if (!extracted.ok) return extracted;
  if (!extracted.present) {
    return { ok: true, present: false, key: null, cacheKey: null, fingerprint: null };
  }
  const normalizedPayload = typeof fingerprintPayload === "function"
    ? fingerprintPayload(req)
    : (req?.body && typeof req.body === "object" ? (() => {
      const copy = { ...req.body };
      delete copy.idempotency_key;
      return copy;
    })() : {});
  const cacheKey = `idem:${sha256HexLower(canonicalStableJson([String(route || ""), scope ?? null, extracted.key]))}`;
  return {
    ok: true,
    present: true,
    key: extracted.key,
    cacheKey,
    fingerprint: sha256HexLower(canonicalStableJson(normalizedPayload)),
  };
}
