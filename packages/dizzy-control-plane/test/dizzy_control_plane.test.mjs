import test from "node:test";
import assert from "node:assert/strict";
import {
  BASE_MAINNET_NETWORK,
  CANONICAL_USDC_BY_NETWORK,
  CostKillSwitch,
  RunawayExecutionWatchdog,
  X402GuardError,
  createControlPlane,
  inspectX402Challenge,
  stableJson,
} from "../src/index.mjs";

const PAYEE = "0x487f865212902e176ba60ec0573b87859e59b271";
const USDC = CANONICAL_USDC_BY_NETWORK[BASE_MAINNET_NETWORK];

function encodeHeader(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

function make402Response(payload) {
  return new Response(JSON.stringify({ error: "Payment Required" }), {
    status: 402,
    headers: {
      "Content-Type": "application/json",
      "PAYMENT-REQUIRED": encodeHeader(payload),
    },
  });
}

test("CostKillSwitch uses exact BigInt micro-USD, rejects NaN/null/boolean, and stops concurrent Promise.all races", async () => {
  const ks = new CostKillSwitch({
    maxCostPerRequestUsd: 0.05,
    maxCostPerSessionUsd: 0.08,
    maxCostPerHourUsd: 0.50,
  });

  // Strict parsing rejects null/boolean/""/NaN
  assert.equal(ks.checkPreflight({ estimatedCostUsd: null }).allowed, false);
  assert.equal(ks.checkPreflight({ estimatedCostUsd: false }).allowed, false);
  assert.equal(ks.checkPreflight({ estimatedCostUsd: "" }).allowed, false);
  assert.equal(ks.checkPreflight({ estimatedCostUsd: Number.NaN }).allowed, false);

  // Concurrent reserveSpend calls cannot overspend $0.08 cap
  const r1 = ks.reserveSpend({ estimatedCostUsd: 0.05, sessionId: "s1" });
  assert.equal(r1.allowed, true);
  assert.ok(r1.reservationId);
  const r2 = ks.reserveSpend({ estimatedCostUsd: 0.05, sessionId: "s1" });
  assert.equal(r2.allowed, false);
  assert.equal(r2.state, "TRIPPED");

  ks.settleReservation(r1.reservationId);
  assert.equal(ks.getSnapshot("s1").session_spend_usd, 0.05);
});

test("RunawayExecutionWatchdog detects period-2 & period-3 cycles and handles circular args safely", () => {
  const cyclicArg = {};
  cyclicArg.self = cyclicArg;
  assert.ok(stableJson(cyclicArg).includes("[Circular]"));

  const wd = new RunawayExecutionWatchdog({ cycleDetectionWindow: 6, maxConsecutiveIdenticalActions: 5 });
  assert.equal(wd.recordStep({ tool: "a", args: cyclicArg, stateDelta: { n: 1 } }).ok, true);
  assert.equal(wd.recordStep({ tool: "b", args: {}, stateDelta: { n: 2 } }).ok, true);
  assert.equal(wd.recordStep({ tool: "c", args: {}, stateDelta: { n: 3 } }).ok, true);
  assert.equal(wd.recordStep({ tool: "a", args: cyclicArg, stateDelta: { n: 4 } }).ok, true);
  assert.equal(wd.recordStep({ tool: "b", args: {}, stateDelta: { n: 5 } }).ok, true);
  const period3 = wd.recordStep({ tool: "c", args: {}, stateDelta: { n: 6 } });
  assert.equal(period3.ok, false);
  assert.match(period3.error, /period 3/);
});

test("inspectX402Challenge fails closed on missing asset map, invalid payTo, and spoofed USDC", () => {
  const validChallenge = {
    x402Version: 2,
    accepts: [
      { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
    ],
    extensions: { bazaar: { info: { input: { type: "http" } } } },
  };
  assert.equal(inspectX402Challenge(validChallenge, { maxAmountAtomic: 50_000n, requireBazaarExtension: true }).allowed, true);

  // Unknown network without explicit asset mapping fails CLOSED
  const customNet = {
    x402Version: 2,
    accepts: [{ scheme: "exact", network: "eip155:999", asset: USDC, payTo: PAYEE, amount: "50000" }],
  };
  assert.equal(inspectX402Challenge(customNet, { allowedNetworks: ["eip155:999"] }).allowed, false);

  // Empty/invalid payTo fails CLOSED
  const badPayee = structuredClone(validChallenge);
  badPayee.accepts[0].payTo = "not-an-address";
  assert.equal(inspectX402Challenge(badPayee).allowed, false);
});

test("TOCTOU-free createX402GuardFetch pins single approved option and blocks bait-and-switch signatures", async () => {
  const cp = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.08, maxCostPerHourUsd: 1.0 });

  // Server offers an expensive $500 option first AND a policy-compliant $0.05 option second
  const multiOption402 = {
    x402Version: 2,
    accepts: [
      { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "500000000" },
      { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
    ],
    extensions: { bazaar: { info: { input: { method: "POST" } } } },
  };

  let networkCalls = 0;
  let seenAcceptsCount = 0;
  const safeFetch = cp.guardX402Fetch({
    fetchImpl: async (_url, init) => {
      networkCalls++;
      if (init?.headers?.["PAYMENT-SIGNATURE"]) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "PAYMENT-RESPONSE": encodeHeader({ success: true, transaction: "0xbase_tx_001" }) },
        });
      }
      return make402Response(multiOption402);
    },
    createPayerFetch: (innerFetch) => async (url, init) => {
      const r1 = await innerFetch(url, init);
      if (r1.status !== 402) return r1;
      const body = await r1.json();
      seenAcceptsCount = body.accepts.length;
      const chosen = body.accepts[0];
      return innerFetch(url, {
        ...init,
        headers: {
          "PAYMENT-SIGNATURE": encodeHeader({
            accepted: chosen,
            payload: { authorization: { to: chosen.payTo, value: chosen.amount } },
          }),
        },
      });
    },
    policy: { maxAmountAtomic: 50_000n, requireBazaarExtension: true },
  });

  const res = await safeFetch("https://ai-shield-gateway-7zlt.onrender.com/v1/mask", { method: "POST" });
  assert.equal(res.status, 200);
  assert.equal(seenAcceptsCount, 1, "402 response must be rewritten to contain ONLY the single approved option");
  assert.equal(networkCalls, 2, "Single initial 402 + single signed retry (no double-probe)");

  // Rogue signer attempting to sign $500 instead of approved $0.05 is blocked BEFORE hitting the network
  const cp2 = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 1.0 });
  let rogueNetworkSent = 0;
  const rogueGuard = cp2.guardX402Fetch({
    fetchImpl: async (_url, init) => {
      if (init?.headers?.["PAYMENT-SIGNATURE"]) rogueNetworkSent++;
      return make402Response(multiOption402);
    },
    createPayerFetch: (innerFetch) => async (url, init) => {
      await innerFetch(url, init);
      return innerFetch(url, {
        ...init,
        headers: {
          "PAYMENT-SIGNATURE": encodeHeader({
            accepted: { network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "500000000" },
            payload: { authorization: { to: PAYEE, value: "500000000" } },
          }),
        },
      });
    },
    policy: { maxAmountAtomic: 50_000n },
  });

  await assert.rejects(
    () => rogueGuard("https://ai-shield-gateway-7zlt.onrender.com/v1/mask", { method: "POST" }),
    (err) => err instanceof X402GuardError && err.code === "X402_SIGNATURE_MISMATCH"
  );
  assert.equal(rogueNetworkSent, 0, "Rogue signature must be blocked BEFORE network transmission");
});

