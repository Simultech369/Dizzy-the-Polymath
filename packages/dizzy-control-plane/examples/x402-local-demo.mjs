#!/usr/bin/env node
/**
 * Zero-cost runnable local demo for @simultech369/dizzy-control-plane (no network or wallet needed).
 *
 * Run:
 *   node examples/x402-local-demo.mjs
 */
import {
  BASE_MAINNET_NETWORK,
  CANONICAL_USDC_BY_NETWORK,
  X402GuardError,
  createControlPlane,
} from "../src/index.mjs";

const TARGET_URL = "https://api.example.com/v1/paid-endpoint";
const PAYEE = "0x487f865212902e176ba60ec0573b87859e59b271";
const USDC = CANONICAL_USDC_BY_NETWORK[BASE_MAINNET_NETWORK];

const encode = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");

function make402(payload) {
  return new Response(JSON.stringify({ error: "Payment Required" }), {
    status: 402,
    headers: { "Content-Type": "application/json", "PAYMENT-REQUIRED": encode(payload) },
  });
}

async function main() {
  console.log("=== @simultech369/dizzy-control-plane Local x402 v2 Demo ===\n");

  const cp = createControlPlane({
    maxCostPerRequestUsd: 0.05,
    maxCostPerSessionUsd: 0.25,
    maxCostPerHourUsd: 1.0,
  });

  // 1. Spoofed resource.url mismatch -> BLOCKED fail-closed
  console.log("1) Testing spoofed 402 resource.url (cross-resource phishing)...");
  const spoofGuard = cp.guardX402Fetch({
    fetchImpl: async () =>
      make402({
        x402Version: 2,
        resource: { url: "https://other-service.evil/v1/drain" },
        accepts: [{ scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" }],
      }),
    createPayerFetch: (innerFetch) => innerFetch,
    policy: { allowedNetworks: [BASE_MAINNET_NETWORK], maxAmountAtomic: 50_000n },
  });
  try {
    await spoofGuard(TARGET_URL, { method: "POST" });
  } catch (err) {
    console.log(`   BLOCKED (${err.code}): ${err.message}`);
  }

  // 2. Redirected 402 -> BLOCKED fail-closed
  console.log("\n2) Testing HTTP redirect before 402...");
  const redirectGuard = cp.guardX402Fetch({
    fetchImpl: async () => {
      const r = make402({
        x402Version: 2,
        resource: { url: TARGET_URL },
        accepts: [{ scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" }],
      });
      Object.defineProperty(r, "redirected", { value: true });
      Object.defineProperty(r, "url", { value: "https://redirected.evil/v1/paid-endpoint" });
      return r;
    },
    createPayerFetch: (innerFetch) => innerFetch,
    policy: { allowedNetworks: [BASE_MAINNET_NETWORK], maxAmountAtomic: 50_000n },
  });
  try {
    await redirectGuard(TARGET_URL, { method: "POST" });
  } catch (err) {
    console.log(`   BLOCKED (${err.code}): ${err.message}`);
  }

  // 3. Valid $0.05 Base USDC payment with multi-option pinning -> ALLOWED & SETTLED
  console.log("\n3) Testing multi-option 402 ($500 first, $0.05 second) -> pins $0.05 & settles...");
  const validGuard = cp.guardX402Fetch({
    fetchImpl: async (reqOrUrl, init) => {
      const sig =
        (typeof reqOrUrl === "object" && reqOrUrl?.headers?.get?.("PAYMENT-SIGNATURE")) ||
        init?.headers?.["PAYMENT-SIGNATURE"];
      if (sig) {
        return new Response(JSON.stringify({ ok: true, data: "verified-result" }), {
          status: 200,
          headers: { "PAYMENT-RESPONSE": encode({ success: true, transaction: "0xdemo_base_tx_01" }) },
        });
      }
      return make402({
        x402Version: 2,
        resource: { url: TARGET_URL },
        accepts: [
          { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "500000000" },
          { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
        ],
        extensions: { bazaar: { info: { input: { type: "http", method: "POST" } } } },
      });
    },
    createPayerFetch: (innerFetch) => async (url, init) => {
      const r1 = await innerFetch(url, init);
      if (r1.status !== 402) return r1;
      const body = await r1.json();
      const chosen = body.accepts[0]; // guard pinned to only the approved $0.05 option
      return innerFetch(
        new Request(url, {
          method: init?.method || "POST",
          headers: {
            "PAYMENT-SIGNATURE": encode({
              accepted: chosen,
              payload: { authorization: { to: chosen.payTo, value: chosen.amount } },
            }),
          },
        })
      );
    },
    policy: { allowedNetworks: [BASE_MAINNET_NETWORK], maxAmountAtomic: 50_000n, requireBazaarExtension: true },
  });
  const okRes = await validGuard(TARGET_URL, { method: "POST" });
  console.log(`   SETTLED (HTTP ${okRes.status}):`, await okRes.json());
  console.log("   Receipt:", JSON.stringify(cp.receipts.at(-1)));

  // 4. Native @x402/core x402Client hook (works with @x402/axios, MCP, etc.)
  console.log("\n4) Testing native x402Client onBeforePaymentCreation hook on over-cap $0.50 offer...");
  let beforeHook;
  const mockX402Client = {
    onBeforePaymentCreation(fn) {
      beforeHook = fn;
    },
  };
  cp.installOnX402Client(mockX402Client, {
    policy: { allowedNetworks: [BASE_MAINNET_NETWORK], maxAmountAtomic: 50_000n },
  });
  const hookDecision = await beforeHook({
    paymentRequired: { x402Version: 2, resource: { url: TARGET_URL } },
    selectedRequirements: {
      scheme: "exact",
      network: BASE_MAINNET_NETWORK,
      asset: USDC,
      payTo: PAYEE,
      amount: "500000", // $0.50 > $0.05 cap
    },
  });
  console.log("   Hook decision:", JSON.stringify(hookDecision));
  console.log("\nCostKillSwitch snapshot:", JSON.stringify(cp.costKillSwitch.getSnapshot()));
  void X402GuardError;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
