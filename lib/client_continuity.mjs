import fs from "fs";
import path from "path";
import crypto from "crypto";
import { logAutomationReceipt, redactSecretMaterial } from "./durable_write_policy.mjs";
import { sanitizeUntrustedInput } from "./janitor.mjs";
import {
  CLIENT_CONTINUITY_STATES,
  EXPORT_VERIFY_STATES,
  createClientContinuityStateMachine,
  createExportVerifyStateMachine,
  sha256HexLower,
} from "./workflow_state_machines.mjs";
import { canonicalStableJson } from "./mutate_guard.mjs";

function env(name, fallback = "") {
  const v = process.env[name];
  return (v === undefined || v === null || String(v).trim() === "") ? fallback : String(v);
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

function normalizeConversationKeyPart(value, fallback = "") {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  const hashLen = 16;
  const maxSafeLen = 40 - hashLen - 1; // 23
  const safeChars = raw
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxSafeLen);
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, hashLen);
  return safeChars ? `${safeChars}_${hash}` : hash;
}

function safeRelative(filePath) {
  return path.relative(process.cwd(), filePath).replace(/\\/g, "/");
}

export function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { malformed: true, raw: line };
      }
    });
}

export function writeJsonl(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmpPath, body, "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
      try {
        fs.copyFileSync(tmpPath, filePath);
      } finally {
        fs.rmSync(tmpPath, { force: true });
      }
      return;
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function createLock(filePath, timeout = 5000) {
  const lockPath = `${filePath}.lock`;
  const end = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
    } catch (mkdirErr) {
      reject(mkdirErr);
      return;
    }
    function tryLock() {
      fs.open(lockPath, "wx", (err, fd) => {
        if (!err) {
          fs.close(fd, () => resolve(true));
          return;
        }
        if (err.code !== "EEXIST") {
          reject(err);
          return;
        }
        if (Date.now() < end) {
          setTimeout(tryLock, 50);
        } else {
          reject(new Error(`Could not acquire lock for ${filePath} within ${timeout}ms`));
        }
      });
    }
    tryLock();
  });
}

function releaseLock(filePath) {
  const lockPath = `${filePath}.lock`;
  return new Promise((resolve) => {
    fs.unlink(lockPath, () => resolve());
  });
}