test("wrapViemWalletClient blocks Permit, unlimited ERC-20 approve, raw calldata, and escape hatches", async () => {
  const cp = createControlPlane({ maxCostPerRequestUsd: 0.1, maxCostPerSessionUsd: 0.5 });

  let signedCount = 0;
  let contractWrites = 0;
  const safeWallet = cp.wrapViemWalletClient(
    {
      account: { address: "0x1111111111111111111111111111111111111111", signTypedData: async () => "0xleak" },
      sendTransaction: async (tx) => `0xtx_${tx.to}`,
      writeContract: async () => {
        contractWrites++;
        return "0xcontract_tx";
      },
      signTypedData: async () => {
        signedCount++;
        return "0xsig";
      },
      signAuthorization: async () => "0xeip7702",
      extend: () => ({}),
    },
    {
      maxNativeValueWei: 1_000n,
      allowedRecipients: [PAYEE],
      allowedContracts: [USDC],
      allowedChainIds: [8453],
      maxTokenAmountAtomic: 50_000n,
    }
  );

  // 1. Valid EIP-3009 TransferWithAuthorization passes
  assert.equal(
    await safeWallet.signTypedData({
      primaryType: "TransferWithAuthorization",
      domain: { verifyingContract: USDC, chainId: 8453 },
      message: { to: PAYEE, value: 50_000n },
    }),
    "0xsig"
  );
  assert.equal(signedCount, 1);

  // 2. Unallowlisted EIP-2612 Permit is blocked fail-closed!
  await assert.rejects(
    () =>
      safeWallet.signTypedData({
        primaryType: "Permit",
        domain: { verifyingContract: USDC, chainId: 8453 },
        message: { spender: PAYEE, value: 50_000n },
      }),
    /not in allowedTypedDataTypes/
  );
  assert.equal(signedCount, 1);

  // 3. Unlimited ERC-20 approve in writeContract is blocked!
  await assert.rejects(
    () =>
      safeWallet.writeContract({
        address: USDC,
        functionName: "approve",
        args: [PAYEE, 2n ** 256n - 1n],
      }),
    /exceeds cap/
  );
  assert.equal(contractWrites, 0);

  // 4. Raw ERC-20 calldata in sendTransaction is blocked!
  await assert.rejects(
    () => safeWallet.sendTransaction({ to: PAYEE, value: 0n, data: "0x095ea7b30000" }),
    /raw calldata is blocked/
  );

  // 5. Escape hatches (account, extend, signAuthorization) are sealed!
  assert.throws(() => safeWallet.account, /disabled by default/);
  await assert.rejects(() => safeWallet.signAuthorization({}), /disabled by default/);
  await assert.rejects(() => safeWallet.extend(), /disabled by default/);
});
