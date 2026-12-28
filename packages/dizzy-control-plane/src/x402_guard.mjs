import { atomicToMicroUsd, microsToUsdNumber, sha256Hex } from "./cost_kill_switch.mjs";

export const X402_PAYMENT_GUARD_RECEIPT_SCHEMA = "dizzy.x402_payment_guard_receipt.v1";

export const BASE_MAINNET_NETWORK = "eip155:8453";
export const BASE_SEPOLIA_NETWORK = "eip155:84532";

export const CANONICAL_USDC_BY_NETWORK = Object.freeze({
  [BASE_MAINNET_NETWORK]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  [BASE_SEPOLIA_NETWORK]: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
});

const MAX_HEADER_BYTES = 65_536;
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/;

/**
 * Normalizes an HTTP(S) URL for strict x402 resource binding:
 * lowercases scheme/host, strips default ports (:80 / :443) and #fragment,
 * resolves dot segments, and preserves exact path, trailing slash, percent-encoding, and query.
 */
export function normalizeComparableUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}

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
  const enforceResourceUrlMatch = policy.enforceResourceUrlMatch !== false;

  const reasons = [];
  if (!paymentRequired || typeof paymentRequired !== "object") {
    reasons.push("missing_payment_required_payload");
  }
  if (policy.expectedResourceUrl !== undefined && enforceResourceUrlMatch) {
    const expectedNorm = normalizeComparableUrl(policy.expectedResourceUrl);
    const rawOfferedUrl =
      typeof paymentRequired?.resource === "string"
        ? paymentRequired.resource
        : paymentRequired?.resource?.url;
    const offeredNorm = normalizeComparableUrl(rawOfferedUrl);
    if (!expectedNorm || !offeredNorm || expectedNorm !== offeredNorm) {
      reasons.push(`resource_url_mismatch (${rawOfferedUrl || "missing"} != ${policy.expectedResourceUrl})`);
    }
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

  const estimatedMicros =
    selectedAmountAtomic !== null ? atomicToMicroUsd(selectedAmountAtomic, assetDecimals) : 0n;
  const estimatedUsd = microsToUsdNumber(estimatedMicros);

  const allowed = reasons.length === 0 && selected !== null;
  const receiptBody = {
    schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
    timestamp: new Date().toISOString(),
    x402_version: paymentRequired?.x402Version ?? null,
    verdict: allowed ? "ALLOW" : "BLOCKED",
    has_bazaar_extension: hasBazaar,
    selected_option: selected,
    estimated_micro_usd: estimatedMicros.toString(),
    estimated_usd: Number(estimatedUsd.toFixed(6)),
    reasons,
  };

  return {
    allowed,
    selected,
    matchedRawOption,
    estimatedMicros,
    estimatedUsd,
    hasBazaar,
    reasons,
    receipt: { ...receiptBody, evidence_sha256: sha256Hex(receiptBody) },
  };
}

/**
 * Verifies an outbound x402 `PAYMENT-SIGNATURE` / `X-PAYMENT` payload matches the
 * exact previously-approved option before the signed authorization leaves the process.
 * Supports both EIP-3009 (`payload.authorization`) and `@x402/evm` Permit2
 * (`payload.permit2Authorization`), and fails closed if network, asset, or signed
 * authorization terms are missing.
 */
