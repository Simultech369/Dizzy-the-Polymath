import crypto from "node:crypto";

export const COST_KILL_SWITCH_SCHEMA = "dizzy.cost_kill_switch.v1";
export const COST_KILL_SWITCH_RECEIPT_SCHEMA = "dizzy.cost_kill_switch_receipt.v1";

export const MICRO_USD_SCALE = 1_000_000n;

export const DEFAULT_COST_LIMITS = Object.freeze({
  maxCostPerRequestUsd: 0.10,
  maxCostPerSessionUsd: 1.00,
  maxCostPerHourUsd: 5.00,
});

const MAX_STABLE_JSON_DEPTH = 32;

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

/**
 * Converts a non-negative token atomic BigInt into exact integer micro-USD BigInt
 * using ceiling division when decimals > 6 so non-zero spend never rounds down to 0n.
 */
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

/**
 * Strictly parses a non-negative USD value into exact integer micro-USD BigInt
 * (1 USD = 1_000_000n, matching 6-decimal USDC atomic units).
 * Rejects booleans, null, empty strings, NaN, Infinity, objects, BigInt (use
 * explicit `*Micros` fields instead to avoid 1,000,000x unit ambiguity), and negatives.
 */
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
  if (value instanceof Date) return value.toISOString();
  return new Date(value ?? Date.now()).toISOString();
}

