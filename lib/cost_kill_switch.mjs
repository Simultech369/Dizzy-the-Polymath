/**
 * Light Cost Kill-Switch Middleware
 *
 * Implements deterministic expenditure bounding and fail-closed circuit breaking:
 * - Exact integer micro-USD BigInt arithmetic (MICRO_USD_SCALE = 1_000_000n)
 * - Synchronous reserveSpend / settleReservation / cancelReservation locks eliminating
 *   concurrent Promise.all TOCTOU overspend races
 * - Tracks per-request, per-session (LRU-bounded), and rolling hourly USD expenditure
 * - Trips breaker to TRIPPED state when limits are breached
 * - Emits cryptographic CostKillSwitchReceipts with depth/cycle-safe canonical JSON
 *
 * Schemas:
 * - dizzy.cost_kill_switch.v1
 * - dizzy.cost_kill_switch_receipt.v1
 *
 * Authority: Machine-enforced financial circuit breaker.
 */

import crypto from "node:crypto";

export const COST_KILL_SWITCH_SCHEMA = "dizzy.cost_kill_switch.v1";
export const COST_KILL_SWITCH_RECEIPT_SCHEMA = "dizzy.cost_kill_switch_receipt.v1";
export const MICRO_USD_SCALE = 1_000_000n;

export const DEFAULT_COST_LIMITS = Object.freeze({
  maxCostPerRequestUsd: 0.10,     // Hard cap for any single inference call
  maxCostPerSessionUsd: 1.00,     // Hard cap for an agent execution session
  maxCostPerHourUsd: 5.00,        // Rolling 1-hour expenditure cap
});

const MAX_STABLE_JSON_DEPTH = 32;
const DEFAULT_MAX_SESSIONS = 2000;

export function stableJson(value, depth = 0, seen = new WeakSet()) {
  if (depth > MAX_STABLE_JSON_DEPTH) return '"[MaxDepth]"';
  if (value === null || value === undefined) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "function" || typeof value === "symbol") return JSON.stringify(String(value));
  if (typeof value !== "object") return JSON.stringify(value);
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableJson(item, depth + 1, seen)).join(",")}]`;
    }
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key], depth + 1, seen)}`)
      .join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function sha256Hex(value) {
  const text = typeof value === "string" ? value : stableJson(value);
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function atomicToMicroUsd(atomicAmount, decimals = 6) {
  if (typeof atomicAmount !== "bigint" || atomicAmount < 0n) {
    throw new Error("atomicAmount must be a non-negative BigInt.");
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error("decimals must be an integer between 0 and 36.");
  }
  if (atomicAmount === 0n) return 0n;
  if (decimals <= 6) {
    return atomicAmount * 10n ** BigInt(6 - decimals);
  }
  const scale = 10n ** BigInt(decimals - 6);
  return (atomicAmount + scale - 1n) / scale;
}

export function parseUsdToMicros(raw, fieldName = "costUsd") {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new Error(`${fieldName} must be a non-negative finite number.`);
    }
    return BigInt(Math.round(raw * 1_000_000));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+(?:\.\d{1,12})?$/.test(trimmed)) {
      throw new Error(`${fieldName} must be a valid non-negative decimal USD string.`);
    }
    const [wholePart, fracPart = ""] = trimmed.split(".");
    const padded = (fracPart + "000000").slice(0, 6);
    const roundUp = fracPart.length > 6 && Number(fracPart[6]) >= 5 ? 1n : 0n;
    return BigInt(wholePart) * MICRO_USD_SCALE + BigInt(padded) + roundUp;
  }
  throw new Error(`${fieldName} must be a non-negative finite USD number or decimal string.`);
}

function parseExplicitMicros(raw, fieldName = "costMicros") {
  if (typeof raw !== "bigint" || raw < 0n) {
    throw new Error(`${fieldName} must be a non-negative BigInt.`);
  }
  return raw;
}

export function microsToUsdNumber(micros) {
  return Number(micros) / 1_000_000;
}

function isoNow(now) {
  const value = typeof now === "function" ? now() : now;
  return value instanceof Date ? value.toISOString() : new Date(value || Date.now()).toISOString();
}