export async function appendJsonl(filePath, row) {
  await createLock(filePath);
  try {
    if (!fs.existsSync(filePath)) {
      writeJsonl(filePath, [row]);
      return;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(row)}\n`, "utf8");
  } finally {
    await releaseLock(filePath);
  }
}

export function executionHistoryPath() {
  return path.resolve(process.cwd(), env("DIZZY_EXECUTION_HISTORY_PATH", "runtime/execution_history.jsonl"));
}

export function conversationDir() {
  return path.resolve(process.cwd(), env("DIZZY_CONVERSATION_DIR", "runtime/conversations"));
}

export function deletionLogPath() {
  return path.resolve(process.cwd(), env("DIZZY_CLIENT_CONTINUITY_DELETION_LOG", "runtime/client_continuity_deletions.jsonl"));
}

export function exportRevocationLogPath() {
  return path.resolve(process.cwd(), env("DIZZY_CLIENT_CONTINUITY_EXPORT_REVOCATION_LOG", "runtime/client_continuity_export_revocations.jsonl"));
}

export function clientContinuityExpiryMs() {
  const days = Number(env("DIZZY_CLIENT_CONTINUITY_EXPIRY_DAYS", "7"));
  const safeDays = Number.isFinite(days) && days > 0 ? days : 7;
  return Math.floor(safeDays * 24 * 60 * 60 * 1000);
}

export function buildClientConversationKey({ client_id, service_id } = {}) {
  const clientId = normalizeConversationKeyPart(client_id, "");
  const serviceId = normalizeConversationKeyPart(service_id, "");
  if (!clientId || !serviceId) return "";
  return `execute_client_${clientId}_${serviceId}`;
}

function resolveConversationKey(conversation_key, client_id, service_id) {
  if (conversation_key) {
    const parts = String(conversation_key).split("/");
    if (parts.length === 4 && parts[0] === "execute" && parts[1] === "client") {
      return buildClientConversationKey({ client_id: parts[2], service_id: parts[3] });
    }
    const backslashParts = String(conversation_key).split("\\");
    if (backslashParts.length === 4 && backslashParts[0] === "execute" && backslashParts[1] === "client") {
      return buildClientConversationKey({ client_id: backslashParts[2], service_id: backslashParts[3] });
    }
    return normalizeIdentifier(conversation_key, "");
  }
  return buildClientConversationKey({ client_id, service_id });
}

export function conversationPathForKey(conversationKey, dir = conversationDir()) {
  const key = resolveConversationKey(conversationKey, "", "");
  if (!key) return "";
  return path.resolve(dir, `${key}.jsonl`);
}

export function isClientContinuityRow(row) {
  return row
    && row.route === "/agent/execute"
    && row.trust_zone === "paid_public"
    && row.retention_scope === "conversation_only"
    && String(row.conversation_key || "").startsWith("execute_client_");
}

function removeClientContinuityRows(conversationKey, historyPath = executionHistoryPath()) {
  const rows = readJsonl(historyPath);
  const kept = [];
  let removed = 0;

  for (const row of rows) {
    if (!row.malformed && row.conversation_key === conversationKey && isClientContinuityRow(row)) {
      removed += 1;
      continue;
    }
    kept.push(row);
  }

  if (removed > 0) writeJsonl(historyPath, kept);
  return removed;
}

async function removeClientContinuityRowsLocked(conversationKey, historyPath = executionHistoryPath()) {
  await createLock(historyPath);
  try {
    return removeClientContinuityRows(conversationKey, historyPath);
  } finally {
    await releaseLock(historyPath);
  }
}

function readConversationRows(conversationKey, conversationsDir = conversationDir()) {
  const convoPath = conversationPathForKey(conversationKey, conversationsDir);
  if (!convoPath || !fs.existsSync(convoPath)) return [];
  return readJsonl(convoPath).filter((row) => !row.malformed);
}

function countJsonlLines(filePath) {
  try {
    if (!fs.existsSync(filePath)) return 0;
    const text = fs.readFileSync(filePath, "utf8").trim();
    return text ? text.split(/\r?\n/).length : 0;
  } catch {
    return 0;
  }
}

export function listClientConversationFiles(conversationsDir = conversationDir()) {
  if (!fs.existsSync(conversationsDir)) return [];
  return fs.readdirSync(conversationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^execute_client_[a-z0-9_-]+\.jsonl$/.test(entry.name))
    .map((entry) => {
      const filePath = path.resolve(conversationsDir, entry.name);
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch (err) {
        if (err.code === "ENOENT") return null;
        throw err;
      }
      return {
        conversation_key: entry.name.replace(/\.jsonl$/, ""),
        filePath,
        path: safeRelative(filePath),
        size_bytes: stat.size,
        line_count: countJsonlLines(filePath),
        modified_at: new Date(stat.mtimeMs).toISOString(),
        mtimeMs: stat.mtimeMs,
      };
    })
    .filter(Boolean);
}

function latestHistoryByConversationKey(historyPath = executionHistoryPath()) {
  const out = new Map();
  for (const row of readJsonl(historyPath)) {
    if (row.malformed || !isClientContinuityRow(row)) continue;
    const key = String(row.conversation_key || "");
    const t = Date.parse(row.t || "");
    const existing = out.get(key) || { rows: 0, last_seen_ms: 0, last_row: null };
    existing.rows += 1;
    if (Number.isFinite(t) && t >= existing.last_seen_ms) {
      existing.last_seen_ms = t;
      existing.last_row = row;
    } else if (!existing.last_row) {
      existing.last_row = row;
    }
    out.set(key, existing);
  }
  return out;
}

function continuityExpirySummary({ file, history, expiryMs, nowMs }) {
  const basisMs = history?.last_seen_ms || file?.mtimeMs || 0;
  if (!basisMs) {
    return {
      basis: "unknown",
      expires_at: null,
      expired: false,
      remaining_ms: null,
      remaining_hours: null,
    };
  }

  const remainingMs = basisMs + expiryMs - nowMs;
  return {
    basis: history?.last_seen_ms ? "history_last_seen" : "file_mtime",
    expires_at: new Date(basisMs + expiryMs).toISOString(),
    expired: remainingMs <= 0,
    remaining_ms: remainingMs,
    remaining_hours: Math.max(0, Math.floor(remainingMs / 3600000)),
  };
}

export function buildContinuityReport({ nowMs = Date.now() } = {}) {
  const files = new Map(listClientConversationFiles().map((file) => [file.conversation_key, file]));
  const history = latestHistoryByConversationKey();
  const expiryMs = clientContinuityExpiryMs();
  const keys = [...new Set([...files.keys(), ...history.keys()])].sort();
  const records = keys.map((key) => {
    const file = files.get(key) || null;
    const h = history.get(key) || null;
    const row = h?.last_row || {};
    return {
      conversation_key: key,
      client_id: row.client_id || null,
      service_id: row.service_id || null,
      ownership_source: row.client_id || row.service_id ? "execution_history" : "unresolved",
      file: file ? {
        exists: true,
        path: file.path,
        size_bytes: file.size_bytes,
        line_count: file.line_count,
        modified_at: file.modified_at,
      } : { exists: false },
      history: {
        rows: h?.rows || 0,
        last_seen_at: h?.last_seen_ms ? new Date(h.last_seen_ms).toISOString() : null,
      },
      expiry: continuityExpirySummary({ file, history: h, expiryMs, nowMs }),
    };
  });

  return {
    ok: true,
    schema_version: "dizzy.operator_continuity.list.v1",
    generated_at: new Date(nowMs).toISOString(),
    history_path: safeRelative(executionHistoryPath()),
    conversation_dir: safeRelative(conversationDir()),
    deletion_log_path: safeRelative(deletionLogPath()),
    expiry_days: Math.floor(expiryMs / 86400000),
    counts: {
      records: records.length,
      with_files: records.filter((record) => record.file.exists).length,
      with_history: records.filter((record) => record.history.rows > 0).length,
      expired: records.filter((record) => record.expiry.expired).length,
    },
    records,
  };
}

function isSensitiveExportKey(key) {
  const lower = String(key || "").toLowerCase();
  return lower === "authorization"
    || lower === "cookie"
    || lower === "credential"
    || lower === "credentials"
    || lower === "password"
    || lower === "passwd"
    || lower === "secret"
    || lower === "token"
    || lower === "api_key"
    || lower === "apikey"
    || lower.endsWith("authorization")
    || lower.endsWith("cookie")
    || lower.endsWith("credential")
    || lower.endsWith("credentials")
    || lower.endsWith("password")
    || lower.endsWith("passwd")
    || lower.endsWith("secret")
    || lower.endsWith("token")
    || lower.endsWith("apikey")
    || lower.endsWith("_api_key")
    || lower.endsWith("-api-key");
}

const HIGH_ENTROPY_PATTERNS = [
  /[a-z0-9\/\+]{32,}/i, // Base64, etc.
  /[a-f0-9]{32,}/i, // Hex
  /eyJ[a-z0-9\._-]+/i, // JWT
  /(?:sk|pk)_(?:live|test)_[a-z0-9]{24,}/i, // Stripe-like keys
  /xox(?:a|b|p|o|s|r)-[0-9]{12}-[0-9]{12,}-[0-9a-z]{24,}/i, // Slack tokens
];

const PROMPT_INJECTION_EXPORT_REDACTION = "[REDACTED_PROMPT_INJECTION]";

function isPotentiallySensitive(value) {
  if (typeof value !== "string" || value.length < 32) return false;
  // Use a copy of the regex to avoid state issues with /g flag if ever added
  for (const pattern of HIGH_ENTROPY_PATTERNS) {
    if (new RegExp(pattern).test(value)) return true;
  }
  return false;
}

function scrubExportValue(value, key = "", depth = 0) {
  if (value == null) return { value, did_redact: false };
  if (isSensitiveExportKey(key)) return { value: `[REDACTED_SENSITIVE_KEY:${key}]`, did_redact: true };
  if (depth > 12) return { value: "[REDACTED_DEPTH]", did_redact: true };

  if (typeof value === "string") {
    let out = redactSecretMaterial(value);
    let did_redact = out !== value;
    if (isPotentiallySensitive(out)) return { value: `[REDACTED_HIGH_ENTROPY_CONTENT]`, did_redact: true };
    if (sanitizeUntrustedInput(out).flagged) {
      out = PROMPT_INJECTION_EXPORT_REDACTION;
      did_redact = true;
    }
    return { value: out, did_redact };
  }

  if (typeof value === "number" || typeof value === "boolean") return { value, did_redact: false };

  if (Array.isArray(value)) {
    let did_redact = false;
    const array = value.map((item) => {
      const result = scrubExportValue(item, "", depth + 1);
      if (result.did_redact) did_redact = true;
      return result.value;
    });
    return { value: array, did_redact };
  }

  if (typeof value !== "object") return { value: String(value), did_redact: false };

  const out = {};
  let did_redact = false;
  for (const [childKey, childValue] of Object.entries(value)) {
    const result = scrubExportValue(childValue, childKey, depth + 1);
    if (result.did_redact) did_redact = true;
    out[childKey] = result.value;
  }
  return { value: out, did_redact };
}

export function exportClientContinuity({
  client_id,
  service_id,
  conversation_key,
  historyPath = executionHistoryPath(),
  conversationsDir = conversationDir(),
} = {}) {
  const conversationKey = resolveConversationKey(conversation_key, client_id, service_id);
  if (!conversationKey) {
    return { ok: false, error: "client_id and service_id, or conversation_key, are required" };
  }

  const historyRows = readJsonl(historyPath)
    .filter((row) => !row.malformed && row.conversation_key === conversationKey && isClientContinuityRow(row));
  const conversationRows = readConversationRows(conversationKey, conversationsDir);

  const exportFsm = createExportVerifyStateMachine({
    exportId: `cont_export_${conversationKey}_${Date.now()}`,
  });
  const exportedAt = new Date().toISOString();
  const basePayload = scrubExportValue({
    ok: true,
    schema_version: "dizzy.client_continuity.export.v1",
    exported_at: exportedAt,
    conversation_key: conversationKey,
    scope: "client_continuity",
    format: "json",
    redaction: {
      excludes: [
        "private_self memory",
        "repo retrieval context",
        "credentials",
        "authorization headers",
        "cookies",
        "deleted continuity records",
      ],
    },
    counts: {
      history_rows: historyRows.length,
      conversation_rows: conversationRows.length,
    },
    history: historyRows,
    conversation: conversationRows,
  }).value;
  const exportSha256 = crypto
    .createHash("sha256")
    .update(canonicalStableJson(basePayload), "utf8")
    .digest("hex");
  const transitionReceipt = exportFsm.transition(EXPORT_VERIFY_STATES.EXPORTED, {
    actor: "client_continuity",
    reason: "client_continuity_snapshot_exported",
    metadata: { conversation_key: conversationKey, export_sha256: exportSha256 },
    now: exportedAt,
  });
  return {
    ...basePayload,
    workflow_state: exportFsm.state,
    export_sha256: exportSha256,
    export_transition_receipt: transitionReceipt,
  };
}

const EXPORT_ENVELOPE_META_KEYS = new Set([
  "workflow_state",
  "export_sha256",
  "export_transition_receipt",
  "verification_receipt",
  "verified",
  "checksum_verified",
  "expected_sha256",
  "computed_sha256",
]);

function inspectSnapshotDepthAndProto(value, maxDepth = 20, depth = 0) {
  if (depth > maxDepth) return { ok: false, error: "PAYLOAD_MAX_DEPTH_EXCEEDED" };
  if (!value || typeof value !== "object") return { ok: true };
  if (Array.isArray(value)) {
    for (const item of value) {
      const check = inspectSnapshotDepthAndProto(item, maxDepth, depth + 1);
      if (!check.ok) return check;
    }
    return { ok: true };
  }
  for (const key of Object.keys(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return { ok: false, error: "PROTOTYPE_POLLUTION_REJECTED" };
    }
    const check = inspectSnapshotDepthAndProto(value[key], maxDepth, depth + 1);
    if (!check.ok) return check;
  }
  return { ok: true };
}

function stableReceiptJson(value) {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => stableReceiptJson(item)).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableReceiptJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function verifyExportTransitionReceipt(receipt, { expectedSha256, conversationKey }) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  if (receipt.workflow !== "export_verify") return false;
  if (receipt.to_state !== EXPORT_VERIFY_STATES.EXPORTED) return false;
  if (String(receipt.metadata?.export_sha256 || "").toLowerCase() !== expectedSha256) return false;
  if (String(receipt.metadata?.conversation_key || "").trim() !== conversationKey) return false;
  const declaredHash = String(receipt.receipt_sha256 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(declaredHash)) return false;
  const { receipt_sha256: _ignored, ...unsigned } = receipt;
  const recomputed = sha256HexLower(stableReceiptJson(unsigned));
  const a = Buffer.from(declaredHash, "hex");
  const b = Buffer.from(recomputed, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function isExportDigestRevoked(exportSha256, revocationLogPath = exportRevocationLogPath()) {
  const normalized = String(exportSha256 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    return { revoked: false, corrupt: false, record: null };
  }
  const effectivePath = revocationLogPath || exportRevocationLogPath();
  if (!effectivePath) {
    return { revoked: true, corrupt: true, record: null, error: "EXPORT_REVOCATION_LOG_UNCONFIGURED" };
  }
  if (!fs.existsSync(effectivePath)) {
    return { revoked: false, corrupt: false, record: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(effectivePath, "utf8");
  } catch {
    return { revoked: true, corrupt: true, record: null, error: "EXPORT_REVOCATION_LOG_UNREADABLE" };
  }
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  let matchedRecord = null;
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { revoked: true, corrupt: true, record: null, error: "EXPORT_REVOCATION_LOG_CORRUPT" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { revoked: true, corrupt: true, record: null, error: "EXPORT_REVOCATION_LOG_CORRUPT" };
    }
    if (!matchedRecord && String(parsed.export_sha256 || "").trim().toLowerCase() === normalized) {
      matchedRecord = parsed;
    }
  }
  if (matchedRecord) {
    return { revoked: true, corrupt: false, record: matchedRecord };
  }
  return { revoked: false, corrupt: false, record: null };
}

export async function revokeClientContinuityExport({
  export_sha256,
  conversation_key = "",
  reason = "operator_revoked",
  actor = "operator_dashboard",
  revocationLogPath = exportRevocationLogPath(),
  now = null,
} = {}) {
  const normalizedDigest = String(export_sha256 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedDigest)) {
    return {
      ok: false,
      revoked: false,
      error: "INVALID_EXPORT_SHA256",
      message: "export_sha256 must be a valid 64-character lowercase SHA-256 hex digest.",
    };
  }
  const effectivePath = revocationLogPath || exportRevocationLogPath();
  await createLock(effectivePath);
  try {
    const existing = isExportDigestRevoked(normalizedDigest, effectivePath);
    if (existing.corrupt) {
      return {
        ok: false,
        revoked: false,
        error: existing.error || "EXPORT_REVOCATION_LOG_CORRUPT",
        message: "Export revocation ledger is corrupt; refusing to append until inspected.",
      };
    }
    if (existing.revoked && existing.record) {
      return {
        ok: true,
        revoked: true,
        already_revoked: true,
        workflow_state: EXPORT_VERIFY_STATES.REVOKED,
        export_sha256: normalizedDigest,
        conversation_key: existing.record.conversation_key || (typeof conversation_key === "string" ? conversation_key.trim() : "") || null,
        reason: existing.record.reason || (typeof reason === "string" ? reason.trim() : "") || "operator_revoked",
        revoked_at: existing.record.revoked_at,
        revocation_receipt: existing.record.revocation_receipt || null,
      };
    }

    const revokedAt = (now ? (typeof now === "function" ? now() : new Date(now)) : new Date()).toISOString();
    const safeConversationKey = typeof conversation_key === "string" ? conversation_key.trim() : "";
    const safeReason = (typeof reason === "string" ? reason.trim() : "").slice(0, 240) || "operator_revoked";
    const fsm = createExportVerifyStateMachine({
      exportId: `cont_revoke_${normalizedDigest.slice(0, 12)}_${Date.now()}`,
      initialState: EXPORT_VERIFY_STATES.EXPORTED,
    });
    const revocationReceipt = fsm.transition(EXPORT_VERIFY_STATES.REVOKED, {
      actor,
      reason: safeReason,
      metadata: {
        export_sha256: normalizedDigest,
        conversation_key: safeConversationKey || null,
      },
      now: revokedAt,
    });

    const record = {
      schema_version: "dizzy.client_continuity_export_revocation.v1",
      export_sha256: normalizedDigest,
      conversation_key: safeConversationKey || null,
      reason: safeReason,
      actor: String(actor || "operator_dashboard"),
      workflow_state: fsm.state,
      revoked_at: revokedAt,
      revocation_receipt: revocationReceipt,
    };
    if (!fs.existsSync(effectivePath)) {
      writeJsonl(effectivePath, [record]);
    } else {
      fs.mkdirSync(path.dirname(effectivePath), { recursive: true });
      fs.appendFileSync(effectivePath, `${JSON.stringify(record)}\n`, "utf8");
    }

    return {
      ok: true,
      revoked: true,
      already_revoked: false,
      workflow_state: fsm.state,
      export_sha256: normalizedDigest,
      conversation_key: record.conversation_key,
      reason: safeReason,
      revoked_at: revokedAt,
      revocation_receipt: revocationReceipt,
    };
  } finally {
    await releaseLock(effectivePath);
  }
}

export function verifyClientContinuityExport(snapshot, {
  actor = "operator_verifier",
  now = null,
  revocationLogPath = exportRevocationLogPath(),
} = {}) {
  const verifiedAt = (now ? (typeof now === "function" ? now() : new Date(now)) : new Date()).toISOString();
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return {
      ok: false,
      verified: false,
      workflow_state: EXPORT_VERIFY_STATES.VERIFICATION_FAILED,
      error: "INVALID_EXPORT_SNAPSHOT",
      message: "Snapshot must be a JSON object.",
    };
  }
  const structuralCheck = inspectSnapshotDepthAndProto(snapshot, 20);
  if (!structuralCheck.ok) {
    return {
      ok: false,
      verified: false,
      workflow_state: EXPORT_VERIFY_STATES.VERIFICATION_FAILED,
      error: structuralCheck.error,
      message: structuralCheck.error === "PAYLOAD_MAX_DEPTH_EXCEEDED"
        ? "Snapshot nesting exceeds maximum safe verification depth."
        : "Snapshot contains forbidden prototype keys.",
    };
  }

  const conversationKey = String(snapshot.conversation_key || "").trim();
  const exportId = `cont_verify_${conversationKey || "unknown"}_${Date.now()}`;
  const hasExplicitState = typeof snapshot.workflow_state === "string" && snapshot.workflow_state.trim().length > 0;
  const declaredState = hasExplicitState ? snapshot.workflow_state.trim().toLowerCase() : "";

  // Fail closed on terminal revoked snapshots without allowing verification
  if (declaredState === EXPORT_VERIFY_STATES.REVOKED) {
    return {
      ok: false,
      verified: false,
      workflow_state: EXPORT_VERIFY_STATES.REVOKED,
      conversation_key: conversationKey || null,
      error: "EXPORT_REVOKED",
      message: "Export snapshot is revoked and cannot be verified.",
    };
  }

  // Respect export_verify FSM: verification_failed cannot transition directly to verified without re-export
  if (declaredState === EXPORT_VERIFY_STATES.VERIFICATION_FAILED) {
    return {
      ok: false,
      verified: false,
      workflow_state: EXPORT_VERIFY_STATES.VERIFICATION_FAILED,
      conversation_key: conversationKey || null,
      error: "EXPORT_VERIFICATION_FAILED_REQUIRES_REEXPORT",
      message: "Snapshot is in verification_failed state and must be re-exported before verification.",
    };
  }

  const fsm = createExportVerifyStateMachine({
    exportId,
    initialState: EXPORT_VERIFY_STATES.EXPORTED,
  });

  const failVerification = (code, message, extras = {}) => {
    const receipt = fsm.transition(EXPORT_VERIFY_STATES.VERIFICATION_FAILED, {
      actor,
      reason: code,
      metadata: {
        conversation_key: conversationKey || null,
        expected_sha256: extras.expected_sha256 || null,
        computed_sha256: extras.computed_sha256 || null,
      },
      now: verifiedAt,
    });
    return {
      ok: false,
      verified: false,
      workflow_state: fsm.state,
      conversation_key: conversationKey || null,
      schema_version: snapshot.schema_version || null,
      expected_sha256: extras.expected_sha256 || null,
      computed_sha256: extras.computed_sha256 || null,
      error: code,
      message,
      verification_receipt: receipt,
    };
  };

  if (declaredState === EXPORT_VERIFY_STATES.DRAFT) {
    return failVerification(
      "EXPORT_NOT_FINALIZED",
      "Draft snapshot has not completed export sealing and cannot be verified."
    );
  }
  if (
    declaredState !== EXPORT_VERIFY_STATES.EXPORTED
    && declaredState !== EXPORT_VERIFY_STATES.VERIFIED
  ) {
    return failVerification(
      "INVALID_EXPORT_WORKFLOW_STATE",
      `Unsupported or missing snapshot workflow_state: '${declaredState || "(missing)"}'.`
    );
  }

  if (snapshot.schema_version !== "dizzy.client_continuity.export.v1") {
    return failVerification(
      "UNSUPPORTED_EXPORT_SCHEMA",
      `Expected schema_version 'dizzy.client_continuity.export.v1', got '${String(snapshot.schema_version || "")}'.`
    );
  }

  const expectedSha256 = String(snapshot.export_sha256 || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
    return failVerification(
      "MISSING_OR_INVALID_EXPORT_SHA256",
      "Snapshot is missing a valid 64-character lowercase SHA-256 export_sha256 digest."
    );
  }

  // Fail closed against durable revocation ledger even if caller replays an older snapshot with workflow_state="exported"
  const revocationCheck = isExportDigestRevoked(expectedSha256, revocationLogPath);
  if (revocationCheck.revoked) {
    return {
      ok: false,
      verified: false,
      workflow_state: EXPORT_VERIFY_STATES.REVOKED,
      conversation_key: conversationKey || revocationCheck.record?.conversation_key || null,
      expected_sha256: expectedSha256,
      error: revocationCheck.corrupt ? (revocationCheck.error || "EXPORT_REVOCATION_LOG_CORRUPT") : "EXPORT_REVOKED",
      message: revocationCheck.corrupt
        ? "Export revocation ledger is unreadable or corrupt; failing closed."
        : "Export digest has been permanently revoked in the operator revocation ledger.",
      ...(revocationCheck.record ? { revocation_record: revocationCheck.record } : {}),
    };
  }

  if (snapshot.export_transition_receipt !== undefined) {
    const receiptOk = verifyExportTransitionReceipt(snapshot.export_transition_receipt, {
      expectedSha256,
      conversationKey,
    });
    if (!receiptOk) {
      return failVerification(
        "FORGED_EXPORT_TRANSITION_RECEIPT",
        "export_transition_receipt is invalid, mismatched, or fails SHA-256 integrity verification.",
        { expected_sha256: expectedSha256 }
      );
    }
  }

  const basePayload = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if (EXPORT_ENVELOPE_META_KEYS.has(key)) continue;
    basePayload[key] = value;
  }

  const computedSha256 = crypto
    .createHash("sha256")
    .update(canonicalStableJson(basePayload), "utf8")
    .digest("hex");

  const expectedBuf = Buffer.from(expectedSha256, "hex");
  const computedBuf = Buffer.from(computedSha256, "hex");
  const digestMatch = expectedBuf.length === computedBuf.length
    && crypto.timingSafeEqual(expectedBuf, computedBuf);

  if (!digestMatch) {
    return failVerification(
      "EXPORT_DIGEST_MISMATCH",
      "Computed SHA-256 digest does not match export_sha256; snapshot content was modified or corrupted.",
      { expected_sha256: expectedSha256, computed_sha256: computedSha256 }
    );
  }

  const verificationReceipt = fsm.transition(EXPORT_VERIFY_STATES.VERIFIED, {
    actor,
    reason: "client_continuity_export_sha256_verified",
    metadata: {
      conversation_key: conversationKey || null,
      export_sha256: computedSha256,
    },
    now: verifiedAt,
  });

  return {
    ok: true,
    verified: true,
    checksum_verified: true,
    workflow_state: fsm.state,
    conversation_key: conversationKey || null,
    schema_version: snapshot.schema_version,
    expected_sha256: expectedSha256,
    computed_sha256: computedSha256,
    export_sha256: computedSha256,
    verification_receipt: verificationReceipt,
  };
}

function addStrings(target, values) {
  const list = Array.isArray(values) ? values : [values];
  for (const value of list) {
    const item = String(value || "").trim();
    if (item) target.add(item);
  }
}

function countStrings(values) {
  const list = Array.isArray(values) ? values : [values];
  return list.map((value) => String(value || "").trim()).filter(Boolean).length;
}

function addFilteredItems(target, values) {
  if (!Array.isArray(values)) return;
  for (const value of values) {
    const pathValue = String(value?.path || value?.id || "").trim();
    const reason = String(value?.reason || "").trim();
    if (!pathValue || !reason) continue;
    const details = String(value?.details || "").trim();
    target.set(`${pathValue}\u0000${reason}\u0000${details}`, {
      path: pathValue,
      reason,
      details,
    });
  }
}

function addSkillManifests(target, values) {
  if (!Array.isArray(values)) return;
  for (const value of values) {
    const name = String(value?.name || "").trim();
    if (!name) continue;
    target.set(name, {
      name,
      version: String(value?.version || "").trim(),
      provides: String(value?.provides || "").trim(),
      required_tools: Array.isArray(value?.required_tools) ? value.required_tools.map(String).map((item) => item.trim()).filter(Boolean) : [],
      permissions: String(value?.permissions || "").trim(),
      external_services: String(value?.external_services || "").trim(),
      validation_path: String(value?.validation_path || "").trim(),
      rollback_path: String(value?.rollback_path || "").trim(),
      receipt_fields: Array.isArray(value?.receipt_fields) ? value.receipt_fields.map(String).map((item) => item.trim()).filter(Boolean) : [],
    });
  }
}

// Operator-local inspection payload. Do not reuse for client-facing exports without a narrower redaction contract.
export function buildContinuityAudit({
  client_id,
  service_id,
  conversation_key,
  historyPath = executionHistoryPath(),
  conversationsDir = conversationDir(),
  deletionPath = deletionLogPath(),
} = {}) {
  const conversationKey = resolveConversationKey(conversation_key, client_id, service_id);
  if (!conversationKey) {
    return { ok: false, error: "client_id and service_id, or conversation_key, are required" };
  }

  const exported = exportClientContinuity({
    conversation_key: conversationKey,
    historyPath,
    conversationsDir,
  });
  if (!exported.ok) return exported;

  const rawHistoryRows = readJsonl(historyPath);
  const malformedHistoryRows = rawHistoryRows.filter((row) => row?.malformed).length;
  const conversationPath = conversationPathForKey(conversationKey, conversationsDir);
  const rawConversationRows = conversationPath && fs.existsSync(conversationPath) ? readJsonl(conversationPath) : [];
  const malformedConversationRows = rawConversationRows.filter((row) => row?.malformed).length;
  const deletionRows = readJsonl(deletionPath)
    .filter((row) => !row.malformed && row.conversation_key === conversationKey);
  const historyRows = Array.isArray(exported.history) ? exported.history : [];
  const conversationRows = Array.isArray(exported.conversation) ? exported.conversation : [];
  const trustZones = new Set();
  const retentionScopes = new Set();
  const continuityModes = new Set();
  const blockedContext = new Set();
  const retrievedFiles = new Set();
  const trajectoryIds = new Set();
  const filteredFiles = new Map();
  const loadedSkills = new Set();
  const skillManifests = new Map();
  const filteredScopes = new Set();
  const anomalies = [];
  let durableMemoryAllowed = false;
  let repoRetrievalAllowed = false;
  let privateMemoryAccess = false;

  if (malformedHistoryRows > 0) {
    anomalies.push({
      kind: "history_file_has_malformed_rows",
      source: "execution_history",
      count: malformedHistoryRows,
      severity: "warning",
    });
  }
  if (malformedConversationRows > 0) {
    anomalies.push({
      kind: "conversation_file_has_malformed_rows",
      source: "conversation_file",
      count: malformedConversationRows,
      severity: "warning",
    });
  }

  for (const [index, row] of historyRows.entries()) {
    const receipt = row?.capability_receipt && typeof row.capability_receipt === "object" ? row.capability_receipt : {};
    const retrievalAudit = receipt?.retrieval_audit && typeof receipt.retrieval_audit === "object" ? receipt.retrieval_audit : {};
    const boundaryCrossing = receipt?.boundary_crossing && typeof receipt.boundary_crossing === "object" ? receipt.boundary_crossing : {};
    const skills = receipt?.skills && typeof receipt.skills === "object" ? receipt.skills : {};
    const rowHasReceipt = Object.keys(receipt).length > 0;

    if (!rowHasReceipt) {
      anomalies.push({
        kind: "missing_capability_receipt",
        source: `history[${index}]`,
        count: 1,
        severity: "warning",
      });
    }

    addStrings(trustZones, [row?.trust_zone, receipt.trust_zone]);
    addStrings(retentionScopes, [row?.retention_scope, receipt.retention_scope, boundaryCrossing.retention_scope]);
    addStrings(continuityModes, [row?.continuity_mode, receipt.continuity_mode]);
    addStrings(blockedContext, row?.blocked_context);
    addStrings(blockedContext, receipt.blocked_context);
    addStrings(blockedContext, boundaryCrossing.blocked_context);
    addStrings(retrievedFiles, row?.retrieved_files);
    addStrings(retrievedFiles, receipt.retrieved_files);
    addStrings(retrievedFiles, retrievalAudit.rag?.files);
    addStrings(retrievedFiles, retrievalAudit.memory_graph?.files);
    addStrings(trajectoryIds, retrievalAudit.trajectories?.ids);
    addFilteredItems(filteredFiles, retrievalAudit.rag?.filtered);
    addStrings(filteredScopes, retrievalAudit.rag?.filtered_scope);
    addStrings(loadedSkills, skills.loaded);
    addSkillManifests(skillManifests, skills.manifests);

    const rowDurableMemoryAllowed = Boolean(row?.durable_memory_allowed || receipt.durable_memory_allowed);
    const rowRepoRetrievalAllowed = Boolean(row?.repo_retrieval_allowed || receipt.repo_retrieval_allowed || retrievalAudit.allowed);
    const reportedRetrievalCount = countStrings(row?.retrieved_files)
      + countStrings(receipt.retrieved_files)
      + countStrings(retrievalAudit.rag?.files)
      + countStrings(retrievalAudit.memory_graph?.files)
      + countStrings(retrievalAudit.trajectories?.ids);
    if (!rowRepoRetrievalAllowed && reportedRetrievalCount > 0) {
      anomalies.push({
        kind: "retrieval_reported_while_repo_retrieval_blocked",
        source: `history[${index}].capability_receipt`,
        count: reportedRetrievalCount,
        severity: "warning",
      });
    }

    durableMemoryAllowed = durableMemoryAllowed || rowDurableMemoryAllowed;
    repoRetrievalAllowed = repoRetrievalAllowed || rowRepoRetrievalAllowed;
    privateMemoryAccess = privateMemoryAccess || Boolean(receipt.private_memory_access);
  }

  const hasHistory = historyRows.length > 0;
  const hasConvoFile = Boolean(conversationPath && fs.existsSync(conversationPath));

  // Keep lifecycle/integrity separate from retrieval preconditions.
  let recordState = "ok";
  if (!hasHistory && !hasConvoFile) {
    recordState = deletionRows.length > 0 ? "deleted" : "failed";
  } else if (hasConvoFile && !hasHistory) {
    recordState = "review_anomalies";
    anomalies.push({
      kind: "orphan_conversation_file",
      source: "conversation_file",
      count: 1,
      severity: "warning",
    });
  } else if (hasHistory && !hasConvoFile) {
    recordState = "review_anomalies";
    anomalies.push({
      kind: "orphan_history_rows",
      source: "execution_history",
      count: 1,
      severity: "warning",
    });
  } else if (anomalies.length > 0) {
    recordState = "review_anomalies";
  }

  const trustZoneList = [...trustZones].sort();
  const allZonesBlockRetrieval = trustZoneList.length > 0
    && trustZoneList.every((z) => z === "outside_contact" || z === "paid_public");
  let retrievalStatus = "not_reported";
  if (repoRetrievalAllowed) {
    retrievalStatus = retrievedFiles.size > 0 ? "reported" : "allowed_no_reported_files";
  } else if (allZonesBlockRetrieval && retrievedFiles.size === 0) {
    retrievalStatus = "skipped_precondition";
  } else if (allZonesBlockRetrieval && retrievedFiles.size > 0) {
    retrievalStatus = "contradictory_receipt_claims";
  } else if (retrievedFiles.size > 0) {
    retrievalStatus = "reported_while_blocked";
  } else if (trustZoneList.length > 0) {
    retrievalStatus = "blocked";
  }

  const latestDeletion = deletionRows.at(-1) || null;
  return scrubExportValue({
    ok: true,
    schema_version: "dizzy.client_continuity.audit.v1",
    generated_at: new Date().toISOString(),
    conversation_key: conversationKey,
    audit_basis: "best_effort_reconstruction_from_local_logs_and_receipts",
    proof_limit: "not_tamper_proof_or_cryptographic",
    certainty: anomalies.length ? "partial_reconstruction_with_anomalies" : "best_effort_no_detected_anomalies",
    record_state: recordState,
    source: {
      history_path: safeRelative(historyPath),
      conversation_path: conversationPath ? safeRelative(conversationPath) : null,
      conversation_file_exists: Boolean(conversationPath && fs.existsSync(conversationPath)),
    },
    provenance: {
      history_rows: "valid client continuity rows from execution history",
      conversation_rows: "valid JSONL rows from the scoped conversation file",
      boundary: "execution history fields plus persisted capability receipt claims",
      retrieval: "persisted capability receipt claims, not live re-retrieval",
      skills: "persisted capability receipt claims",
      revocation: "local deletion log rows for this conversation key",
    },
    counts: {
      history_rows: historyRows.length,
      conversation_rows: conversationRows.length,
      malformed_history_rows: malformedHistoryRows,
      malformed_conversation_rows: malformedConversationRows,
      trust_zones: trustZones.size,
      blocked_context: blockedContext.size,
      retrieved_files: retrievedFiles.size,
      trajectory_ids: trajectoryIds.size,
      filtered_files: filteredFiles.size,
      loaded_skills: loadedSkills.size,
      skill_manifests: skillManifests.size,
      deletion_events: deletionRows.length,
      anomalies: anomalies.length,
    },
    boundary: {
      trust_zones: trustZoneList,
      continuity_modes: [...continuityModes].sort(),
      retention_scopes: [...retentionScopes].sort(),
      durable_memory_allowed: durableMemoryAllowed,
      repo_retrieval_allowed: repoRetrievalAllowed,
      private_memory_access: privateMemoryAccess,
      blocked_context: [...blockedContext].sort(),
    },
    retrieval: {
      status: retrievalStatus,
      retrieved_files: [...retrievedFiles].sort(),
      trajectory_ids: [...trajectoryIds].sort(),
      filtered_scope: [...filteredScopes].sort(),
      filtered_files: [...filteredFiles.values()].sort((a, b) => {
        if (a.path !== b.path) return a.path < b.path ? -1 : 1;
        if (a.reason !== b.reason) return a.reason < b.reason ? -1 : 1;
        return a.details < b.details ? -1 : a.details > b.details ? 1 : 0;
      }),
    },
    skills: {
      loaded: [...loadedSkills].sort(),
      manifests: [...skillManifests.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    },
    conversation: {
      rows: conversationRows.length,
      roles: [...new Set(conversationRows.map((row) => String(row?.role || "").trim()).filter(Boolean))].sort(),
    },
    revocation: {
      deletion_log_path: safeRelative(deletionPath),
      deletion_events: deletionRows,
      latest_deleted_at: latestDeletion?.t || null,
      delete_command: `node scripts/operator_continuity.mjs delete ${conversationKey}`,
    },
    integrity: {
      status: recordState,
      anomalies,
    },
  }).value;
}

export async function deleteClientContinuity({
  client_id,
  service_id,
  conversation_key,
  reason = "operator_delete",
  now = new Date(),
  historyPath = executionHistoryPath(),
  conversationsDir = conversationDir(),
  deletionPath = deletionLogPath(),
} = {}) {
  const conversationKey = resolveConversationKey(conversation_key, client_id, service_id);
  if (!conversationKey) {
    return { ok: false, error: "client_id and service_id, or conversation_key, are required" };
  }

  const convoPath = conversationPathForKey(conversationKey, conversationsDir);
  const hadConversationFile = Boolean(convoPath && fs.existsSync(convoPath));
  if (hadConversationFile) fs.rmSync(convoPath, { force: true });

  const removedHistoryRows = await removeClientContinuityRowsLocked(conversationKey, historyPath);
  const deleted = hadConversationFile || removedHistoryRows > 0;
  const isExpiryReason = String(reason || "").startsWith("expired");
  const continuityFsm = createClientContinuityStateMachine({
    conversationKey,
    initialState: deleted ? CLIENT_CONTINUITY_STATES.REUSED_SCOPED_CONTEXT : CLIENT_CONTINUITY_STATES.CLEAN_START,
    now: () => now,
  });
  const targetState = isExpiryReason
    ? CLIENT_CONTINUITY_STATES.PRUNED_EXPIRED
    : CLIENT_CONTINUITY_STATES.DELETED_BY_OPERATOR;
  const transitionReceipt = continuityFsm.transition(targetState, {
    actor: isExpiryReason ? "continuity_ttl_pruner" : "operator",
    reason: String(reason || "operator_delete"),
    metadata: {
      conversation_key: conversationKey,
      deleted,
      removed_conversation_file: hadConversationFile,
      removed_history_rows: removedHistoryRows,
    },
  });
  const row = {
    t: now.toISOString(),
    reason,
    conversation_key: conversationKey,
    workflow_state: continuityFsm.state,
    transition_receipt_sha256: transitionReceipt.receipt_sha256,
    removed_conversation_file: hadConversationFile,
    removed_history_rows: removedHistoryRows,
  };
  if (deleted) await appendJsonl(deletionPath, row);

  return {
    ok: true,
    deleted,
    conversation_key: conversationKey,
    workflow_state: continuityFsm.state,
    transition_receipt: transitionReceipt,
    removed_conversation_file: hadConversationFile,
    removed_history_rows: removedHistoryRows,
    deletion_log_path: safeRelative(deletionPath),
  };
}

export async function pruneExpiredClientContinuity({
  nowMs = Date.now(),
  historyPath = executionHistoryPath(),
  conversationsDir = conversationDir(),
  deletionPath = deletionLogPath(),
  expiryMs = clientContinuityExpiryMs(),
  automationReceiptPath = path.resolve(process.cwd(), env("DIZZY_AUTOMATION_RECEIPT_PATH", "runtime/automation_receipts.jsonl")),
} = {}) {
  const rows = readJsonl(historyPath);
  const lastSeen = new Map();

  for (const row of rows) {
    if (row.malformed || !isClientContinuityRow(row)) continue;
    const t = Date.parse(row.t || "");
    if (!Number.isFinite(t)) continue;
    const key = String(row.conversation_key || "");
    lastSeen.set(key, Math.max(lastSeen.get(key) || 0, t));
  }

  const expired = [];
  for (const [conversationKey, lastSeenMs] of lastSeen.entries()) {
    if (nowMs - lastSeenMs > expiryMs) expired.push(conversationKey);
  }

  const orphaned = [];
  for (const file of listClientConversationFiles(conversationsDir)) {
    if (lastSeen.has(file.conversation_key)) continue;
    if (nowMs - file.mtimeMs > expiryMs) orphaned.push(file.conversation_key);
  }

  const deleted = [];
  for (const conversationKey of [...new Set([...expired, ...orphaned])].sort()) {
    const result = await deleteClientContinuity({
      conversation_key: conversationKey,
      reason: lastSeen.has(conversationKey) ? "expired" : "expired_orphan",
      now: new Date(nowMs),
      historyPath,
      conversationsDir,
      deletionPath,
    });
    if (result.deleted) deleted.push(result);
  }

  if (deleted.length > 0) {
    logAutomationReceipt({
      action: "prune_expired_client_continuity",
      reason: `Deleted ${deleted.length} expired client continuity record(s) older than ${Math.floor(expiryMs / 86400000)} day(s).`,
      veto_command: "Increase DIZZY_CLIENT_CONTINUITY_EXPIRY_DAYS or disable scheduled pruning before the next run.",
      filePath: automationReceiptPath,
      now: new Date(nowMs),
    });
  }

  return {
    ok: true,
    checked: lastSeen.size,
    expired: expired.length,
    orphaned: orphaned.length,
    deleted: deleted.length,
    deleted_conversation_keys: deleted.map((item) => item.conversation_key),
  };
}

/**
 * Deterministic policy deciding whether a multi-turn conversation may reuse stored context
 * or MUST start clean (`start_clean`) to prevent cross-zone bleed, policy drift, or poison carryover.
 */
export function evaluateConversationReusePolicy({
  trustZone = "paid_public",
  continuityMode = "ephemeral",
  previousTrustZone = null,
  previousPolicyHash = null,
  currentPolicyHash = null,
  injectionDetected = false,
  lastActivityMs = null,
  nowMs = Date.now(),
  expiryMs = clientContinuityExpiryMs(),
} = {}) {
  const zoneRank = {
    private_self: 3,
    trusted_collaborator: 2,
    paid_public: 1,
    outside_contact: 0,
  };

  if (!Object.prototype.hasOwnProperty.call(zoneRank, trustZone)) {
    return { allow_reuse: false, action: "start_clean", workflow_state: CLIENT_CONTINUITY_STATES.CLEAN_START, reason_code: "unknown_trust_zone" };
  }
  if (injectionDetected) {
    return { allow_reuse: false, action: "start_clean", workflow_state: CLIENT_CONTINUITY_STATES.CLEAN_START, reason_code: "injection_taint_reset" };
  }
  if (trustZone === "outside_contact") {
    return { allow_reuse: false, action: "start_clean", workflow_state: CLIENT_CONTINUITY_STATES.CLEAN_START, reason_code: "outside_contact_always_fresh" };
  }
  if (trustZone === "paid_public" && continuityMode !== "client") {
    return { allow_reuse: false, action: "start_clean", workflow_state: CLIENT_CONTINUITY_STATES.CLEAN_START, reason_code: "paid_public_ephemeral_default" };
  }
  if (
    previousTrustZone
    && Object.prototype.hasOwnProperty.call(zoneRank, previousTrustZone)
    && zoneRank[trustZone] < zoneRank[previousTrustZone]
  ) {
    return { allow_reuse: false, action: "start_clean", workflow_state: CLIENT_CONTINUITY_STATES.CLEAN_START, reason_code: "trust_zone_downgrade_reset" };
  }
  if (previousPolicyHash && currentPolicyHash && previousPolicyHash !== currentPolicyHash) {
    return { allow_reuse: false, action: "start_clean", workflow_state: CLIENT_CONTINUITY_STATES.CLEAN_START, reason_code: "prompt_or_policy_hash_changed" };
  }
  if (
    lastActivityMs !== null
    && lastActivityMs !== undefined
    && Number.isFinite(Number(lastActivityMs))
    && nowMs - Number(lastActivityMs) > expiryMs
  ) {
    return { allow_reuse: false, action: "start_clean", workflow_state: CLIENT_CONTINUITY_STATES.CLEAN_START, reason_code: "inactivity_ttl_expired" };
  }

  return {
    allow_reuse: true,
    action: "reuse_context",
    workflow_state: CLIENT_CONTINUITY_STATES.REUSED_SCOPED_CONTEXT,
    reason_code: "scoped_continuity_permitted",
  };
}