/**
 * Deterministic machine-enforced financial circuit breaker for AI agents & x402 wallets.
 * Uses exact integer micro-USD BigInt arithmetic and synchronous in-flight reservations
 * so concurrent `Promise.all` calls cannot race past per-session or hourly spend caps.
 */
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
    this.now = opts.now || (() => new Date());

    this.state = "ACTIVE"; // "ACTIVE" | "TRIPPED"
    this.tripReason = null;
    this.trippedAt = null;

    this.totalCostMicros = 0n;
    this.sessionCostsMicros = new Map(); // sessionId -> BigInt
    this.hourlyRecords = []; // { timestampMs, costMicros }
    this.reservations = new Map(); // reservationId -> { sessionId, reservedMicros, timestampMs }
    this.totalExecutions = 0;
  }

  _pruneHourlyRecords(nowMs) {
    const oneHourAgo = nowMs - 3_600_000;
    this.hourlyRecords = this.hourlyRecords.filter((r) => r.timestampMs > oneHourAgo);
  }

  _getRollingHourlyMicros(nowMs) {
    this._pruneHourlyRecords(nowMs);
    let sum = 0n;
    for (const r of this.hourlyRecords) sum += r.costMicros;
    return sum;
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

  _buildReceipt({ status, action, reason, costMicros, sessionId, now }) {
    const timestamp = isoNow(now ?? this.now);
    const nowMs = Date.parse(timestamp);
    const sessionMicros = (this.sessionCostsMicros.get(sessionId) || 0n) + this._getInFlightMicros(sessionId);
    const hourlyMicros = this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null);
    const body = {
      schema_version: COST_KILL_SWITCH_RECEIPT_SCHEMA,
      timestamp,
      state: this.state,
      status,
      action,
      reason,
      session_id: sessionId,
      cost_usd: microsToUsdNumber(costMicros),
      cost_micro_usd: costMicros.toString(),
      session_spend_usd: microsToUsdNumber(sessionMicros),
      rolling_hour_spend_usd: microsToUsdNumber(hourlyMicros),
      limits: {
        max_request_usd: this.maxCostPerRequestUsd,
        max_session_usd: this.maxCostPerSessionUsd,
        max_hour_usd: this.maxCostPerHourUsd,
      },
    };
    return { ...body, evidence_sha256: sha256Hex(body) };
  }

  _evaluatePreflight(rawEstimatedCost, rawEstimatedMicros, sessionId, now, { reserve = false } = {}) {
    const timestamp = isoNow(now ?? this.now);
    const nowMs = Date.parse(timestamp);

    let estMicros;
    try {
      estMicros =
        rawEstimatedMicros !== undefined
          ? parseExplicitMicros(rawEstimatedMicros, "estimatedCostMicros")
          : parseUsdToMicros(rawEstimatedCost, "estimatedCostUsd");
    } catch (err) {
      const receipt = this._buildReceipt({
        status: "BLOCKED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason: `invalid_estimated_cost:${err.message}`,
        costMicros: 0n,
        sessionId,
        now: timestamp,
      });
      return { allowed: false, state: this.state, reason: "invalid_estimated_cost", receipt, reservationId: null };
    }

    if (this.state === "TRIPPED") {
      const reason = `circuit_already_tripped:${this.tripReason}`;
      const receipt = this._buildReceipt({
        status: "BLOCKED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason,
        costMicros: estMicros,
        sessionId,
        now: timestamp,
      });
      return { allowed: false, state: this.state, reason, receipt, reservationId: null };
    }

    const sessionCommitted = (this.sessionCostsMicros.get(sessionId) || 0n) + this._getInFlightMicros(sessionId);
    const hourlyCommitted = this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null);

    let breachReason = null;
    if (estMicros > this.maxCostPerRequestMicros) {
      breachReason = `per_request_cap_exceeded (${microsToUsdNumber(estMicros)} > ${this.maxCostPerRequestUsd})`;
    } else if (sessionCommitted + estMicros > this.maxCostPerSessionMicros) {
      breachReason = `session_cap_exceeded (${microsToUsdNumber(sessionCommitted + estMicros)} > ${this.maxCostPerSessionUsd})`;
    } else if (hourlyCommitted + estMicros > this.maxCostPerHourMicros) {
      breachReason = `hourly_cap_exceeded (${microsToUsdNumber(hourlyCommitted + estMicros)} > ${this.maxCostPerHourUsd})`;
    }

    if (breachReason) {
      this.state = "TRIPPED";
      this.tripReason = breachReason;
      this.trippedAt = timestamp;
      const receipt = this._buildReceipt({
        status: "BLOCKED",
        action: reserve ? "reserve_spend" : "preflight_check",
        reason: breachReason,
        costMicros: estMicros,
        sessionId,
        now: timestamp,
      });
      return { allowed: false, state: this.state, reason: breachReason, receipt, reservationId: null };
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

    const receipt = this._buildReceipt({
      status: "ALLOWED",
      action: reserve ? "reserve_spend" : "preflight_check",
      reason: "within_limits",
      costMicros: estMicros,
      sessionId,
      now: timestamp,
    });
    return { allowed: true, state: this.state, reason: "within_limits", receipt, reservationId };
  }

  checkPreflight({ estimatedCostUsd = 0, estimatedCostMicros = undefined, sessionId = "default_session", now = null } = {}) {
    return this._evaluatePreflight(estimatedCostUsd, estimatedCostMicros, sessionId, now, { reserve: false });
  }

  /**
   * Atomically validates limits AND reserves estimated budget in memory before async I/O,
   * eliminating concurrent Promise.all overspend races.
   */
  reserveSpend({ estimatedCostUsd = 0, estimatedCostMicros = undefined, sessionId = "default_session", now = null } = {}) {
    return this._evaluatePreflight(estimatedCostUsd, estimatedCostMicros, sessionId, now, { reserve: true });
  }

  settleReservation(reservationId, { actualCostUsd = undefined, actualCostMicros = undefined, now = null } = {}) {
    const entry = this.reservations.get(reservationId);
    if (!entry) {
      throw new Error(`Unknown or already-settled reservation '${reservationId}'.`);
    }
    this.reservations.delete(reservationId);
    const settledMicros =
      actualCostMicros !== undefined
        ? parseExplicitMicros(actualCostMicros, "actualCostMicros")
        : actualCostUsd !== undefined
          ? parseUsdToMicros(actualCostUsd, "actualCostUsd")
          : entry.reservedMicros;
    return this._commitSpendMicros(settledMicros, entry.sessionId, now);
  }

  releaseReservation(reservationId) {
    return this.reservations.delete(reservationId);
  }

  _commitSpendMicros(costMicros, sessionId, now) {
    const timestamp = isoNow(now ?? this.now);
    const nowMs = Date.parse(timestamp);

    this.totalCostMicros += costMicros;
    this.totalExecutions += 1;
    this.sessionCostsMicros.set(sessionId, (this.sessionCostsMicros.get(sessionId) || 0n) + costMicros);
    this.hourlyRecords.push({ timestampMs: nowMs, costMicros });
    this._pruneHourlyRecords(nowMs);

    const sessionSpend = (this.sessionCostsMicros.get(sessionId) || 0n) + this._getInFlightMicros(sessionId);
    const hourlySpend = this._getRollingHourlyMicros(nowMs) + this._getInFlightMicros(null);

    if (sessionSpend > this.maxCostPerSessionMicros) {
      this.state = "TRIPPED";
      this.tripReason = `session_cap_exceeded_post_spend (${microsToUsdNumber(sessionSpend)} > ${this.maxCostPerSessionUsd})`;
      this.trippedAt = timestamp;
    } else if (hourlySpend > this.maxCostPerHourMicros) {
      this.state = "TRIPPED";
      this.tripReason = `hourly_cap_exceeded_post_spend (${microsToUsdNumber(hourlySpend)} > ${this.maxCostPerHourUsd})`;
      this.trippedAt = timestamp;
    }

    return this._buildReceipt({
      status: this.state === "TRIPPED" ? "TRIPPED" : "RECORDED",
      action: "record_spend",
      reason: this.tripReason || "spend_recorded",
      costMicros,
      sessionId,
      now: timestamp,
    });
  }

  recordSpend({ actualCostUsd = 0, actualCostMicros = undefined, sessionId = "default_session", now = null } = {}) {
    const costMicros =
      actualCostMicros !== undefined
        ? parseExplicitMicros(actualCostMicros, "actualCostMicros")
        : parseUsdToMicros(actualCostUsd, "actualCostUsd");
    return this._commitSpendMicros(costMicros, sessionId, now);
  }

  reset() {
    this.state = "ACTIVE";
    this.tripReason = null;
    this.trippedAt = null;
  }

  getSnapshot(sessionId = "default_session") {
    const nowMs = Date.parse(isoNow(this.now));
    return {
      schema_version: COST_KILL_SWITCH_SCHEMA,
      state: this.state,
      trip_reason: this.tripReason,
      total_cost_usd: microsToUsdNumber(this.totalCostMicros),
      session_spend_usd: microsToUsdNumber(this.sessionCostsMicros.get(sessionId) || 0n),
      in_flight_usd: microsToUsdNumber(this._getInFlightMicros(sessionId)),
      rolling_hour_spend_usd: microsToUsdNumber(this._getRollingHourlyMicros(nowMs)),
      total_executions: this.totalExecutions,
    };
  }
}
