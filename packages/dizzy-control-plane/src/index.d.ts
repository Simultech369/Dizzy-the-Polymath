export declare const COST_KILL_SWITCH_SCHEMA: string;
export declare const COST_KILL_SWITCH_RECEIPT_SCHEMA: string;
export declare const MICRO_USD_SCALE: bigint;
export declare const DEFAULT_COST_LIMITS: Readonly<{
  maxCostPerRequestUsd: number;
  maxCostPerSessionUsd: number;
  maxCostPerHourUsd: number;
}>;
export declare const RUNAWAY_SPIN_RECEIPT_SCHEMA: string;
export declare const X402_PAYMENT_GUARD_RECEIPT_SCHEMA: string;
export declare const WALLET_GUARD_RECEIPT_SCHEMA: string;
export declare const BASE_MAINNET_NETWORK: "eip155:8453";
export declare const BASE_SEPOLIA_NETWORK: "eip155:84532";
export declare const CANONICAL_USDC_BY_NETWORK: Readonly<Record<string, string>>;

export declare function atomicToMicroUsd(atomicAmount: bigint, decimals?: number): bigint;
export declare function parseUsdToMicros(raw: number | string, fieldName?: string): bigint;
export declare function microsToUsdNumber(micros: bigint): number;
export declare function sha256Hex(value: unknown): string;
export declare function stableJson(value: unknown): string;

export interface CostPreflightResult {
  allowed: boolean;
  state: string;
  reason: string;
  receipt: Record<string, unknown>;
  reservationId: string | null;
}

export declare class CostKillSwitch {
  maxCostPerRequestMicros: bigint;
  maxCostPerSessionMicros: bigint;
  maxCostPerHourMicros: bigint;
  maxCostPerRequestUsd: number;
  maxCostPerSessionUsd: number;
  maxCostPerHourUsd: number;
  state: "ACTIVE" | "TRIPPED";
  tripReason: string | null;
  trippedAt: string | null;

  constructor(opts?: {
    maxCostPerRequestUsd?: number | string;
    maxCostPerSessionUsd?: number | string;
    maxCostPerHourUsd?: number | string;
    now?: () => Date;
  });
  checkPreflight(args?: {
    estimatedCostUsd?: number | string;
    estimatedCostMicros?: bigint;
    sessionId?: string;
    now?: Date | string | number | null;
  }): CostPreflightResult;
  reserveSpend(args?: {
    estimatedCostUsd?: number | string;
    estimatedCostMicros?: bigint;
    sessionId?: string;
    now?: Date | string | number | null;
  }): CostPreflightResult;
  settleReservation(
    reservationId: string,
    args?: {
      actualCostUsd?: number | string;
      actualCostMicros?: bigint;
      now?: Date | string | number | null;
    },
  ): Record<string, unknown>;
  releaseReservation(reservationId: string): boolean;
  recordSpend(args?: {
    actualCostUsd?: number | string;
    actualCostMicros?: bigint;
    sessionId?: string;
    now?: Date | string | number | null;
  }): Record<string, unknown>;
  reset(): void;
  getSnapshot(sessionId?: string): Record<string, unknown>;
}

export declare class RunawayExecutionWatchdog {
  sessionId: string;
  status: "ACTIVE" | "TRIPPED";
  tripReason: string | null;
  lastReceipt: Record<string, unknown> | null;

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
  constructor(message: string, opts?: { code?: string; receipt?: Record<string, unknown> | null });
}

export interface X402SelectedOption {
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  amountAtomic: string;
}

export interface X402GuardPolicy {
  allowedNetworks?: string[];
  allowedAssetsByNetwork?: Record<string, string>;
  allowedPayees?: string[];
  blockedPayees?: string[];
  maxAmountAtomic?: bigint | string | number;
  assetDecimals?: number;
  requireBazaarExtension?: boolean;
  expectedResourceUrl?: string;
  enforceResourceUrlMatch?: boolean;
  blockRedirected402?: boolean;
  blockRedirectedPaidRetry?: boolean;
}

export interface X402InspectionResult {
  allowed: boolean;
  selected: X402SelectedOption | null;
  matchedRawOption: Record<string, unknown> | null;
  estimatedMicros: bigint;
  estimatedUsd: number;
  hasBazaar: boolean;
  reasons: string[];
  receipt: Record<string, unknown>;
}

export interface X402GuardFetchOptions {
  fetchImpl?: typeof fetch;
  createPayerFetch?: (innerFetch: typeof fetch) => typeof fetch;
  payerFetchImpl?: typeof fetch;
  costKillSwitch?: CostKillSwitch | null;
  watchdog?: RunawayExecutionWatchdog | null;
  policy?: X402GuardPolicy;
  sessionId?: string;
  onReceipt?: (receipt: Record<string, unknown>) => void;
}

export interface X402ClientHookTarget {
  onBeforePaymentCreation: (
    hook: (context: {
      paymentRequired?: Record<string, unknown>;
      selectedRequirements?: Record<string, unknown>;
    }) => Promise<void | { abort: true; reason: string }>,
  ) => unknown;
  onAfterPaymentCreation?: (
    hook: (context: {
      paymentRequired?: Record<string, unknown>;
      selectedRequirements?: Record<string, unknown>;
      paymentPayload?: Record<string, unknown>;
    }) => Promise<void>,
  ) => unknown;
  onPaymentCreationFailure?: (
    hook: (context: {
      paymentRequired?: Record<string, unknown>;
      selectedRequirements?: Record<string, unknown>;
      error?: Error;
      paymentPayload?: Record<string, unknown>;
    }) => Promise<void>,
  ) => unknown;
}

