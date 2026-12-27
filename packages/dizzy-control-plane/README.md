# `@simultech369/dizzy-control-plane`

Zero-dependency, fail-closed safety control plane and **x402 v2 payment interceptor** for autonomous AI agents on Base (compatible with `@x402/fetch`, Coinbase AgentKit, LangChain, and standalone `viem`/`ethers` wallets).

## Why This Exists

Autonomous agents holding on-chain wallets fail in predictable ways:
1. **Runaway tool loops & paid-retry draining** (retrying `402` or tool calls until a wallet empties)
2. **Unbounded spend & spoofed `402` challenges** (signing EIP-3009 authorizations for fake token contracts, unexpected networks, or inflated prices)
3. **Zero auditability** when an agent spends funds or hits a guardrail

`@simultech369/dizzy-control-plane` adds **zero runtime dependencies** (`"dependencies": {}`) and enforces hard, deterministic ceilings with SHA-256 receipts (`dizzy.*.v1`).

## Features

- **`CostKillSwitch`** (`src/cost_kill_switch.mjs`): Fail-closed per-request, per-session, and rolling 1-hour USD caps.
- **`RunawayExecutionWatchdog`** (`src/runaway_watchdog.mjs`): Halts identical action spinning, `A -> B -> A -> B` cyclic thrashing, zero-progress stagnation, and hard step ceilings.
- **Native x402 v2 Payment Guard** (`src/x402_guard.mjs`): Decodes `PAYMENT-REQUIRED` (including `extensions.bazaar`), `PAYMENT-SIGNATURE` (EIP-3009 `authorization` and `@x402/evm` Permit2 `permit2Authorization`), and `PAYMENT-RESPONSE` / `X-PAYMENT-RESPONSE`; enforces canonical Base Mainnet/Sepolia USDC allowlists, payee allowlists, exact BigInt spend caps, and `CostKillSwitch` + `RunawayExecutionWatchdog` checks **before** invoking your x402 signer or transmitting signed headers.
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

## x402 Foundation Integration Reference

- **x402 header & extension parsing / policy enforcement:** [`src/x402_guard.mjs`](./src/x402_guard.mjs) (`decodePaymentRequiredHeader`, `decodePaymentResponseHeader`, `inspectX402Challenge`, `createX402GuardFetch`)

## Test

```bash
npm test
```

## License

ISC
