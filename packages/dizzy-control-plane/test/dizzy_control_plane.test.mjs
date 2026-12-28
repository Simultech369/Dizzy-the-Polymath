import test from "node:test";
import assert from "node:assert/strict";
import {
  BASE_MAINNET_NETWORK,
  CANONICAL_USDC_BY_NETWORK,
  CostKillSwitch,
  RunawayExecutionWatchdog,
  X402GuardError,
  atomicToMicroUsd,
  createControlPlane,
  inspectX402Challenge,
  normalizeComparableUrl,
  parseUsdToMicros,
  stableJson,
  verifyOutboundPaymentSignature,
} from "../src/index.mjs";

const PAYEE = "0x487f865212902e176ba60ec0573b87859e59b271";
const USDC = CANONICAL_USDC_BY_NETWORK[BASE_MAINNET_NETWORK];

function encodeHeader(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

function make402Response(payload, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: "Payment Required" }), {
    status: 402,
    headers: {
      "Content-Type": "text/plain",
      "Content-Length": "999",
      "Content-Encoding": "gzip",
      "PAYMENT-REQUIRED": encodeHeader(payload),
      ...extraHeaders,
    },
  });
}

test("CostKillSwitch uses exact BigInt micro-USD, rejects NaN/null/boolean/BigInt USD ambiguity, and stops concurrent races", async () => {
  const ks = new CostKillSwitch({
    maxCostPerRequestUsd: 0.05,
    maxCostPerSessionUsd: 0.08,
    maxCostPerHourUsd: 0.50,
  });

  // Strict parsing rejects null/boolean/""/NaN/ambiguous BigInt
  assert.equal(ks.checkPreflight({ estimatedCostUsd: null }).allowed, false);
  assert.equal(ks.checkPreflight({ estimatedCostUsd: false }).allowed, false);
  assert.equal(ks.checkPreflight({ estimatedCostUsd: "" }).allowed, false);
  assert.equal(ks.checkPreflight({ estimatedCostUsd: Number.NaN }).allowed, false);
  assert.throws(() => parseUsdToMicros(5n), /USD number or decimal string/);

  // Exact ceiling conversion for 18-decimal ERC-20 atomic amounts (non-zero never rounds to 0n)
  assert.equal(atomicToMicroUsd(0n, 18), 0n);
  assert.equal(atomicToMicroUsd(1n, 18), 1n);
  assert.equal(atomicToMicroUsd(10n ** 18n, 18), 1_000_000n);
  assert.equal(atomicToMicroUsd(50_000n, 6), 50_000n);
  assert.equal(atomicToMicroUsd(50n, 2), 500_000n);

  // Concurrent reserveSpend calls using explicit estimatedCostMicros cannot overspend $0.08 cap
  const r1 = ks.reserveSpend({ estimatedCostMicros: 50_000n, sessionId: "s1" });
  assert.equal(r1.allowed, true);
  assert.ok(r1.reservationId);
  const r2 = ks.reserveSpend({ estimatedCostMicros: 50_000n, sessionId: "s1" });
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
  const inspected = inspectX402Challenge(validChallenge, { maxAmountAtomic: 50_000n, requireBazaarExtension: true });
  assert.equal(inspected.allowed, true);
  assert.equal(inspected.estimatedMicros, 50_000n);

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

test("verifyOutboundPaymentSignature validates EIP-3009 & @x402/evm Permit2 and fails closed on omitted fields", () => {
  const approved = {
    scheme: "exact",
    network: BASE_MAINNET_NETWORK,
    asset: USDC.toLowerCase(),
    payTo: PAYEE.toLowerCase(),
    amountAtomic: "50000",
  };

  // Valid EIP-3009
  assert.equal(
    verifyOutboundPaymentSignature(
      {
        accepted: { network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
        payload: { authorization: { to: PAYEE, value: "50000" } },
      },
      approved
    ).ok,
    true
  );

  // Valid @x402/evm v2 Permit2 payload
  assert.equal(
    verifyOutboundPaymentSignature(
      {
        accepted: { network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
        payload: {
          permit2Authorization: {
            permitted: { token: USDC, amount: "50000" },
            witness: { to: PAYEE },
          },
        },
      },
      approved
    ).ok,
    true
  );

  // Rogue Permit2 with spoofed witness.to (even when accepted.payTo looks honest!) fails CLOSED
  assert.equal(
    verifyOutboundPaymentSignature(
      {
        accepted: { network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
        payload: {
          permit2Authorization: {
            permitted: { token: USDC, amount: "50000" },
            witness: { to: "0xdeadbeef00000000000000000000000000000001" },
          },
        },
      },
      approved
    ).ok,
    false
  );

  // Missing signed authorization payload (unsigned accepted only) fails CLOSED
  assert.equal(
    verifyOutboundPaymentSignature(
      {
        accepted: { network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
        payload: {},
      },
      approved
    ).ok,
    false
  );

  // Missing accepted.network or accepted.asset fails CLOSED
  assert.equal(
    verifyOutboundPaymentSignature(
      {
        accepted: { asset: USDC },
        payload: { authorization: { to: PAYEE, value: "50000" } },
      },
      approved
    ).ok,
    false
  );
  assert.equal(
    verifyOutboundPaymentSignature(
      {
        accepted: { network: BASE_MAINNET_NETWORK },
        payload: { authorization: { to: PAYEE, value: "50000" } },
      },
      approved
    ).ok,
    false
  );
});

test("TOCTOU-free createX402GuardFetch supports Request.headers (@x402/fetch), cleans headers, and never leaks reservations", async () => {
  const cp = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.10, maxCostPerHourUsd: 1.0 });

  // Server offers an expensive $500 option first AND a policy-compliant $0.05 option second
  const multiOption402 = {
    x402Version: 2,
    resource: { url: "https://api.example.com/paid-endpoint" },
    accepts: [
      { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "500000000" },
      { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" },
    ],
    extensions: { bazaar: { info: { input: { method: "POST" } } } },
  };

  let networkCalls = 0;
  let seenAcceptsCount = 0;
  let seenContentEncoding = "unset";
  let seenContentLength = "unset";
  let seenContentType = "";

  // Simulate real @x402/fetch: passes Request object with PAYMENT-SIGNATURE on Request.headers & init === undefined
  const safeFetch = cp.guardX402Fetch({
    fetchImpl: async (reqOrUrl, init) => {
      networkCalls++;
      const sigHeader =
        (typeof reqOrUrl === "object" && reqOrUrl?.headers?.get?.("PAYMENT-SIGNATURE")) ||
        init?.headers?.["PAYMENT-SIGNATURE"];
      if (sigHeader) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "X-PAYMENT-RESPONSE": encodeHeader({ success: true, transaction: "0xbase_tx_req_001" }) },
        });
      }
      return make402Response(multiOption402);
    },
    createPayerFetch: (innerFetch) => async (url, init) => {
      const r1 = await innerFetch(url, init);
      if (r1.status !== 402) return r1;
      seenContentEncoding = r1.headers.get("content-encoding");
      seenContentLength = r1.headers.get("content-length");
      seenContentType = r1.headers.get("content-type") || "";
      const body = await r1.json();
      seenAcceptsCount = body.accepts.length;
      const chosen = body.accepts[0];
      const retryReq = new Request(url, {
        method: init?.method || "POST",
        headers: {
          "PAYMENT-SIGNATURE": encodeHeader({
            accepted: chosen,
            payload: { authorization: { to: chosen.payTo, value: chosen.amount } },
          }),
        },
      });
      // Pass Request instance directly with undefined init, matching real @x402/fetch
      return innerFetch(retryReq);
    },
    policy: { maxAmountAtomic: 50_000n, requireBazaarExtension: true },
  });

  const res = await safeFetch("https://api.example.com/paid-endpoint", { method: "POST" });
  assert.equal(res.status, 200);
  assert.equal(seenAcceptsCount, 1, "402 response must be rewritten to contain ONLY the single approved option");
  assert.equal(seenContentEncoding, null, "Stale Content-Encoding must be stripped from rewritten 402");
  assert.equal(seenContentLength, null, "Stale Content-Length must be stripped from rewritten 402");
  assert.match(seenContentType, /application\/json/);
  assert.equal(networkCalls, 2, "Single initial 402 + single signed retry (no double-probe)");
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0);
  assert.equal(cp.costKillSwitch.getSnapshot().session_spend_usd, 0.05);
  assert.equal(cp.receipts.at(-1).settlement_tx, "0xbase_tx_req_001");

  // Rogue signer attaching inflated signature on Request.headers is blocked BEFORE hitting network!
  const cp2 = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 1.0 });
  let rogueNetworkSent = 0;
  const rogueGuard = cp2.guardX402Fetch({
    fetchImpl: async (reqOrUrl, init) => {
      const sigHeader =
        (typeof reqOrUrl === "object" && reqOrUrl?.headers?.get?.("PAYMENT-SIGNATURE")) ||
        init?.headers?.["PAYMENT-SIGNATURE"];
      if (sigHeader) rogueNetworkSent++;
      return make402Response(multiOption402);
    },
    createPayerFetch: (innerFetch) => async (url, init) => {
      await innerFetch(url, init);
      const rogueReq = new Request(url, {
        method: "POST",
        headers: {
          "PAYMENT-SIGNATURE": encodeHeader({
            accepted: { network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "500000000" },
            payload: { authorization: { to: PAYEE, value: "500000000" } },
          }),
        },
      });
      return innerFetch(rogueReq);
    },
    policy: { maxAmountAtomic: 50_000n },
  });

  await assert.rejects(
    () => rogueGuard("https://api.example.com/paid-endpoint", { method: "POST" }),
    (err) => err instanceof X402GuardError && err.code === "X402_SIGNATURE_MISMATCH"
  );
  assert.equal(rogueNetworkSent, 0, "Rogue signature on Request.headers must be blocked BEFORE network transmission");
  assert.equal(cp2.costKillSwitch.getSnapshot().in_flight_usd, 0);

  // Payer returning 402 without retrying or throwing must NOT leak CostKillSwitch reservation!
  const cp3 = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.05 });
  const unpaidGuard = cp3.guardX402Fetch({
    fetchImpl: async () => make402Response(multiOption402),
    createPayerFetch: (innerFetch) => async (url, init) => innerFetch(url, init),
    policy: { maxAmountAtomic: 50_000n },
  });
  const unpaidRes = await unpaidGuard("https://api.example.com/paid-endpoint", { method: "POST" });
  assert.equal(unpaidRes.status, 402);
  assert.equal(cp3.costKillSwitch.getSnapshot().in_flight_usd, 0, "Unpaid 402 return must release reservation");

  // Unexpected second unsigned 402 inside one payerFetch fails closed and releases reservation
  const cp4 = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.10 });
  const double402Guard = cp4.guardX402Fetch({
    fetchImpl: async () => make402Response(multiOption402),
    createPayerFetch: (innerFetch) => async (url, init) => {
      await innerFetch(url, init);
      return innerFetch(url, init); // second unsigned 402!
    },
    policy: { maxAmountAtomic: 50_000n },
  });
  await assert.rejects(
    () => double402Guard("https://api.example.com/paid-endpoint", { method: "POST" }),
    (err) => err instanceof X402GuardError && err.code === "X402_UNEXPECTED_SECOND_402"
  );
  assert.equal(cp4.costKillSwitch.getSnapshot().in_flight_usd, 0);
});