export class CostKillSwitch {
  constructor(opts = {}) {
    this.maxCostPerRequestMicros = parseUsdToMicros(
      opts.maxCostPerRequestUsd !== undefined ? opts.maxCostPerRequestUsd : DEFAULT_COST_LIMITS.maxCostPerRequestUsd,
      "maxCostPerRequestUsd"
    );
    this.maxCostPerSessionMicros = parseUsdToMicros(
      opts.maxCostPerSessionUsd !== undefined ? opts.maxCostPerSessionUsd : DEFAULT_COST_LIMITS.maxCostPerSessionUsd,
      "maxCostPerSessionUsd"
    );
    this.maxCostPerHourMicros = parseUsdToMicros(
      opts.maxCostPerHourUsd !== undefined ? opts.maxCostPerHourUsd : DEFAULT_COST_LIMITS.maxCostPerHourUsd,
      "maxCostPerHourUsd"
    );
    this.maxCostPerRequestUsd = microsToUsdNumber(this.maxCostPerRequestMicros);
    this.maxCostPerSessionUsd = microsToUsdNumber(this.maxCostPerSessionMicros);
    this.maxCostPerHourUsd = microsToUsdNumber(this.maxCostPerHourMicros);
    this.maxSessions = Math.max(16, Number(opts.maxSessions) || DEFAULT_MAX_SESSIONS);
    this.now = opts.now || (() => new Date());

    this.state = "ACTIVE"; // "ACTIVE" | "TRIPPED"
    this.tripReason = null;
    this.trippedAt = null;

    this.totalCostMicros = 0n;
    this.totalCostUsd = 0;
    this.sessionCostsMicros = new Map(); // sessionId -> BigInt (insertion-ordered LRU)
    this.sessionCosts = new Map();       // mirrored USD number view for backward compatibility
    this.hourlyRecords = [];             // array of { timestampMs, costMicros, costUsd }
    this.reservations = new Map();       // reservationId -> { sessionId, reservedMicros, timestampMs }
    this.totalExecutions = 0;
  }

  _setSessionMicros(sessionId, micros) {
    if (this.sessionCostsMicros.has(sessionId)) {
      this.sessionCostsMicros.delete(sessionId);
      this.sessionCosts.delete(sessionId);
    }
    this.sessionCostsMicros.set(sessionId, micros);
    this.sessionCosts.set(sessionId, microsToUsdNumber(micros));
    while (this.sessionCostsMicros.size > this.maxSessions) {
      const oldest = this.sessionCostsMicros.keys().next().value;
      if (oldest === undefined) break;
      this.sessionCostsMicros.delete(oldest);
      this.sessionCosts.delete(oldest);
    }
  }

  _pruneHourlyRecords(nowMs) {
    const oneHourAgo = nowMs - 3600 * 1000;
    this.hourlyRecords = this.hourlyRecords.filter((r) => r.timestampMs > oneHourAgo);
  }

  _getRollingHourlyMicros(nowMs) {
    this._pruneHourlyRecords(nowMs);
    let sum = 0n;
    for (const r of this.hourlyRecords) sum += r.costMicros;
    return sum;
  }

  _getRollingHourlyCost(nowMs) {
    return microsToUsdNumber(this._getRollingHourlyMicros(nowMs));
  }

  _getInFlightMicros(sessionId = null) {
    let sum = 0n;
    for (const r of this.reservations.values()) {
      if (sessionId === null || r.sessionId === sessionId) {
        sum += r.reservedMicros;
      }
    }
    return sum;
  }

  _evaluatePreflight(
    { estimatedCostUsd = 0, estimatedCostMicros = undefined, sessionId = "default_session", now = null } = {},
    { reserve = false } = {}
  ) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();

    let estMicros;
    try {
      estMicros = estimatedCostMicros !== undefined
        ? parseExplicitMicros(estimatedCostMicros, "estimatedCostMicros")
        : parseUsdToMicros(estimatedCostUsd ?? 0, "estimatedCostUsd");
    } catch (err) {
      const receipt = this._buildReceipt({
        status: "BLOCKED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason: `invalid_estimated_cost: ${err.message}`,
        estimatedCostUsd: 0,
        sessionId,
        now: timestamp,
      });
      return {
        allowed: false,
        state: this.state,
        reason: `invalid_estimated_cost: ${err.message}`,
        receipt,
        reservationId: null,
      };
    }

    const est = microsToUsdNumber(estMicros);

    // If already tripped, fail closed immediately
    if (this.state === "TRIPPED") {
      const receipt = this._buildReceipt({
        status: "BLOCKED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason: `circuit_already_tripped: ${this.tripReason}`,
        estimatedCostUsd: est,
        sessionId,
        now: timestamp,
      });
      return {
        allowed: false,
        state: "TRIPPED",
        reason: this.tripReason,
        receipt,
        reservationId: null,
      };
    }

