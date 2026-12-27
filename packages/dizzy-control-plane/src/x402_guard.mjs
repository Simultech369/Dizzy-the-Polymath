import { sha256Hex } from "./cost_kill_switch.mjs";

export const X402_PAYMENT_GUARD_RECEIPT_SCHEMA = "dizzy.x402_payment_guard_receipt.v1";

export const BASE_MAINNET_NETWORK = "eip155:8453";
export const BASE_SEPOLIA_NETWORK = "eip155:84532";

export const CANONICAL_USDC_BY_NETWORK = Object.freeze({
  [BASE_MAINNET_NETWORK]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  [BASE_SEPOLIA_NETWORK]: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
});

const MAX_HEADER_BYTES = 65_536;
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/;

export class X402GuardError extends Error {
  constructor(message, { code = "X402_GUARD_BLOCKED", receipt = null } = {}) {
    super(message);
    this.name = "X402GuardError";
    this.code = code;
    this.receipt = receipt;
  }
}

function decodeBase64JsonHeader(rawHeader, headerName) {
  if (typeof rawHeader !== "string" || !rawHeader.trim()) {
    return null;
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length > MAX_HEADER_BYTES) {
    throw new Error(`${headerName} header exceeds maximum safe size (${MAX_HEADER_BYTES} bytes).`);
  }
  let jsonText = trimmed;
  if (!trimmed.startsWith("{")) {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    jsonText = Buffer.from(normalized, "base64").toString("utf8");
  }
  const parsed = JSON.parse(jsonText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${headerName} did not decode to a JSON object.`);
  }
  return parsed;
}

export function decodePaymentRequiredHeader(headerValue) {
  return decodeBase64JsonHeader(headerValue, "PAYMENT-REQUIRED");
}

export function decodePaymentSignatureHeader(headerValue) {
  return decodeBase64JsonHeader(headerValue, "PAYMENT-SIGNATURE");
}

export function decodePaymentResponseHeader(headerValue) {
  return decodeBase64JsonHeader(headerValue, "PAYMENT-RESPONSE");
}

function parseAtomic(raw) {
  if (typeof raw === "bigint" && raw >= 0n) return raw;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  if (typeof raw === "string" && /^[0-9]{1,36}$/.test(raw.trim())) return BigInt(raw.trim());
  return null;
}

function normalizeAssetMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object") return out;
  for (const [net, addr] of Object.entries(rawMap)) {
    const cleanNet = String(net || "").trim().toLowerCase();
    const cleanAddr = String(addr || "").trim().toLowerCase();
    if (cleanNet && cleanAddr) out[cleanNet] = cleanAddr;
  }
  return out;
}

function getHeaderCaseInsensitive(headers, targetName) {
  if (!headers) return null;
  const lower = targetName.toLowerCase();
  if (typeof headers.get === "function") {
    return headers.get(targetName) || headers.get(lower) || headers.get(targetName.toUpperCase());
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (String(k).toLowerCase() === lower) return String(v);
    }
    return null;
  }
  if (typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower && v !== undefined && v !== null) return String(v);
    }
  }
  return null;
}

/**
 * Fail-closed x402 v2 PaymentRequirements inspector & permit validator.
 * Enforces mandatory network allowlist, mandatory canonical asset contract match,
 * valid non-empty payTo address, optional payee allow/block lists, atomic spend cap,
 * and optional Bazaar discovery extension presence.
 */
export function inspectX402Challenge(paymentRequired, policy = {}) {
  const allowedNetworks = new Set(
    (policy.allowedNetworks || [BASE_MAINNET_NETWORK, BASE_SEPOLIA_NETWORK]).map((n) => String(n).trim().toLowerCase())
  );
  const allowedAssetsByNetwork = normalizeAssetMap(policy.allowedAssetsByNetwork || CANONICAL_USDC_BY_NETWORK);
  const allowedPayees = Array.isArray(policy.allowedPayees)
    ? new Set(policy.allowedPayees.map((a) => String(a).trim().toLowerCase()))
    : null;
  const blockedPayees = Array.isArray(policy.blockedPayees)
    ? new Set(policy.blockedPayees.map((a) => String(a).trim().toLowerCase()))
    : new Set();
  const maxAmountAtomic =
    policy.maxAmountAtomic !== undefined ? parseAtomic(policy.maxAmountAtomic) : 100_000n;
  const assetDecimals = Number.isInteger(policy.assetDecimals) && policy.assetDecimals >= 0 ? policy.assetDecimals : 6;
  const requireBazaarExtension = Boolean(policy.requireBazaarExtension);

  const reasons = [];
  if (!paymentRequired || typeof paymentRequired !== "object") {
    reasons.push("missing_payment_required_payload");
  }
  const accepts = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : [];
  if (accepts.length === 0) {
    reasons.push("no_payment_accepts_offered");
  }
  const hasBazaar = Boolean(paymentRequired?.extensions && paymentRequired.extensions.bazaar);
  if (requireBazaarExtension && !hasBazaar) {
    reasons.push("missing_bazaar_discovery_extension");
  }

  let selected = null;
  let matchedRawOption = null;
  let selectedAmountAtomic = null;

  for (const option of accepts) {
    if (!option || typeof option !== "object") continue;
    const scheme = String(option.scheme || "").trim().toLowerCase();
    const network = String(option.network || "").trim().toLowerCase();
    const asset = String(option.asset || "").trim().toLowerCase();
    const payTo = String(option.payTo || "").trim().toLowerCase();
    const amountAtomic = parseAtomic(option.amount ?? option.maxAmountRequired);

    if (scheme !== "exact") continue;
    if (!allowedNetworks.has(network)) continue;

    // Fail closed: require an explicitly configured canonical asset for the network
    const expectedAsset = allowedAssetsByNetwork[network];
    if (!expectedAsset || asset !== expectedAsset) continue;

    // Require valid non-empty payTo (strict EVM address for eip155:*)
    if (!payTo || (network.startsWith("eip155:") && !EVM_ADDR_RE.test(payTo))) continue;
    if (blockedPayees.has(payTo)) continue;
    if (allowedPayees && !allowedPayees.has(payTo)) continue;
    if (amountAtomic === null || maxAmountAtomic === null || amountAtomic > maxAmountAtomic) continue;

    selected = { scheme, network, asset, payTo, amountAtomic: amountAtomic.toString() };
    matchedRawOption = option;
    selectedAmountAtomic = amountAtomic;
    break;
  }

  if (!selected && reasons.length === 0) {
    reasons.push("no_policy_compliant_x402_option");
  }

  const estimatedUsd =
    selectedAmountAtomic !== null ? Number(selectedAmountAtomic) / 10 ** assetDecimals : 0;

  const allowed = reasons.length === 0 && selected !== null;
  const receiptBody = {
    schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
    timestamp: new Date().toISOString(),
    x402_version: paymentRequired?.x402Version ?? null,
    verdict: allowed ? "ALLOW" : "BLOCKED",
    has_bazaar_extension: hasBazaar,
    selected_option: selected,
    estimated_usd: Number(estimatedUsd.toFixed(6)),
    reasons,
  };

  return {
    allowed,
    selected,
    matchedRawOption,
    estimatedUsd,
    hasBazaar,
    reasons,
    receipt: { ...receiptBody, evidence_sha256: sha256Hex(receiptBody) },
  };
}

/**
 * Verifies an outbound x402 `PAYMENT-SIGNATURE` / `X-PAYMENT` payload matches the
 * exact previously-approved option before the signed authorization leaves the process.
 */
export function verifyOutboundPaymentSignature(sigPayload, approvedOption) {
  if (!sigPayload || typeof sigPayload !== "object") {
    return { ok: false, reason: "malformed_payment_signature" };
  }
  const accepted = sigPayload.accepted || {};
  const auth = sigPayload.payload?.authorization || {};

  const sigNetwork = String(accepted.network || sigPayload.network || "").trim().toLowerCase();
  const sigAsset = String(accepted.asset || "").trim().toLowerCase();
  const sigPayTo = String(auth.to || accepted.payTo || "").trim().toLowerCase();
  const sigAmount = parseAtomic(auth.value ?? accepted.amount ?? accepted.maxAmountRequired);

  if (sigNetwork && sigNetwork !== approvedOption.network) {
    return { ok: false, reason: `network_mismatch (${sigNetwork} != ${approvedOption.network})` };
  }
  if (sigAsset && sigAsset !== approvedOption.asset) {
    return { ok: false, reason: `asset_mismatch (${sigAsset} != ${approvedOption.asset})` };
  }
  if (!sigPayTo || sigPayTo !== approvedOption.payTo) {
    return { ok: false, reason: `payee_mismatch (${sigPayTo || "missing"} != ${approvedOption.payTo})` };
  }
  const maxApproved = parseAtomic(approvedOption.amountAtomic);
  if (sigAmount === null || maxApproved === null || sigAmount > maxApproved) {
    return { ok: false, reason: `amount_exceeds_approved (${sigAmount} > ${maxApproved})` };
  }
  return { ok: true, reason: "signature_matches_approved_option" };
}

/**
 * Creates a TOCTOU-free x402 v2 guarded fetch.
 *
 * Preferred (zero-TOCTOU, single-request lifecycle):
 *   Pass `createPayerFetch: (innerFetch) => wrapFetchWithPayment(innerFetch, x402Client)`.
 *   - Intercepts the single initial 402 response, validates against policy/watchdog/CostKillSwitch,
 *     atomically reserves spend, and REWRITES the 402 `PAYMENT-REQUIRED` header to contain ONLY
 *     the single approved `accepts` option so the signer cannot choose an unapproved option.
 *   - Intercepts the signed retry BEFORE network transmission, decodes `PAYMENT-SIGNATURE` /
 *     `X-PAYMENT`, and verifies payee/asset/network/value match the approved option (stopping
 *     bait-and-switch or rogue signer behavior).
 *   - Settles the reservation on 2xx or timeout/settlement uncertainty (preventing timeout
 *     double-spend); releases only on local abort or explicit unpaid rejection.
 *
 * Legacy mode (`payerFetchImpl` without `createPayerFetch`):
 *   Supported for simple mock/pre-wrapped clients; enforces atomic reservation + policy checks
 *   before invoking `payerFetchImpl` (pair with `wrapViemWalletClient` for end-to-end signer caps).
 */
export function createX402GuardFetch({
  fetchImpl = globalThis.fetch,
  createPayerFetch = null,
  payerFetchImpl = null,
  costKillSwitch = null,
  watchdog = null,
  policy = {},
  sessionId = "x402_session",
  onReceipt = null,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("createX402GuardFetch requires a valid fetchImpl function.");
  }
  if (typeof createPayerFetch !== "function" && typeof payerFetchImpl !== "function") {
    throw new Error("createX402GuardFetch requires either createPayerFetch or payerFetchImpl.");
  }

  function emitReceipt(receipt) {
    if (typeof onReceipt === "function") onReceipt(receipt);
  }

  async function inspectAndReserve402(probeRes, targetUrl, method) {
    const rawPayReq =
      probeRes.headers?.get?.("payment-required") || probeRes.headers?.get?.("PAYMENT-REQUIRED");
    let paymentRequired = null;
    try {
      paymentRequired = decodePaymentRequiredHeader(rawPayReq);
      if (!paymentRequired) {
        const text = await probeRes.text().catch(() => "");
        if (text) paymentRequired = JSON.parse(text);
      }
    } catch (err) {
      const receipt = {
        schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
        timestamp: new Date().toISOString(),
        url: targetUrl,
        verdict: "BLOCKED",
        reasons: [`malformed_402_challenge:${err.message}`],
      };
      receipt.evidence_sha256 = sha256Hex(receipt);
      emitReceipt(receipt);
      throw new X402GuardError("Blocked malformed x402 402 challenge", { code: "X402_MALFORMED_402", receipt });
    }

    const inspection = inspectX402Challenge(paymentRequired, policy);
    if (!inspection.allowed) {
      emitReceipt(inspection.receipt);
      throw new X402GuardError(`Blocked x402 payment: ${inspection.reasons.join(", ")}`, {
        code: "X402_POLICY_BLOCKED",
        receipt: inspection.receipt,
      });
    }

    if (watchdog) {
      const stepCheck = watchdog.recordStep({
        tool: "x402_pay",
        args: { method, url: targetUrl, payTo: inspection.selected.payTo, amount: inspection.selected.amountAtomic },
        stateDelta: { paymentAuthorized: true, url: targetUrl },
      });
      if (!stepCheck.ok) {
        emitReceipt(stepCheck.receipt);
        throw new X402GuardError(`Blocked x402 payment by RunawayExecutionWatchdog: ${stepCheck.error}`, {
          code: "X402_WATCHDOG_TRIPPED",
          receipt: stepCheck.receipt,
        });
      }
    }

    let reservationId = null;
    if (costKillSwitch) {
      const reserve = costKillSwitch.reserveSpend({
        estimatedCostUsd: inspection.estimatedUsd,
        sessionId,
      });
      if (!reserve.allowed) {
        emitReceipt(reserve.receipt);
        throw new X402GuardError(`Blocked x402 payment by CostKillSwitch: ${reserve.reason}`, {
          code: "X402_COST_CAP_EXCEEDED",
          receipt: reserve.receipt,
        });
      }
      reservationId = reserve.reservationId;
    }

    return { paymentRequired, inspection, reservationId };
  }

  // Preferred zero-TOCTOU mode: single request lifecycle via createPayerFetch(guardedInnerFetch)
  if (typeof createPayerFetch === "function") {
    return async function guardedX402Fetch(url, init = {}) {
      const targetUrl = typeof url === "string" ? url : String(url?.url || url);
      const method = String(init?.method || "GET").toUpperCase();
      let pendingApproval = null;

      const guardedInnerFetch = async (innerUrl, innerInit = {}) => {
        const outboundSigRaw =
          getHeaderCaseInsensitive(innerInit?.headers, "payment-signature") ||
          getHeaderCaseInsensitive(innerInit?.headers, "x-payment");

        // Signed retry path: verify outbound signature BEFORE sending to network
        if (outboundSigRaw) {
          if (!pendingApproval) {
            throw new X402GuardError("Blocked unsolicited outbound x402 payment signature.", {
              code: "X402_UNSOLICITED_SIGNATURE",
            });
          }
          const { inspection, reservationId } = pendingApproval;
          let decodedSig;
          try {
            decodedSig = decodePaymentSignatureHeader(outboundSigRaw);
          } catch (err) {
            if (costKillSwitch && reservationId) costKillSwitch.releaseReservation(reservationId);
            throw new X402GuardError(`Blocked malformed outbound PAYMENT-SIGNATURE: ${err.message}`, {
              code: "X402_MALFORMED_SIGNATURE",
            });
          }
          const sigCheck = verifyOutboundPaymentSignature(decodedSig, inspection.selected);
          if (!sigCheck.ok) {
            if (costKillSwitch && reservationId) costKillSwitch.releaseReservation(reservationId);
            const receipt = {
              schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
              timestamp: new Date().toISOString(),
              url: targetUrl,
              verdict: "BLOCKED",
              reasons: [sigCheck.reason],
            };
            receipt.evidence_sha256 = sha256Hex(receipt);
            emitReceipt(receipt);
            throw new X402GuardError(`Blocked outbound x402 signature mismatch: ${sigCheck.reason}`, {
              code: "X402_SIGNATURE_MISMATCH",
              receipt,
            });
          }

          let paidRes;
          try {
            paidRes = await fetchImpl(innerUrl, innerInit);
          } catch (netErr) {
            // Network error/timeout AFTER sending signed authorization: commit reserved spend conservatively
            // so timeout cannot be exploited for double-spend retries.
            if (costKillSwitch && reservationId) {
              costKillSwitch.settleReservation(reservationId, { actualCostUsd: inspection.estimatedUsd });
            }
            pendingApproval = null;
            throw netErr;
          }

          let settlement = null;
          try {
            const rawSettle =
              paidRes.headers?.get?.("payment-response") || paidRes.headers?.get?.("PAYMENT-RESPONSE");
            if (rawSettle) settlement = decodePaymentResponseHeader(rawSettle);
          } catch {
            settlement = null;
          }

          if (costKillSwitch && reservationId) {
            if (paidRes.status === 402 && settlement?.success !== true) {
              // Explicitly rejected unpaid by server before settlement
              costKillSwitch.releaseReservation(reservationId);
            } else {
              costKillSwitch.settleReservation(reservationId, { actualCostUsd: inspection.estimatedUsd });
            }
          }
          pendingApproval = null;

          const finalBody = {
            schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
            timestamp: new Date().toISOString(),
            url: targetUrl,
            verdict: paidRes.ok ? "SETTLED" : "UPSTREAM_FAILED",
            http_status: paidRes.status,
            selected_option: inspection.selected,
            settled_usd: paidRes.ok ? Number(inspection.estimatedUsd.toFixed(6)) : 0,
            has_bazaar_extension: inspection.hasBazaar,
            settlement_tx: settlement?.transaction || null,
          };
          emitReceipt({ ...finalBody, evidence_sha256: sha256Hex(finalBody) });
          return paidRes;
        }

        // Initial unsigned request
        const res = await fetchImpl(innerUrl, innerInit);
        if (res.status !== 402) {
          return res;
        }

        pendingApproval = await inspectAndReserve402(res, targetUrl, method);

        // Pin the 402 response so the wrapped x402 client can ONLY sign the single approved option
        const pinnedPayload = {
          ...pendingApproval.paymentRequired,
          accepts: [pendingApproval.inspection.matchedRawOption],
        };
        const headers = new Headers(res.headers);
        headers.set("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(pinnedPayload), "utf8").toString("base64"));
        return new Response(JSON.stringify(pinnedPayload), { status: 402, headers });
      };

      const payerFetch = createPayerFetch(guardedInnerFetch);
      try {
        return await payerFetch(url, init);
      } catch (err) {
        if (pendingApproval?.reservationId && costKillSwitch) {
          costKillSwitch.releaseReservation(pendingApproval.reservationId);
        }
        throw err;
      }
    };
  }

  // Legacy mode (pre-wrapped payerFetchImpl): still enforces atomic reservation + policy checks
  return async function legacyGuardedX402Fetch(url, init = {}) {
    const targetUrl = typeof url === "string" ? url : String(url?.url || url);
    const method = String(init?.method || "GET").toUpperCase();

    const probeRes = await fetchImpl(url, init);
    if (probeRes.status !== 402) {
      return probeRes;
    }

    const { inspection, reservationId } = await inspectAndReserve402(probeRes, targetUrl, method);

    let paidRes;
    try {
      paidRes = await payerFetchImpl(url, init);
    } catch (netErr) {
      if (costKillSwitch && reservationId) {
        costKillSwitch.settleReservation(reservationId, { actualCostUsd: inspection.estimatedUsd });
      }
      throw netErr;
    }

    let settlement = null;
    try {
      const rawSettle =
        paidRes.headers?.get?.("payment-response") || paidRes.headers?.get?.("PAYMENT-RESPONSE");
      if (rawSettle) settlement = decodePaymentResponseHeader(rawSettle);
    } catch {
      settlement = null;
    }

    if (costKillSwitch && reservationId) {
      if (paidRes.status === 402 && settlement?.success !== true) {
        costKillSwitch.releaseReservation(reservationId);
      } else {
        costKillSwitch.settleReservation(reservationId, { actualCostUsd: inspection.estimatedUsd });
      }
    }

    const finalBody = {
      schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
      timestamp: new Date().toISOString(),
      url: targetUrl,
      verdict: paidRes.ok ? "SETTLED" : "UPSTREAM_FAILED",
      http_status: paidRes.status,
      selected_option: inspection.selected,
      settled_usd: paidRes.ok ? Number(inspection.estimatedUsd.toFixed(6)) : 0,
      has_bazaar_extension: inspection.hasBazaar,
      settlement_tx: settlement?.transaction || null,
    };
    emitReceipt({ ...finalBody, evidence_sha256: sha256Hex(finalBody) });
    return paidRes;
  };
}