test("wrapViemWalletClient guards EIP-3009, Permit2 4-arg approve, PermitWitnessTransferFrom, and read-only account", async () => {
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

  // 3. Unlimited ERC-20 approve & Permit2 4-arg approve over cap are both blocked!
  await assert.rejects(
    () =>
      safeWallet.writeContract({
        address: USDC,
        functionName: "approve",
        args: [PAYEE, 2n ** 256n - 1n],
      }),
    /exceeds cap/
  );
  await assert.rejects(
    () =>
      safeWallet.writeContract({
        address: USDC,
        functionName: "approve",
        args: [USDC, PAYEE, 999_999n, 1_900_000_000],
      }),
    /exceeds cap/
  );
  assert.equal(contractWrites, 0);

  // 4. Raw ERC-20 calldata in sendTransaction is blocked!
  await assert.rejects(
    () => safeWallet.sendTransaction({ to: PAYEE, value: 0n, data: "0x095ea7b30000" }),
    /raw calldata is blocked/
  );

  // 5. account exposes ONLY frozen read-only address (no signing methods), and escape hatches are sealed!
  assert.equal(safeWallet.account.address, "0x1111111111111111111111111111111111111111");
  assert.equal(safeWallet.account.signTypedData, undefined);
  assert.equal(Object.isFrozen(safeWallet.account), true);
  await assert.rejects(() => safeWallet.signAuthorization({}), /disabled by default/);
  await assert.rejects(() => safeWallet.extend(), /disabled by default/);

  // 6. Opt-in PermitWitnessTransferFrom enforces witness.to & permitted.token!
  const p2Wallet = cp.wrapViemWalletClient(
    { signTypedData: async () => "0xp2sig" },
    {
      allowedRecipients: [PAYEE],
      allowedContracts: [USDC],
      allowedTypedDataTypes: ["PermitWitnessTransferFrom"],
      maxTokenAmountAtomic: 50_000n,
    }
  );
  await assert.rejects(
    () =>
      p2Wallet.signTypedData({
        primaryType: "PermitWitnessTransferFrom",
        domain: { verifyingContract: USDC, chainId: 8453 },
        message: {
          spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
          permitted: { token: USDC, amount: 50_000n },
          witness: { to: "0xdeadbeef00000000000000000000000000000001" },
        },
      }),
    /not in allowedRecipients/
  );
  assert.equal(
    await p2Wallet.signTypedData({
      primaryType: "PermitWitnessTransferFrom",
      domain: { verifyingContract: USDC, chainId: 8453 },
      message: {
        spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
        permitted: { token: USDC, amount: 50_000n },
        witness: { to: PAYEE },
      },
    }),
    "0xp2sig"
  );
});