    // 1. Single-request ceiling check
    if (estMicros > this.maxCostPerRequestMicros) {
      this._trip(
        "request_cost_limit_exceeded",
        `Estimated cost ($${est.toFixed(4)}) exceeds per-request limit ($${this.maxCostPerRequestUsd.toFixed(4)})`,
        nowMs
      );
      const receipt = this._buildReceipt({
        status: "TRIPPED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason: this.tripReason,
        estimatedCostUsd: est,
        sessionId,
        now: timestamp,
      });
      return { allowed: false, state: "TRIPPED", reason: this.tripReason, receipt, reservationId: null };
    }

    // 2. Session ceiling check (committed + in-flight reservations)
    const currentSessionMicros = (this.sessionCostsMicros.get(sessionId) || 0n) + this._getInFlightMicros(sessionId);
    if (currentSessionMicros + estMicros > this.maxCostPerSessionMicros) {
      const projectedUsd = microsToUsdNumber(currentSessionMicros + estMicros);
      this._trip(
        "session_cost_limit_exceeded",
        `Projected session cost ($${projectedUsd.toFixed(4)}) exceeds session limit ($${this.maxCostPerSessionUsd.toFixed(4)})`,
        nowMs
      );
      const receipt = this._buildReceipt({
        status: "TRIPPED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason: this.tripReason,
        estimatedCostUsd: est,
        sessionId,
        now: timestamp,
      });
      return { allowed: false, state: "TRIPPED", reason: this.tripReason, receipt, reservationId: null };
    }

