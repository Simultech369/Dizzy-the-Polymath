# `@simultech369/dizzy-control-plane`

[![x402 Community Tools](https://img.shields.io/badge/x402_Foundation-Community_Tools_Listed-0052FF?style=flat)](https://github.com/x402-foundation/community-tools/pull/20)
[![npm version](https://img.shields.io/badge/npm-0.2.0-CB3837?style=flat&logo=npm&logoColor=white)](https://www.npmjs.com/package/@simultech369/dizzy-control-plane)

Zero-dependency, fail-closed safety control plane and **x402 v2 payment interceptor** for autonomous AI agents on Base (compatible with `@x402/fetch`, Coinbase AgentKit, LangChain, and standalone `viem`/`ethers` wallets). Listed in the official [`x402-foundation/community-tools`](https://github.com/x402-foundation/community-tools/pull/20) directory.

## Why This Exists

Autonomous agents holding on-chain wallets fail in predictable ways:
1. **Runaway tool loops & paid-retry draining** (retrying `402` or tool calls until a wallet empties)
2. **Unbounded spend & spoofed `402` challenges** (signing EIP-3009 authorizations for fake token contracts, unexpected networks, or inflated prices)
3. **Zero auditability** when an agent spends funds or hits a guardrail

`@simultech369/dizzy-control-plane` adds **zero runtime dependencies** (`"dependencies": {}`) and enforces hard, deterministic ceilings with SHA-256 receipts (`dizzy.*.v1`).

## Features

- **`CostKillSwitch`** (`src/cost_kill_switch.mjs`): Fail-closed per-request, per-session, and rolling 1-hour USD caps.
- **`RunawayExecutionWatchdog`** (`src/runaway_watchdog.mjs`): Halts identical action spinning, `A -> B -> A -> B` cyclic thrashing, zero-progress stagnation, and hard step ceilings.
- **Native x402 v2 Payment Guard** (`src/x402_guard.mjs`):
  - **`createX402GuardFetch`:** TOCTOU-free `@x402/fetch` wrapper enforcing strict `resource.url` binding (`normalizeComparableUrl`), blocking redirected `402` responses (`blockRedirected402`), pinning `402` challenges to a single policy-compliant option, verifying outbound `PAYMENT-SIGNATURE` / `X-PAYMENT` headers (both EIP-3009 `payload.authorization` and `@x402/evm` Permit2 `payload.permit2Authorization`, across `Request.headers` and `init.headers`), and decoding `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE`.
  - **`installOnX402Client`:** Native `@x402/core` `x402Client` lifecycle hook adapter (`onBeforePaymentCreation`, `onAfterPaymentCreation`, `onPaymentCreationFailure`) for `@x402/axios`, MCP, and non-`fetch` transports.
- **Drop-In Adapters** (`src/adapters.mjs`):
  - `wrapAgentKitActionProvider()` — Coinbase AgentKit
  - `wrapLangChainTool()` — LangChain tools
  - `wrapViemWalletClient()` — `viem` / `ethers` (`sendTransaction`, `writeContract`, and EIP-3009 `TransferWithAuthorization` `signTypedData` caps)

## Quick Start (x402 v2 Guard on Base Mainnet)

```js
import { wrapFetchWithPayment } from "@x402/fetch";
import { createControlPlane, BASE_MAINNET_NETWORK } from "@simultech369/dizzy-control-plane";

const controlPlane = createControlPlane({
  maxCostPerRequestUsd: 0.05,
  maxCostPerSessionUsd: 0.50,
  maxCostPerHourUsd: 2.00,
});

const safeX402Fetch = controlPlane.guardX402Fetch({
  // TOCTOU-free single-request lifecycle: guard rewrites 402 to the single approved option
  // and verifies outbound PAYMENT-SIGNATURE (both Request.headers and init.headers) before transmission
  createPayerFetch: (innerFetch) => wrapFetchWithPayment(innerFetch, x402Client),
  policy: {
    allowedNetworks: [BASE_MAINNET_NETWORK],
    maxAmountAtomic: 50_000n, // $0.05 canonical Base USDC
    requireBazaarExtension: true,
  },
});

const res = await safeX402Fetch("https://api.example.com/paid-endpoint", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ query: "example" }),
});
```

### Native `@x402/core` `x402Client` Lifecycle Hook (`@x402/axios`, MCP, or custom transports)

```js
import { x402Client } from "@x402/core/client";
import { createControlPlane, BASE_MAINNET_NETWORK } from "@simultech369/dizzy-control-plane";

const client = new x402Client();
const controlPlane = createControlPlane({ maxCostPerRequestUsd: 0.05, maxCostPerSessionUsd: 0.50 });

controlPlane.installOnX402Client(client, {
  policy: {
    allowedNetworks: [BASE_MAINNET_NETWORK],
    maxAmountAtomic: 50_000n,
  },
});
```

*(Use either `guardX402Fetch` for `@x402/fetch` or `installOnX402Client` for `@x402/axios`/MCP — if combining both on the same `controlPlane`, pass `costKillSwitch: null` to `installOnX402Client` so budget is reserved once.)*

## Runnable Zero-Cost Local Demo

```bash
node examples/x402-local-demo.mjs
```

## x402 Foundation Integration Reference

- **x402 header & extension parsing / policy enforcement / lifecycle hooks:** [`src/x402_guard.mjs`](./src/x402_guard.mjs) (`decodePaymentRequiredHeader`, `decodePaymentResponseHeader`, `inspectX402Challenge`, `verifyOutboundPaymentSignature`, `createX402GuardFetch`, `installOnX402Client`)

## Clean-Room Attribution & References

All code in `@simultech369/dizzy-control-plane` is written clean-room under the ISC license with zero runtime dependencies. Architectural design and threat-modeling references:

- **x402 v2 Specification & `@x402/core` Client Lifecycle Hooks (`onBeforePaymentCreation` / `onAfterPaymentCreation` / `onPaymentCreationFailure`):** [`x402-foundation/x402`](https://github.com/x402-foundation/x402) (Apache-2.0)
- **Resource-URL binding & redirect-before-402 threat model:** Informed by ecosystem threat analysis in [`TKCollective/tanilo-x402-guard`](https://github.com/TKCollective/tanilo-x402-guard) (Apache-2.0)
- **Pre-payment hook ergonomics (`{ abort: true, reason }`):** Informed by [`AffixIO/SDK`](https://github.com/AffixIO/SDK/tree/main/examples/x402-before-pay)

## Test

```bash
npm test
```

## License

ISC
