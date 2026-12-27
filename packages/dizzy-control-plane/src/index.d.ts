export declare const COST_KILL_SWITCH_SCHEMA: string;
export declare const COST_KILL_SWITCH_RECEIPT_SCHEMA: string;
export declare const RUNAWAY_SPIN_RECEIPT_SCHEMA: string;
export declare const X402_PAYMENT_GUARD_RECEIPT_SCHEMA: string;
export declare const WALLET_GUARD_RECEIPT_SCHEMA: string;
export declare const BASE_MAINNET_NETWORK: "eip155:8453";
export declare const BASE_SEPOLIA_NETWORK: "eip155:84532";
export declare const CANONICAL_USDC_BY_NETWORK: Readonly<Record<string, string>>;

export declare class CostKillSwitch {
  constructor(opts?: {
    maxCostPerRequestUsd?: number;
    maxCostPerSessionUsd?: number;
    maxCostPerHourUsd?: number;
    now?: () => Date;
  });
  checkPreflight(args?: { estimatedCostUsd?: number; sessionId?: string; now?: Date | string | number | null }): {
    allowed: boolean;
    state: string;
    reason: string;
    receipt: Record<string, unknown>;
  };
  recordSpend(args?: { actualCostUsd?: number; sessionId?: string; now?: Date | string | number | null }): Record<string, unknown>;
  reset(): void;
  getSnapshot(sessionId?: string): Record<string, unknown>;
}

export declare class RunawayExecutionWatchdog {
  constructor(opts?: {
    sessionId?: string;
    maxSteps?: number;
    maxConsecutiveIdenticalActions?: number;
    cycleDetectionWindow?: number;
    maxStagnantSteps?: number;
    now?: () => Date;
  });
  recordStep(step?: { tool: string; args?: Record<string, unknown>; stateDelta?: Record<string, unknown> | null }): {
    ok: boolean;
    status: string;
    error?: string;
    receipt: Record<string, unknown>;
  };
  reset(): void;
}

export declare class X402GuardError extends Error {
  code: string;
  receipt: Record<string, unknown> | null;
}

export declare function decodePaymentRequiredHeader(headerValue: string | null | undefined): Record<string, unknown> | null;
export declare function decodePaymentResponseHeader(headerValue: string | null | undefined): Record<string, unknown> | null;
export declare function inspectX402Challenge(
  paymentRequired: Record<string, unknown> | null,
  policy?: {
    allowedNetworks?: string[];
    allowedAssetsByNetwork?: Record<string, string>;
    allowedPayees?: string[];
    blockedPayees?: string[];
    maxAmountAtomic?: bigint | string | number;
    assetDecimals?: number;
    requireBazaarExtension?: boolean;
  },
): {
  allowed: boolean;
  selected: Record<string, string> | null;
  estimatedUsd: number;
  hasBazaar: boolean;
  reasons: string[];
  receipt: Record<string, unknown>;
};

export declare function createX402GuardFetch(opts: {
  fetchImpl?: typeof fetch;
  payerFetchImpl: typeof fetch;
  costKillSwitch?: CostKillSwitch | null;
  watchdog?: RunawayExecutionWatchdog | null;
  policy?: Record<string, unknown>;
  sessionId?: string;
  onReceipt?: (receipt: Record<string, unknown>) => void;
}): typeof fetch;

export declare function createControlPlane(opts?: Record<string, unknown>): Record<string, unknown>;
export declare function wrapAgentKitActionProvider<T extends { getActions: (...args: unknown[]) => unknown[] }>(
  actionProvider: T,
  controlPlane: Record<string, unknown>,
  opts?: Record<string, unknown>,
): T;
export declare function wrapLangChainTool<T extends Record<string, unknown>>(
  tool: T,
  controlPlane: Record<string, unknown>,
  opts?: Record<string, unknown>,
): T;
export declare function wrapViemWalletClient<T extends Record<string, unknown>>(
  walletClient: T,
  controlPlane: Record<string, unknown>,
  opts?: Record<string, unknown>,
): T;