    // 3. Rolling hourly ceiling check (committed + in-flight reservations)
    const rollingHourlyMicros = this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null);
    if (rollingHourlyMicros + estMicros > this.maxCostPerHourMicros) {
      const projectedHourlyUsd = microsToUsdNumber(rollingHourlyMicros + estMicros);
      this._trip(
        "hourly_cost_limit_exceeded",
        `Projected hourly cost ($${projectedHourlyUsd.toFixed(4)}) exceeds hourly limit ($${this.maxCostPerHourUsd.toFixed(4)})`,
        nowMs
      );
      const receipt = this._buildReceipt({
        status: "TRIPPED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason: this.tripReason,
        estimatedCostUsd: est,
        sessionId,
        now: timestamp,
      });
      return { allowed: false, state: "TRIPPED", reason: this.tripReason, receipt, reservationId: null };
    }

    let reservationId = null;
    if (reserve) {
      reservationId = `res_${crypto.randomUUID().slice(0, 12)}`;
      this.reservations.set(reservationId, {
        sessionId,
        reservedMicros: estMicros,
        timestampMs: nowMs,
      });
    }

    const postSessionMicros = (this.sessionCostsMicros.get(sessionId) || 0n) + this._getInFlightMicros(sessionId);
    const postHourlyMicros = this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null);
    const sessionRemMicros = this.maxCostPerSessionMicros > postSessionMicros
      ? (this.maxCostPerSessionMicros - postSessionMicros)
      : 0n;
    const hourlyRemMicros = this.maxCostPerHourMicros > postHourlyMicros
      ? (this.maxCostPerHourMicros - postHourlyMicros)
      : 0n;

    return {
      allowed: true,
      state: "ACTIVE",
      estimated_cost_usd: est,
      session_remaining_usd: microsToUsdNumber(sessionRemMicros),
      hourly_remaining_usd: microsToUsdNumber(hourlyRemMicros),
      reservationId,
    };
  }

  checkPreflight(opts = {}) {
    return this._evaluatePreflight(opts, { reserve: false });
  }

  reserveSpend(opts = {}) {
    return this._evaluatePreflight(opts, { reserve: true });
  }

  cancelReservation(reservationId) {
    return this.reservations.delete(reservationId);
  }

  settleReservation(reservationId, { actualCostUsd = undefined, actualCostMicros = undefined, promptTokens = 0, completionTokens = 0, now = null } = {}) {
    const entry = this.reservations.get(reservationId);
    if (!entry) {
      throw new Error(`Unknown or already-settled reservation '${reservationId}'.`);
    }
    const settledMicros = actualCostMicros !== undefined
      ? parseExplicitMicros(actualCostMicros, "actualCostMicros")
      : actualCostUsd !== undefined
        ? parseUsdToMicros(actualCostUsd, "actualCostUsd")
        : entry.reservedMicros;
    this.reservations.delete(reservationId);
    return this._commitSpendMicros({
      costMicros: settledMicros,
      sessionId: entry.sessionId,
      promptTokens,
      completionTokens,
      now,
    });
  }

  _commitSpendMicros({ costMicros, sessionId = "default_session", promptTokens = 0, completionTokens = 0, now = null }) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();
    const cost = microsToUsdNumber(costMicros);

    this.totalCostMicros += costMicros;
    this.totalCostUsd = microsToUsdNumber(this.totalCostMicros);
    this.totalExecutions += 1;

    const currentSessionMicros = (this.sessionCostsMicros.get(sessionId) || 0n) + costMicros;
    this._setSessionMicros(sessionId, currentSessionMicros);
    const currentSessionCost = microsToUsdNumber(currentSessionMicros);

    this.hourlyRecords.push({ timestampMs: nowMs, costMicros, costUsd: cost });
    const rollingHourlyMicros = this._getRollingHourlyMicros(nowMs);
    const rollingHourly = microsToUsdNumber(rollingHourlyMicros);

    let status = "RECORDED";
    if (this.state !== "TRIPPED") {
      if (currentSessionMicros > this.maxCostPerSessionMicros) {
        this._trip(
          "session_cost_limit_breached",
          `Session cost ($${currentSessionCost.toFixed(4)}) breached limit ($${this.maxCostPerSessionUsd.toFixed(4)})`,
          nowMs
        );
        status = "TRIPPED";
      } else if (rollingHourlyMicros > this.maxCostPerHourMicros) {
        this._trip(
          "hourly_cost_limit_breached",
          `Rolling hourly cost ($${rollingHourly.toFixed(4)}) breached limit ($${this.maxCostPerHourUsd.toFixed(4)})`,
          nowMs
        );
        status = "TRIPPED";
      }
    }

    const receipt = this._buildReceipt({
      status,
      action: "record_execution_cost",
      reason: this.tripReason || "cost_recorded_within_limits",
      actualCostUsd: cost,
      actualCostMicros: costMicros,
      sessionId,
      promptTokens,
      completionTokens,
      now: timestamp,
    });

    return {
      status,
      circuit_state: this.state,
      cost_recorded_usd: cost,
      cost_recorded_micro_usd: costMicros.toString(),
      session_total_usd: currentSessionCost,
      hourly_total_usd: rollingHourly,
      receipt,
    };
  }

  recordExecutionCost({ actualCostUsd = 0, actualCostMicros = undefined, sessionId = "default_session", promptTokens = 0, completionTokens = 0, now = null } = {}) {
    const costMicros = actualCostMicros !== undefined
      ? parseExplicitMicros(actualCostMicros, "actualCostMicros")
      : parseUsdToMicros(Math.max(0, Number(actualCostUsd) || 0), "actualCostUsd");
    return this._commitSpendMicros({
      costMicros,
      sessionId,
      promptTokens,
      completionTokens,
      now,
    });
  }

  _trip(reasonCode, message, nowMs) {
    this.state = "TRIPPED";
    this.tripReason = `${reasonCode}: ${message}`;
    this.trippedAt = new Date(nowMs).toISOString();
  }

  reset({ authorizationKey, sessionId = null, now = null } = {}) {
    if (!authorizationKey || String(authorizationKey).length < 16) {
      throw new Error("Resetting cost kill-switch requires a valid operator authorizationKey (min 16 chars)");
    }
    const timestamp = isoNow(now || this.now);

    this.state = "ACTIVE";
    this.tripReason = null;
    this.trippedAt = null;

    if (sessionId) {
      this.sessionCostsMicros.delete(sessionId);
      this.sessionCosts.delete(sessionId);
      for (const [resId, resEntry] of this.reservations.entries()) {
        if (resEntry.sessionId === sessionId) this.reservations.delete(resId);
      }
    } else {
      this.sessionCostsMicros.clear();
      this.sessionCosts.clear();
      this.hourlyRecords = [];
      this.reservations.clear();
    }

    return this._buildReceipt({
      status: "RESET",
      action: "operator_reset",
      reason: "Cost kill-switch successfully reset by authorized operator",
      sessionId: sessionId || "all_sessions",
      now: timestamp,
    });
  }

  _buildReceipt({
    status,
    action,
    reason,
    estimatedCostUsd = 0,
    actualCostUsd = 0,
    actualCostMicros = null,
    sessionId = "",
    promptTokens = 0,
    completionTokens = 0,
    now = null,
  }) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();
    const sessionMicros = (this.sessionCostsMicros.get(sessionId) || 0n) + this._getInFlightMicros(sessionId);
    const hourlyMicros = this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null);

    const payload = {
      schema_version: COST_KILL_SWITCH_RECEIPT_SCHEMA,
      timestamp,
      status,
      action,
      circuit_state: this.state,
      trip_reason: this.tripReason,
      session_id: sessionId,
      metrics: {
        estimated_cost_usd: estimatedCostUsd,
        actual_cost_usd: actualCostUsd,
        actual_cost_micro_usd: actualCostMicros !== null ? actualCostMicros.toString() : parseUsdToMicros(actualCostUsd || 0).toString(),
        session_total_usd: microsToUsdNumber(sessionMicros),
        rolling_hourly_usd: microsToUsdNumber(hourlyMicros),
        lifetime_total_usd: microsToUsdNumber(this.totalCostMicros),
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
      },
      limits: {
        max_cost_per_request_usd: this.maxCostPerRequestUsd,
        max_cost_per_session_usd: this.maxCostPerSessionUsd,
        max_cost_per_hour_usd: this.maxCostPerHourUsd,
      },
      reason,
    };

    const digest = sha256Hex(stableJson(payload));
    return Object.freeze({
      ...payload,
      receipt_sha256: digest,
      evidence_sha256: digest,
    });
  }

  getState({ now = null } = {}) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();
    const hourlyMicros = this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null);

    return {
      schema_version: COST_KILL_SWITCH_SCHEMA,
      state: this.state,
      trip_reason: this.tripReason,
      tripped_at: this.trippedAt,
      lifetime_cost_usd: microsToUsdNumber(this.totalCostMicros),
      lifetime_cost_micro_usd: this.totalCostMicros.toString(),
      rolling_hourly_usd: microsToUsdNumber(hourlyMicros),
      in_flight_reservations_count: this.reservations.size,
      total_executions: this.totalExecutions,
      active_sessions_count: this.sessionCostsMicros.size,
      limits: {
        max_cost_per_request_usd: this.maxCostPerRequestUsd,
        max_cost_per_session_usd: this.maxCostPerSessionUsd,
        max_cost_per_hour_usd: this.maxCostPerHourUsd,
      },
    };
  }

  getBudgetTelemetry({ sessionId = "default_session", warningRatio = 0.8, now = null } = {}) {
    const timestamp = isoNow(now || this.now);
    const nowMs = new Date(timestamp).getTime();
    const sessionUsed = microsToUsdNumber((this.sessionCostsMicros.get(sessionId) || 0n) + this._getInFlightMicros(sessionId));
    const hourlyUsed = microsToUsdNumber(this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null));
    const sessionRatio = this.maxCostPerSessionUsd > 0 ? sessionUsed / this.maxCostPerSessionUsd : 0;
    const hourlyRatio = this.maxCostPerHourUsd > 0 ? hourlyUsed / this.maxCostPerHourUsd : 0;
    const alerts = [];

    if (sessionRatio >= warningRatio && this.state !== "TRIPPED") {
      alerts.push({
        scope: "session",
        utilization_ratio: Math.round(sessionRatio * 1000) / 1000,
        message: `Session spend ($${sessionUsed.toFixed(4)}) reached ${Math.round(sessionRatio * 100)}% of $${this.maxCostPerSessionUsd.toFixed(2)} cap.`,
      });
    }
    if (hourlyRatio >= warningRatio && this.state !== "TRIPPED") {
      alerts.push({
        scope: "hourly",
        utilization_ratio: Math.round(hourlyRatio * 1000) / 1000,
        message: `Rolling hourly spend ($${hourlyUsed.toFixed(4)}) reached ${Math.round(hourlyRatio * 100)}% of $${this.maxCostPerHourUsd.toFixed(2)} cap.`,
      });
    }

    return {
      ...this.getState({ now: timestamp }),
      session_id: sessionId,
      session_used_usd: Math.round(sessionUsed * 1e6) / 1e6,
      session_utilization_ratio: Math.round(sessionRatio * 1000) / 1000,
      hourly_utilization_ratio: Math.round(hourlyRatio * 1000) / 1000,
      alerts,
    };
  }
}