export interface InstallOnX402ClientOptions {
  costKillSwitch?: CostKillSwitch | null;
  watchdog?: RunawayExecutionWatchdog | null;
  policy?: X402GuardPolicy;
  sessionId?: string;
  onReceipt?: (receipt: Record<string, unknown>) => void;
}

export declare function normalizeComparableUrl(rawUrl: string | null | undefined): string | null;
export declare function decodePaymentRequiredHeader(headerValue: string | null | undefined): Record<string, unknown> | null;
export declare function decodePaymentSignatureHeader(headerValue: string | null | undefined): Record<string, unknown> | null;
export declare function decodePaymentResponseHeader(headerValue: string | null | undefined): Record<string, unknown> | null;
export declare function inspectX402Challenge(
  paymentRequired: Record<string, unknown> | null,
  policy?: X402GuardPolicy,
): X402InspectionResult;
export declare function verifyOutboundPaymentSignature(
  sigPayload: Record<string, unknown> | null,
  approvedOption: X402SelectedOption,
): { ok: boolean; reason: string };

export declare function createX402GuardFetch(opts: X402GuardFetchOptions): typeof fetch;
export declare function installOnX402Client(
  x402Client: X402ClientHookTarget,
  opts?: InstallOnX402ClientOptions,
): {
  installed: true;
  hooks: {
    beforePaymentCreation: (context?: Record<string, unknown>) => Promise<void | { abort: true; reason: string }>;
    afterPaymentCreation: (context?: Record<string, unknown>) => Promise<void>;
    paymentCreationFailure: (context?: Record<string, unknown>) => Promise<void>;
  };
};

export interface WalletGuardOptions {
  maxNativeValueWei?: bigint | number | string;
  maxTokenAmountAtomic?: bigint | number | string;
  maxEip3009Atomic?: bigint | number | string;
  tokenDecimals?: number;
  allowedRecipients?: string[];
  allowedContracts?: string[];
  allowedChainIds?: Array<number | string>;
  allowedTypedDataTypes?: string[];
  allowRawCalldata?: boolean;
  allowArbitraryWriteContract?: boolean;
  allowedEscapeHatches?: string[];
}

export interface ControlPlane {
  sessionId: string;
  costKillSwitch: CostKillSwitch;
  watchdog: RunawayExecutionWatchdog;
  receipts: Record<string, unknown>[];
  onReceipt: (receipt: Record<string, unknown>) => void;
  guardX402Fetch(x402Opts?: Omit<X402GuardFetchOptions, "onReceipt">): typeof fetch;
  installOnX402Client(
    x402Client: X402ClientHookTarget,
    hookOpts?: Omit<InstallOnX402ClientOptions, "onReceipt">,
  ): ReturnType<typeof installOnX402Client>;
  wrapAgentKitActionProvider<T extends { getActions: (...args: unknown[]) => unknown[] }>(
    provider: T,
    wrapOpts?: {
      estimateCostUsd?: (actionName: string, args: unknown) => number | string;
      hasStateDelta?: (actionName: string, args: unknown) => Record<string, unknown> | null;
    },
  ): T;
  wrapLangChainTool<T extends Record<string, unknown>>(
    tool: T,
    wrapOpts?: { estimateCostUsd?: (toolName: string, input: unknown) => number | string },
  ): T;
  wrapViemWalletClient<T extends Record<string, unknown>>(walletClient: T, wrapOpts?: WalletGuardOptions): T;
}

export declare function createControlPlane(opts?: {
  sessionId?: string;
  maxCostPerRequestUsd?: number | string;
  maxCostPerSessionUsd?: number | string;
  maxCostPerHourUsd?: number | string;
  costLimits?: {
    maxCostPerRequestUsd?: number | string;
    maxCostPerSessionUsd?: number | string;
    maxCostPerHourUsd?: number | string;
    now?: () => Date;
  };
  watchdog?: {
    maxSteps?: number;
    maxConsecutiveIdenticalActions?: number;
    cycleDetectionWindow?: number;
    maxStagnantSteps?: number;
    now?: () => Date;
  };
  onReceipt?: (receipt: Record<string, unknown>) => void;
}): ControlPlane;

export declare function wrapAgentKitActionProvider<T extends { getActions: (...args: unknown[]) => unknown[] }>(
  actionProvider: T,
  controlPlane: Pick<ControlPlane, "costKillSwitch" | "watchdog" | "sessionId" | "onReceipt">,
  opts?: {
    estimateCostUsd?: (actionName: string, args: unknown) => number | string;
    hasStateDelta?: (actionName: string, args: unknown) => Record<string, unknown> | null;
  },
): T;
export declare function wrapLangChainTool<T extends Record<string, unknown>>(
  tool: T,
  controlPlane: Pick<ControlPlane, "costKillSwitch" | "watchdog" | "sessionId" | "onReceipt">,
  opts?: { estimateCostUsd?: (toolName: string, input: unknown) => number | string },
): T;
export declare function wrapViemWalletClient<T extends Record<string, unknown>>(
  walletClient: T,
  controlPlane: Pick<ControlPlane, "costKillSwitch" | "watchdog" | "sessionId" | "onReceipt">,
  opts?: WalletGuardOptions,
): T;