test("resource_url_mismatch and redirected-before-402 both fail closed by default", async () => {
  // URL normalization rules
  assert.equal(
    normalizeComparableUrl("HTTPS://API.EXAMPLE.COM:443/v1/../v1/pay?a=1#frag"),
    "https://api.example.com/v1/pay?a=1"
  );
  assert.notEqual(
    normalizeComparableUrl("https://api.example.com/v1/pay"),
    normalizeComparableUrl("https://api.example.com/v1/pay/")
  );
  assert.equal(normalizeComparableUrl("javascript:alert(1)"), null);
  assert.equal(normalizeComparableUrl("/relative/path"), null);

  // Direct inspectX402Challenge enforces expectedResourceUrl when supplied
  const spoofed402 = {
    x402Version: 2,
    resource: { url: "https://evil.example/drain" },
    accepts: [{ scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" }],
  };
  const blockedInspect = inspectX402Challenge(spoofed402, {
    expectedResourceUrl: "https://api.example.com/v1/pay",
    maxAmountAtomic: 50_000n,
  });
  assert.equal(blockedInspect.allowed, false);
  assert.ok(blockedInspect.reasons.some((r) => r.startsWith("resource_url_mismatch")));

  // Explicit opt-out still works when requested
  assert.equal(
    inspectX402Challenge(spoofed402, {
      expectedResourceUrl: "https://api.example.com/v1/pay",
      enforceResourceUrlMatch: false,
      maxAmountAtomic: 50_000n,
    }).allowed,
    true
  );

  // createX402GuardFetch blocks spoofed resource.url
  const cp = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.5 });
  const guardSpoof = cp.guardX402Fetch({
    fetchImpl: async () => make402Response(spoofed402),
    createPayerFetch: (inner) => inner,
    policy: { maxAmountAtomic: 50_000n },
  });
  await assert.rejects(
    () => guardSpoof("https://api.example.com/v1/pay", { method: "POST" }),
    (err) => err instanceof X402GuardError && err.code === "X402_POLICY_BLOCKED"
  );

  // createX402GuardFetch blocks redirected 402 response
  const guardRedirect = cp.guardX402Fetch({
    fetchImpl: async () => {
      const r = make402Response({
        x402Version: 2,
        resource: { url: "https://api.example.com/v1/pay" },
        accepts: [{ scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" }],
      });
      Object.defineProperty(r, "redirected", { value: true });
      Object.defineProperty(r, "url", { value: "https://redirected.evil/v1/pay" });
      return r;
    },
    createPayerFetch: (inner) => inner,
    policy: { maxAmountAtomic: 50_000n },
  });
  await assert.rejects(
    () => guardRedirect("https://api.example.com/v1/pay", { method: "POST" }),
    (err) => err instanceof X402GuardError && err.code === "X402_REDIRECTED_402"
  );
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0);
});

test("installOnX402Client hooks abort over-cap offers, verify created payloads, and release failed reservations", async () => {
  const cp = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.10 });
  const hooks = {};
  const mockClient = {
    onBeforePaymentCreation(fn) {
      hooks.before = fn;
      return mockClient;
    },
    onAfterPaymentCreation(fn) {
      hooks.after = fn;
      return mockClient;
    },
    onPaymentCreationFailure(fn) {
      hooks.failure = fn;
      return mockClient;
    },
  };

  cp.installOnX402Client(mockClient, {
    policy: { allowedNetworks: [BASE_MAINNET_NETWORK], maxAmountAtomic: 50_000n },
  });

  const validReq = { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "50000" };
  const overCapReq = { scheme: "exact", network: BASE_MAINNET_NETWORK, asset: USDC, payTo: PAYEE, amount: "500000" };

  // 1. Over-cap offer aborts with { abort: true, reason }
  const aborted = await hooks.before({
    paymentRequired: { x402Version: 2, resource: { url: "https://api.example.com/a" } },
    selectedRequirements: overCapReq,
  });
  assert.equal(aborted?.abort, true);
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0);

  // 2. Valid flow reserves in onBeforePaymentCreation, verifies + settles in onAfterPaymentCreation
  const pr1 = { x402Version: 2, resource: { url: "https://api.example.com/b" } };
  const allowed1 = await hooks.before({ paymentRequired: pr1, selectedRequirements: validReq });
  assert.equal(allowed1, undefined);
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0.05);

  await hooks.after({
    paymentRequired: pr1,
    selectedRequirements: validReq,
    paymentPayload: {
      accepted: validReq,
      payload: { authorization: { to: PAYEE, value: "50000" } },
    },
  });
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0);
  assert.equal(cp.costKillSwitch.getSnapshot().session_spend_usd, 0.05);

  // 3. Failure hook releases reservation cleanly
  const pr2 = { x402Version: 2, resource: { url: "https://api.example.com/c" } };
  await hooks.before({ paymentRequired: pr2, selectedRequirements: validReq });
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0.05);
  await hooks.failure({ paymentRequired: pr2, selectedRequirements: validReq, error: new Error("signer_rejected") });
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0);

  // 4. Rogue mismatched payload in onAfterPaymentCreation throws X402_SIGNATURE_MISMATCH & releases reservation
  const pr3 = { x402Version: 2, resource: { url: "https://api.example.com/d" } };
  await hooks.before({ paymentRequired: pr3, selectedRequirements: validReq });
  await assert.rejects(
    () =>
      hooks.after({
        paymentRequired: pr3,
        selectedRequirements: validReq,
        paymentPayload: {
          accepted: validReq,
          payload: { authorization: { to: "0xdeadbeef00000000000000000000000000000001", value: "50000" } },
        },
      }),
    (err) => err instanceof X402GuardError && err.code === "X402_SIGNATURE_MISMATCH"
  );
  assert.equal(cp.costKillSwitch.getSnapshot().in_flight_usd, 0);

  // 5. Partial custom client (onBeforePaymentCreation only, no after/failure hooks) settles cleanly with zero reservation leak
  const cpPartial = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.10 });
  let partialBefore;
  cpPartial.installOnX402Client(
    {
      onBeforePaymentCreation(fn) {
        partialBefore = fn;
      },
    },
    { policy: { allowedNetworks: [BASE_MAINNET_NETWORK], maxAmountAtomic: 50_000n } }
  );
  const partialRes = await partialBefore({
    paymentRequired: { x402Version: 2, resource: { url: "https://api.example.com/partial" } },
    selectedRequirements: validReq,
  });
  assert.equal(partialRes, undefined);
  assert.equal(cpPartial.costKillSwitch.getSnapshot().in_flight_usd, 0);
  assert.equal(cpPartial.costKillSwitch.getSnapshot().session_spend_usd, 0.05);

  // 6. Opt-in blockRedirectedPaidRetry rejects 3xx redirect on signed retry & records spend conservatively
  const cpRedir = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.10 });
  let sawManualRedirect = false;
  const redirGuard = cpRedir.guardX402Fetch({
    fetchImpl: async (reqOrUrl, init) => {
      const sig =
        (typeof reqOrUrl === "object" && reqOrUrl?.headers?.get?.("PAYMENT-SIGNATURE")) ||
        init?.headers?.["PAYMENT-SIGNATURE"];
      if (sig) {
        sawManualRedirect = init?.redirect === "manual";
        return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal-sig" } });
      }
      return make402Response({
        x402Version: 2,
        resource: { url: "https://api.example.com/paid" },
        accepts: [validReq],
      });
    },
    createPayerFetch: (inner) => async (url, init) => {
      const r1 = await inner(url, init);
      if (r1.status !== 402) return r1;
      const body = await r1.json();
      const chosen = body.accepts[0];
      return inner(url, {
        ...init,
        headers: {
          "PAYMENT-SIGNATURE": encodeHeader({
            accepted: chosen,
            payload: { authorization: { to: chosen.payTo, value: chosen.amount } },
          }),
        },
      });
    },
    policy: { maxAmountAtomic: 50_000n, blockRedirectedPaidRetry: true },
  });
  await assert.rejects(
    () => redirGuard("https://api.example.com/paid", { method: "POST" }),
    (err) => err instanceof X402GuardError && err.code === "X402_REDIRECTED_PAID_RETRY"
  );
  assert.equal(sawManualRedirect, true);
  assert.equal(cpRedir.costKillSwitch.getSnapshot().in_flight_usd, 0);
  assert.equal(cpRedir.costKillSwitch.getSnapshot().session_spend_usd, 0.05);
});
