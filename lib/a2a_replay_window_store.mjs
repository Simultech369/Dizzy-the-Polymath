/**
 * Persistent A2A Replay-Nonce Window Store.
 *
 * Persists seen A2A HTTP ingress nonces ("ingress") and signed envelope nonces
 * ("envelope") across daemon restarts using built-in `node:sqlite` (WAL mode)
 * with automatic durable JSONL fallback when `node:sqlite` is unavailable.
 *
 * Only SHA-256 digests of keys are persisted on disk (no raw nonces or sender
 * strings written in plaintext). Capacity exhaustion fails closed.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

import { durableAppendJsonl } from "./durable_write_policy.mjs";

export const A2A_REPLAY_WINDOW_SCHEMA = "dizzy.a2a_replay_window.v1";

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 10_000;
const JSONL_COMPACT_MIN_STALE_LINES = 64;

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

function sha256HexLower(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

function normalizeNamespace(namespace) {
  const clean = String(namespace || "default").trim().toLowerCase();
  if (!/^[a-z0-9_.:-]{1,64}$/.test(clean)) {
    throw new Error(`Invalid replay window namespace: '${namespace}'`);
  }
  return clean;
}

function normalizePositiveInt(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function resolveTimestampMs(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

export class A2AReplayWindowStore {
  constructor({
    dbPath = "runtime/a2a/replay_window.sqlite",
    jsonlPath = null,
    backend = "auto",
    defaultTtlMs = DEFAULT_TTL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    nowMs = () => Date.now(),
  } = {}) {
    this.defaultTtlMs = normalizePositiveInt(defaultTtlMs, DEFAULT_TTL_MS);
    this.maxEntries = normalizePositiveInt(maxEntries, DEFAULT_MAX_ENTRIES);
    this.nowMs = typeof nowMs === "function" ? nowMs : () => Date.now();
    this.closed = false;

    const requestedBackend = String(backend || "auto").trim().toLowerCase();
    const DatabaseSync = requestedBackend === "jsonl" ? null : loadDatabaseSync();

    if (requestedBackend === "sqlite" && !DatabaseSync) {
      throw new Error("A2AReplayWindowStore backend='sqlite' requested, but node:sqlite is unavailable");
    }

    if (DatabaseSync && requestedBackend !== "jsonl") {
      this.backend = "sqlite";
      this.storePath = path.resolve(process.cwd(), String(dbPath || "runtime/a2a/replay_window.sqlite"));
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      this._db = new DatabaseSync(this.storePath);
      this._db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS a2a_replay_nonces (
          namespace TEXT NOT NULL,
          nonce_hash TEXT NOT NULL,
          seen_at_ms INTEGER NOT NULL,
          signed_timestamp_ms INTEGER NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          PRIMARY KEY (namespace, nonce_hash)
        );
        CREATE INDEX IF NOT EXISTS idx_a2a_replay_nonces_expires
          ON a2a_replay_nonces (expires_at_ms);
      `);
      this._stmtPrune = this._db.prepare("DELETE FROM a2a_replay_nonces WHERE expires_at_ms < ?");
      this._stmtHas = this._db.prepare(
        "SELECT expires_at_ms FROM a2a_replay_nonces WHERE namespace = ? AND nonce_hash = ? AND expires_at_ms >= ?"
      );
      this._stmtCountAll = this._db.prepare("SELECT COUNT(*) AS cnt FROM a2a_replay_nonces WHERE expires_at_ms >= ?");
      this._stmtCountNs = this._db.prepare(
        "SELECT COUNT(*) AS cnt FROM a2a_replay_nonces WHERE namespace = ? AND expires_at_ms >= ?"
      );
      this._stmtInsert = this._db.prepare(
        "INSERT OR IGNORE INTO a2a_replay_nonces (namespace, nonce_hash, seen_at_ms, signed_timestamp_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?)"
      );
      this.prune(this.nowMs());
    } else {
      this.backend = "jsonl";
      const fallbackPath = jsonlPath
        || (String(dbPath || "").endsWith(".jsonl")
          ? String(dbPath)
          : `${String(dbPath || "runtime/a2a/replay_window").replace(/\.sqlite$/i, "")}.jsonl`);
      this.storePath = path.resolve(process.cwd(), fallbackPath);
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      this._db = null;
      this._entries = new Map(); // `${ns}:${hash}` -> { namespace, nonce_hash, seen_at_ms, signed_timestamp_ms, expires_at_ms }
      this._staleLines = 0;
      this._hydrateJsonl();
    }
  }

  _assertOpen() {
    if (this.closed) {
      throw new Error("A2AReplayWindowStore is closed");
    }
  }

  _hydrateJsonl() {
    if (!fs.existsSync(this.storePath)) return;
    const now = this.nowMs();
    const lines = fs.readFileSync(this.storePath, "utf8").split(/\r?\n/).filter(Boolean);
    let staleCount = 0;
    for (const line of lines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        staleCount += 1;
        continue;
      }
      if (!row || typeof row !== "object") {
        staleCount += 1;
        continue;
      }
      const ns = String(row.namespace || "").trim();
      const hash = String(row.nonce_hash || "").trim();
      const expiresAt = Number(row.expires_at_ms);
      if (!ns || !/^[a-f0-9]{64}$/.test(hash) || !Number.isFinite(expiresAt) || expiresAt < now) {
        staleCount += 1;
        continue;
      }
      const mapKey = `${ns}:${hash}`;
      if (!this._entries.has(mapKey)) {
        this._entries.set(mapKey, {
          namespace: ns,
          nonce_hash: hash,
          seen_at_ms: Number(row.seen_at_ms) || now,
          signed_timestamp_ms: Number(row.signed_timestamp_ms) || now,
          expires_at_ms: expiresAt,
        });
      }
    }
    this._staleLines = staleCount;
    if (this._staleLines >= JSONL_COMPACT_MIN_STALE_LINES) {
      this.compact(now);
    }
  }

  compact(now = null) {
    this._assertOpen();
    const safeNow = resolveTimestampMs(now, this.nowMs());
    if (this.backend !== "jsonl") {
      return this.prune(safeNow);
    }
    let pruned = 0;
    for (const [k, row] of this._entries.entries()) {
      if (row.expires_at_ms < safeNow) {
        this._entries.delete(k);
        pruned += 1;
      }
    }
    const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    const body = Array.from(this._entries.values())
      .map((row) => JSON.stringify(row))
      .join("\n");
    const payload = body ? `${body}\n` : "";
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    let fd = null;
    try {
      fd = fs.openSync(tmpPath, "w");
      fs.writeSync(fd, payload, 0, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmpPath, this.storePath);
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
    this._staleLines = 0;
    return { pruned };
  }

  prune(now = null) {
    this._assertOpen();
    const safeNow = resolveTimestampMs(now, this.nowMs());
    if (this.backend === "sqlite") {
      const res = this._stmtPrune.run(safeNow);
      return { pruned: Number(res?.changes || 0) };
    }
    let pruned = 0;
    for (const [k, row] of this._entries.entries()) {
      if (row.expires_at_ms < safeNow) {
        this._entries.delete(k);
        pruned += 1;
      }
    }
    this._staleLines += pruned;
    if (this._staleLines >= JSONL_COMPACT_MIN_STALE_LINES) {
      this.compact(safeNow);
    }
    return { pruned };
  }

  has(namespace, rawKey, now = null) {
    this._assertOpen();
    const ns = normalizeNamespace(namespace);
    const keyStr = String(rawKey ?? "").trim();
    if (!keyStr) return false;
    const safeNow = resolveTimestampMs(now, this.nowMs());
    const hash = sha256HexLower(`${ns}:${keyStr}`);

    this.prune(safeNow);
    if (this.backend === "sqlite") {
      const row = this._stmtHas.get(ns, hash, safeNow);
      return Boolean(row);
    }
    const entry = this._entries.get(`${ns}:${hash}`);
    return Boolean(entry && entry.expires_at_ms >= safeNow);
  }

  count(namespace = null, now = null) {
    this._assertOpen();
    const safeNow = resolveTimestampMs(now, this.nowMs());
    this.prune(safeNow);
    if (this.backend === "sqlite") {
      if (namespace) {
        const ns = normalizeNamespace(namespace);
        return Number(this._stmtCountNs.get(ns, safeNow)?.cnt || 0);
      }
      return Number(this._stmtCountAll.get(safeNow)?.cnt || 0);
    }
    if (!namespace) return this._entries.size;
    const ns = normalizeNamespace(namespace);
    let total = 0;
    for (const row of this._entries.values()) {
      if (row.namespace === ns) total += 1;
    }
    return total;
  }

  remember(namespace, rawKey, { ttlMs = null, signedTimestampMs = null, now = null } = {}) {
    this._assertOpen();
    const ns = normalizeNamespace(namespace);
    const keyStr = String(rawKey ?? "").trim();
    if (!keyStr) {
      throw new Error("A2AReplayWindowStore.remember requires a non-empty key");
    }
    const safeNow = resolveTimestampMs(now, this.nowMs());
    const effectiveTtl = normalizePositiveInt(ttlMs, this.defaultTtlMs);
    const safeSignedTs = resolveTimestampMs(signedTimestampMs, safeNow);
    const expiresAtMs = Math.max(safeNow, safeSignedTs) + effectiveTtl;
    const hash = sha256HexLower(`${ns}:${keyStr}`);

    this.prune(safeNow);

    if (this.backend === "sqlite") {
      const existing = this._stmtHas.get(ns, hash, safeNow);
      if (existing) {
        return { ok: false, replayed: true, expires_at_ms: Number(existing.expires_at_ms) };
      }
      const activeTotal = Number(this._stmtCountAll.get(safeNow)?.cnt || 0);
      if (activeTotal >= this.maxEntries) {
        throw new Error("Nonce cache exhausted with unexpired entries");
      }
      const res = this._stmtInsert.run(ns, hash, safeNow, safeSignedTs, expiresAtMs);
      if (Number(res?.changes || 0) === 0) {
        return { ok: false, replayed: true, expires_at_ms: expiresAtMs };
      }
      return { ok: true, replayed: false, expires_at_ms: expiresAtMs };
    }

    const mapKey = `${ns}:${hash}`;
    const existing = this._entries.get(mapKey);
    if (existing && existing.expires_at_ms >= safeNow) {
      return { ok: false, replayed: true, expires_at_ms: existing.expires_at_ms };
    }
    if (this._entries.size >= this.maxEntries) {
      throw new Error("Nonce cache exhausted with unexpired entries");
    }
    const row = {
      namespace: ns,
      nonce_hash: hash,
      seen_at_ms: safeNow,
      signed_timestamp_ms: safeSignedTs,
      expires_at_ms: expiresAtMs,
    };
    durableAppendJsonl(this.storePath, row);
    this._entries.set(mapKey, row);
    return { ok: true, replayed: false, expires_at_ms: expiresAtMs };
  }

  getStats(now = null) {
    const safeNow = resolveTimestampMs(now, this.nowMs());
    const activeTotal = this.closed ? 0 : this.count(null, safeNow);
    const ingressCount = this.closed ? 0 : this.count("ingress", safeNow);
    const envelopeCount = this.closed ? 0 : this.count("envelope", safeNow);
    return {
      schema_version: A2A_REPLAY_WINDOW_SCHEMA,
      backend: this.backend,
      persistent: true,
      closed: this.closed,
      active_entries: activeTotal,
      ingress_entries: ingressCount,
      envelope_entries: envelopeCount,
      max_entries: this.maxEntries,
      default_ttl_ms: this.defaultTtlMs,
    };
  }

  asIngressNonceCache() {
    const store = this;
    return {
      has(nonce, now = store.nowMs()) {
        return store.has("ingress", nonce, now);
      },
      remember(nonce, opts = {}) {
        return store.remember("ingress", nonce, opts);
      },
      prune(now = store.nowMs()) {
        return store.prune(now);
      },
      get size() {
        return store.count("ingress");
      },
    };
  }

  asEnvelopeSeenNonces({ ttlMs = null } = {}) {
    const store = this;
    const defaultEnvelopeTtl = ttlMs ? normalizePositiveInt(ttlMs, store.defaultTtlMs) : store.defaultTtlMs;
    return {
      has(key, now = store.nowMs()) {
        return store.has("envelope", key, now);
      },
      add(key, opts = {}) {
        return store.remember("envelope", key, {
          ttlMs: opts?.ttlMs ?? defaultEnvelopeTtl,
          signedTimestampMs: opts?.signedTimestampMs ?? null,
          now: opts?.now ?? null,
        });
      },
      prune(now = store.nowMs()) {
        return store.prune(now);
      },
      get size() {
        return store.count("envelope");
      },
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