export function verifyOutboundPaymentSignature(sigPayload, approvedOption) {
  if (!sigPayload || typeof sigPayload !== "object") {
    return { ok: false, reason: "malformed_payment_signature" };
  }
  const accepted = sigPayload.accepted && typeof sigPayload.accepted === "object" ? sigPayload.accepted : {};
  const payload = sigPayload.payload && typeof sigPayload.payload === "object" ? sigPayload.payload : {};

  const sigNetwork = String(accepted.network || sigPayload.network || "").trim().toLowerCase();
  const sigAsset = String(accepted.asset || payload.permit2Authorization?.permitted?.token || "").trim().toLowerCase();

  if (!sigNetwork || sigNetwork !== approvedOption.network) {
    return { ok: false, reason: `network_mismatch (${sigNetwork || "missing"} != ${approvedOption.network})` };
  }
  if (!sigAsset || sigAsset !== approvedOption.asset) {
    return { ok: false, reason: `asset_mismatch (${sigAsset || "missing"} != ${approvedOption.asset})` };
  }

  const maxApproved = parseAtomic(approvedOption.amountAtomic);
  if (maxApproved === null) {
    return { ok: false, reason: "invalid_approved_amount" };
  }

  const eip3009Auth = payload.authorization && typeof payload.authorization === "object" ? payload.authorization : null;
  const permit2Auth =
    payload.permit2Authorization && typeof payload.permit2Authorization === "object"
      ? payload.permit2Authorization
      : null;

  if (!eip3009Auth && !permit2Auth) {
    return { ok: false, reason: "missing_signed_authorization_payload" };
  }

  if (eip3009Auth) {
    const sigPayTo = String(eip3009Auth.to || "").trim().toLowerCase();
    const sigAmount = parseAtomic(eip3009Auth.value);
    if (!sigPayTo || sigPayTo !== approvedOption.payTo) {
      return { ok: false, reason: `payee_mismatch (${sigPayTo || "missing"} != ${approvedOption.payTo})` };
    }
    if (sigAmount === null || sigAmount > maxApproved) {
      return { ok: false, reason: `amount_exceeds_approved (${sigAmount} > ${maxApproved})` };
    }
  }

  if (permit2Auth) {
    const p2Token = String(permit2Auth.permitted?.token || "").trim().toLowerCase();
    const p2To = String(permit2Auth.witness?.to || "").trim().toLowerCase();
    const p2Amount = parseAtomic(permit2Auth.permitted?.amount);
    if (!p2Token || p2Token !== approvedOption.asset) {
      return { ok: false, reason: `permit2_asset_mismatch (${p2Token || "missing"} != ${approvedOption.asset})` };
    }
    if (!p2To || p2To !== approvedOption.payTo) {
      return { ok: false, reason: `permit2_payee_mismatch (${p2To || "missing"} != ${approvedOption.payTo})` };
    }
    if (p2Amount === null || p2Amount > maxApproved) {
      return { ok: false, reason: `permit2_amount_exceeds_approved (${p2Amount} > ${maxApproved})` };
    }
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
    const blockRedirected402 = policy.blockRedirected402 !== false;
    if (blockRedirected402) {
      const targetNorm = normalizeComparableUrl(targetUrl);
      const resUrlNorm = typeof probeRes?.url === "string" && probeRes.url ? normalizeComparableUrl(probeRes.url) : null;
      const urlChanged = Boolean(targetNorm && resUrlNorm && resUrlNorm !== targetNorm);
      if (probeRes?.redirected === true || urlChanged) {
        const receipt = {
          schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
          timestamp: new Date().toISOString(),
          url: targetUrl,
          response_url: probeRes?.url || null,
          verdict: "BLOCKED",
          reasons: ["redirected_before_402"],
        };
        receipt.evidence_sha256 = sha256Hex(receipt);
        emitReceipt(receipt);
        throw new X402GuardError(
          `Blocked x402 payment: 402 response followed a redirect (${probeRes?.url || "unknown"} != ${targetUrl})`,
          { code: "X402_REDIRECTED_402", receipt }
        );
      }
    }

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

    const effectivePolicy =
      policy.enforceResourceUrlMatch === false
        ? policy
        : { ...policy, expectedResourceUrl: policy.expectedResourceUrl ?? targetUrl };

    const inspection = inspectX402Challenge(paymentRequired, effectivePolicy);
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
        estimatedCostMicros: inspection.estimatedMicros,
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

  function decodeSettlementFromResponse(res) {
    try {
      const rawSettle =
        getHeaderCaseInsensitive(res?.headers, "payment-response") ||
        getHeaderCaseInsensitive(res?.headers, "x-payment-response");
      return rawSettle ? decodePaymentResponseHeader(rawSettle) : null;
    } catch {
      return null;
    }
  }

  // Preferred zero-TOCTOU mode: single request lifecycle via createPayerFetch(guardedInnerFetch)
  if (typeof createPayerFetch === "function") {
    return async function guardedX402Fetch(url, init = {}) {
      const targetUrl = typeof url === "string" ? url : String(url?.url || url);
      const method = String(init?.method || (typeof url === "object" && url?.method) || "GET").toUpperCase();
      let pendingApproval = null;

      const guardedInnerFetch = async (innerUrl, innerInit = {}) => {
        const innerReqHeaders = typeof innerUrl === "object" && innerUrl !== null ? innerUrl.headers : null;
        const outboundSigRaw =
          getHeaderCaseInsensitive(innerInit?.headers, "payment-signature") ||
          getHeaderCaseInsensitive(innerReqHeaders, "payment-signature") ||
          getHeaderCaseInsensitive(innerInit?.headers, "x-payment") ||
          getHeaderCaseInsensitive(innerReqHeaders, "x-payment");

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
            pendingApproval = null;
            throw new X402GuardError(`Blocked malformed outbound PAYMENT-SIGNATURE: ${err.message}`, {
              code: "X402_MALFORMED_SIGNATURE",
            });
          }
          const sigCheck = verifyOutboundPaymentSignature(decodedSig, inspection.selected);
          if (!sigCheck.ok) {
            if (costKillSwitch && reservationId) costKillSwitch.releaseReservation(reservationId);
            pendingApproval = null;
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
          const retryInit =
            policy.blockRedirectedPaidRetry === true ? { ...(innerInit || {}), redirect: "manual" } : innerInit;
          try {
            paidRes = await fetchImpl(innerUrl, retryInit);
          } catch (netErr) {
            // Network error/timeout AFTER sending signed authorization: commit reserved spend conservatively
            // so timeout cannot be exploited for double-spend retries.
            if (costKillSwitch && reservationId) {
              costKillSwitch.settleReservation(reservationId, { actualCostMicros: inspection.estimatedMicros });
            }
            pendingApproval = null;
            throw netErr;
          }

          if (policy.blockRedirectedPaidRetry === true && paidRes.status >= 300 && paidRes.status < 400) {
            if (costKillSwitch && reservationId) {
              costKillSwitch.settleReservation(reservationId, { actualCostMicros: inspection.estimatedMicros });
            }
            pendingApproval = null;
            const receipt = {
              schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
              timestamp: new Date().toISOString(),
              url: targetUrl,
              verdict: "BLOCKED",
              http_status: paidRes.status,
              reasons: ["redirected_paid_retry"],
            };
            receipt.evidence_sha256 = sha256Hex(receipt);
            emitReceipt(receipt);
            throw new X402GuardError(
              `Blocked redirect (${paidRes.status}) on signed x402 retry for ${targetUrl}`,
              { code: "X402_REDIRECTED_PAID_RETRY", receipt }
            );
          }

          const settlement = decodeSettlementFromResponse(paidRes);

          if (costKillSwitch && reservationId) {
            if (paidRes.status === 402 && settlement?.success !== true) {
              // Explicitly rejected unpaid by server before settlement
              costKillSwitch.releaseReservation(reservationId);
            } else {
              costKillSwitch.settleReservation(reservationId, { actualCostMicros: inspection.estimatedMicros });
            }
          }
          pendingApproval = null;

          const finalBody = {
            schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
            timestamp: new Date().toISOString(),
            url: targetUrl,
            verdict: paidRes.ok ? "SETTLED" : "UPSTREAM_FAILED",
            http_status: paidRes.status,
            redirected: Boolean(paidRes?.redirected),
            ...(paidRes?.redirected && paidRes?.url ? { response_url: paidRes.url } : {}),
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

        if (pendingApproval !== null) {
          throw new X402GuardError("Blocked unexpected second unsigned 402 challenge within one payment lifecycle.", {
            code: "X402_UNEXPECTED_SECOND_402",
          });
        }

        pendingApproval = await inspectAndReserve402(res, targetUrl, method);

        // Pin the 402 response so the wrapped x402 client can ONLY sign the single approved option
        const pinnedPayload = {
          ...pendingApproval.paymentRequired,
          accepts: [pendingApproval.inspection.matchedRawOption],
        };
        const headers = new Headers(res.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        headers.set("content-type", "application/json");
        headers.set("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(pinnedPayload), "utf8").toString("base64"));
        return new Response(JSON.stringify(pinnedPayload), { status: 402, headers });
      };

      const payerFetch = createPayerFetch(guardedInnerFetch);
      try {
        return await payerFetch(url, init);
      } finally {
        if (pendingApproval?.reservationId && costKillSwitch) {
          costKillSwitch.releaseReservation(pendingApproval.reservationId);
          pendingApproval = null;
        }
      }
    };
  }

  // Legacy mode (pre-wrapped payerFetchImpl): still enforces atomic reservation + policy checks
  return async function legacyGuardedX402Fetch(url, init = {}) {
    const targetUrl = typeof url === "string" ? url : String(url?.url || url);
    const method = String(init?.method || (typeof url === "object" && url?.method) || "GET").toUpperCase();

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
        costKillSwitch.settleReservation(reservationId, { actualCostMicros: inspection.estimatedMicros });
      }
      throw netErr;
    }

    const settlement = decodeSettlementFromResponse(paidRes);

    if (costKillSwitch && reservationId) {
      if (paidRes.status === 402 && settlement?.success !== true) {
        costKillSwitch.releaseReservation(reservationId);
      } else {
        costKillSwitch.settleReservation(reservationId, { actualCostMicros: inspection.estimatedMicros });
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

/**
 * Installs Dizzy pre-payment and post-creation guardrails directly onto an `@x402/core`
 * `x402Client` via `onBeforePaymentCreation`, `onAfterPaymentCreation`, and
 * `onPaymentCreationFailure` lifecycle hooks (compatible with `@x402/axios`, MCP, and
 * custom non-fetch x402 transports).
 */
export function installOnX402Client(
  x402Client,
  {
    costKillSwitch = null,
    watchdog = null,
    policy = {},
    sessionId = "x402_client_session",
    onReceipt = null,
  } = {}
) {
  if (!x402Client || typeof x402Client.onBeforePaymentCreation !== "function") {
    throw new Error("installOnX402Client requires an x402Client instance with onBeforePaymentCreation().");
  }

  function emitReceipt(receipt) {
    if (typeof onReceipt === "function") onReceipt(receipt);
  }

  const hasLifecycleHooks =
    typeof x402Client.onAfterPaymentCreation === "function" &&
    typeof x402Client.onPaymentCreationFailure === "function";

  // WeakMap keyed by context.paymentRequired -> FIFO queue of pending reservations (GC-safe, concurrency-safe)
  const pendingByReq = new WeakMap();

  function pushPending(keyObj, entry) {
    if (!keyObj || typeof keyObj !== "object") return;
    let queue = pendingByReq.get(keyObj);
    if (!queue) {
      queue = [];
      pendingByReq.set(keyObj, queue);
    }
    queue.push(entry);
  }

  function shiftPending(keyObj) {
    if (!keyObj || typeof keyObj !== "object") return null;
    const queue = pendingByReq.get(keyObj);
    if (!queue || queue.length === 0) return null;
    const entry = queue.shift();
    if (queue.length === 0) pendingByReq.delete(keyObj);
    return entry;
  }

  const beforePaymentCreation = async (context = {}) => {
    const paymentRequired = context.paymentRequired || {};
    const selectedReq = context.selectedRequirements;
    const challengeView = {
      x402Version: paymentRequired.x402Version ?? 2,
      resource: paymentRequired.resource,
      accepts: selectedReq && typeof selectedReq === "object" ? [selectedReq] : [],
      extensions: paymentRequired.extensions,
    };

    const inspection = inspectX402Challenge(challengeView, policy);
    if (!inspection.allowed) {
      emitReceipt(inspection.receipt);
      return { abort: true, reason: `Dizzy x402 policy blocked: ${inspection.reasons.join(", ")}` };
    }

    const resourceUrl =
      typeof paymentRequired.resource === "string"
        ? paymentRequired.resource
        : paymentRequired.resource?.url || "x402_resource";

    if (watchdog) {
      const stepCheck = watchdog.recordStep({
        tool: "x402_client_pay",
        args: {
          resource: resourceUrl,
          payTo: inspection.selected.payTo,
          amount: inspection.selected.amountAtomic,
        },
        stateDelta: { paymentAuthorized: true, resource: resourceUrl },
      });
      if (!stepCheck.ok) {
        emitReceipt(stepCheck.receipt);
        return { abort: true, reason: `Dizzy RunawayExecutionWatchdog blocked: ${stepCheck.error}` };
      }
    }

    let reservationId = null;
    if (costKillSwitch) {
      const reserve = costKillSwitch.reserveSpend({
        estimatedCostMicros: inspection.estimatedMicros,
        sessionId,
      });
      if (!reserve.allowed) {
        emitReceipt(reserve.receipt);
        return { abort: true, reason: `Dizzy CostKillSwitch blocked: ${reserve.reason}` };
      }
      reservationId = reserve.reservationId;
    }

    if (!hasLifecycleHooks) {
      // Partial custom client without onAfterPaymentCreation/onPaymentCreationFailure:
      // settle conservatively immediately so in-flight reservations never leak.
      if (costKillSwitch && reservationId) {
        costKillSwitch.settleReservation(reservationId, { actualCostMicros: inspection.estimatedMicros });
      }
      return;
    }

    const keyObj = context.paymentRequired && typeof context.paymentRequired === "object" ? context.paymentRequired : selectedReq;
    pushPending(keyObj, { inspection, reservationId, resourceUrl });
  };

  const afterPaymentCreation = async (context = {}) => {
    const keyObj =
      context.paymentRequired && typeof context.paymentRequired === "object"
        ? context.paymentRequired
        : context.selectedRequirements;
    const pending = shiftPending(keyObj);
    if (!pending) return;

    const { inspection, reservationId, resourceUrl } = pending;
    const sigCheck = verifyOutboundPaymentSignature(context.paymentPayload, inspection.selected);
    if (!sigCheck.ok) {
      if (costKillSwitch && reservationId) costKillSwitch.releaseReservation(reservationId);
      const receipt = {
        schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
        timestamp: new Date().toISOString(),
        url: resourceUrl,
        verdict: "BLOCKED",
        reasons: [sigCheck.reason],
      };
      receipt.evidence_sha256 = sha256Hex(receipt);
      emitReceipt(receipt);
      throw new X402GuardError(`Blocked x402 payment payload mismatch: ${sigCheck.reason}`, {
        code: "X402_SIGNATURE_MISMATCH",
        receipt,
      });
    }

    if (costKillSwitch && reservationId) {
      costKillSwitch.settleReservation(reservationId, { actualCostMicros: inspection.estimatedMicros });
    }

    const body = {
      schema_version: X402_PAYMENT_GUARD_RECEIPT_SCHEMA,
      timestamp: new Date().toISOString(),
      url: resourceUrl,
      verdict: "SIGNED",
      selected_option: inspection.selected,
      estimated_micro_usd: inspection.estimatedMicros.toString(),
      estimated_usd: Number(inspection.estimatedUsd.toFixed(6)),
      has_bazaar_extension: inspection.hasBazaar,
    };
    emitReceipt({ ...body, evidence_sha256: sha256Hex(body) });
  };

  const paymentCreationFailure = async (context = {}) => {
    const keyObj =
      context.paymentRequired && typeof context.paymentRequired === "object"
        ? context.paymentRequired
        : context.selectedRequirements;
    const pending = shiftPending(keyObj);
    if (pending?.reservationId && costKillSwitch) {
      costKillSwitch.releaseReservation(pending.reservationId);
    }
  };

  x402Client.onBeforePaymentCreation(beforePaymentCreation);
  if (typeof x402Client.onAfterPaymentCreation === "function") {
    x402Client.onAfterPaymentCreation(afterPaymentCreation);
  }
  if (typeof x402Client.onPaymentCreationFailure === "function") {
    x402Client.onPaymentCreationFailure(paymentCreationFailure);
  }

  return {
    installed: true,
    hooks: {
      beforePaymentCreation,
      afterPaymentCreation,
      paymentCreationFailure,
    },
  };
}
