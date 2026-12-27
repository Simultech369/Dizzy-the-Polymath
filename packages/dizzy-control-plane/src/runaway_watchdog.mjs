import crypto from "node:crypto";
import { sha256Hex, stableJson } from "./cost_kill_switch.mjs";

export const RUNAWAY_SPIN_RECEIPT_SCHEMA = "dizzy.runaway_spin_receipt.v1";

const DEFAULT_WATCHDOG_CONFIG = Object.freeze({
  maxSteps: 25,
  maxConsecutiveIdenticalActions: 3,
  cycleDetectionWindow: 6,
  maxStagnantSteps: 4,
});

/**
 * Fail-closed watchdog detecting identical action spinning, arbitrary-period
 * cyclic thrashing (periods 2..floor(cycleDetectionWindow/2)), zero-progress
 * stagnation, and hard step ceilings.
 */
export class RunawayExecutionWatchdog {
  constructor(opts = {}) {
    this.sessionId = opts.sessionId || `watchdog_${crypto.randomUUID().slice(0, 8)}`;
    this.maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps > 0 ? opts.maxSteps : DEFAULT_WATCHDOG_CONFIG.maxSteps;
    this.maxConsecutiveIdenticalActions =
      Number.isInteger(opts.maxConsecutiveIdenticalActions) && opts.maxConsecutiveIdenticalActions > 1
        ? opts.maxConsecutiveIdenticalActions
        : DEFAULT_WATCHDOG_CONFIG.maxConsecutiveIdenticalActions;
    this.cycleDetectionWindow =
      Number.isInteger(opts.cycleDetectionWindow) && opts.cycleDetectionWindow >= 4
        ? opts.cycleDetectionWindow
        : DEFAULT_WATCHDOG_CONFIG.cycleDetectionWindow;
    this.maxStagnantSteps =
      Number.isInteger(opts.maxStagnantSteps) && opts.maxStagnantSteps > 0
        ? opts.maxStagnantSteps
        : DEFAULT_WATCHDOG_CONFIG.maxStagnantSteps;
    this.now = opts.now || (() => new Date());

    this.steps = [];
    this.status = "ACTIVE"; // "ACTIVE" | "TRIPPED"
    this.tripReason = null;
    this.lastReceipt = null;
  }

  _emitReceipt(reason) {
    const rawNow = this.now();
    const timestamp = (rawNow instanceof Date ? rawNow : new Date(rawNow ?? Date.now())).toISOString();
    const body = {
      schema_version: RUNAWAY_SPIN_RECEIPT_SCHEMA,
      session_id: this.sessionId,
      timestamp,
      status: this.status,
      reason,
      step_count: this.steps.length,
    };
    const receipt = { ...body, evidence_sha256: sha256Hex(body) };
    this.lastReceipt = receipt;
    return receipt;
  }

  recordStep(step = {}) {
    if (this.status === "TRIPPED") {
      return {
        ok: false,
        status: this.status,
        error: `watchdog_tripped:${this.tripReason}`,
        receipt: this.lastReceipt,
      };
    }

    const tool = String(step.tool || "none");
    const argsJson = stableJson(step.args || {});
    const actionFingerprint = sha256Hex(`${tool}:${argsJson}`);
    const hasDelta =
      step.stateDelta !== undefined &&
      step.stateDelta !== null &&
      typeof step.stateDelta === "object" &&
      Object.keys(step.stateDelta).length > 0;

    this.steps.push({ tool, actionFingerprint, hasDelta });

    // 1. Hard step ceiling
    if (this.steps.length > this.maxSteps) {
      this.status = "TRIPPED";
      this.tripReason = `max_steps_exceeded (${this.steps.length} > ${this.maxSteps})`;
      return { ok: false, status: this.status, error: this.tripReason, receipt: this._emitReceipt(this.tripReason) };
    }

    // 2. Identical consecutive action spinning
    let consecutive = 1;
    for (let i = this.steps.length - 2; i >= 0; i--) {
      if (this.steps[i].actionFingerprint === actionFingerprint) consecutive++;
      else break;
    }
    if (consecutive >= this.maxConsecutiveIdenticalActions) {
      this.status = "TRIPPED";
      this.tripReason = `identical_action_spin (${tool} repeated ${consecutive}x)`;
      return { ok: false, status: this.status, error: this.tripReason, receipt: this._emitReceipt(this.tripReason) };
    }

    // 3. Multi-period cyclic thrashing (period 2..floor(cycleDetectionWindow/2))
    const maxPeriod = Math.floor(this.cycleDetectionWindow / 2);
    const n = this.steps.length;
    for (let p = 2; p <= maxPeriod; p++) {
      if (n < 2 * p) break;
      let matches = true;
      let hasDistinct = false;
      const firstFp = this.steps[n - p].actionFingerprint;
      for (let k = 0; k < p; k++) {
        const curFp = this.steps[n - p + k].actionFingerprint;
        const prevFp = this.steps[n - 2 * p + k].actionFingerprint;
        if (curFp !== prevFp) {
          matches = false;
          break;
        }
        if (curFp !== firstFp) hasDistinct = true;
      }
      if (matches && hasDistinct) {
        const cycleTools = this.steps.slice(n - p).map((s) => s.tool).join(" -> ");
        this.status = "TRIPPED";
        this.tripReason = `cyclic_action_thrashing (period ${p}: ${cycleTools})`;
        return { ok: false, status: this.status, error: this.tripReason, receipt: this._emitReceipt(this.tripReason) };
      }
    }

    // 4. Zero-progress stagnation
    if (this.steps.length >= this.maxStagnantSteps) {
      const tail = this.steps.slice(-this.maxStagnantSteps);
      if (tail.every((s) => !s.hasDelta)) {
        this.status = "TRIPPED";
        this.tripReason = `zero_progress_stagnation (${this.maxStagnantSteps} steps without state delta)`;
        return { ok: false, status: this.status, error: this.tripReason, receipt: this._emitReceipt(this.tripReason) };
      }
    }

    return { ok: true, status: this.status, receipt: this._emitReceipt("step_allowed") };
  }

  reset() {
    this.steps = [];
    this.status = "ACTIVE";
    this.tripReason = null;
    this.lastReceipt = null;
  }
}
