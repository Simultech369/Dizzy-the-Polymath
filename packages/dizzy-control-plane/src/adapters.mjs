import { CostKillSwitch, atomicToMicroUsd, sha256Hex } from "./cost_kill_switch.mjs";
import { RunawayExecutionWatchdog } from "./runaway_watchdog.mjs";
import { createX402GuardFetch, installOnX402Client } from "./x402_guard.mjs";

export const WALLET_GUARD_RECEIPT_SCHEMA = "dizzy.wallet_guard_receipt.v1";

const DEFAULT_ALLOWED_TYPED_DATA_TYPES = Object.freeze([
  "TransferWithAuthorization",
  "ReceiveWithAuthorization",
]);

const TOKEN_MUTATION_FUNCTIONS = new Set([
  "approve",
  "increaseallowance",
  "transfer",
  "transferfrom",
  "permit",
  "transferwithauthorization",
  "receivewithauthorization",
]);

const BLOCKED_WALLET_ESCAPE_HATCHES = new Set([
  "account",
  "extend",
  "sendCalls",
  "sendTransactionSync",
  "sendRawTransaction",
  "signTransaction",
  "signMessage",
  "signAuthorization",
  "deployContract",
]);

function parseSafeNonNegativeBigInt(raw, label) {
  if (typeof raw === "bigint") {
    if (raw < 0n) throw new Error(`${label} must be non-negative.`);
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new Error(`${label} must be a non-negative integer.`);
    }
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^0x[0-9a-fA-F]{1,64}$/.test(trimmed) || /^[0-9]{1,78}$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  throw new Error(`${label} must be a valid non-negative BigInt/integer.`);
}

/**
 * Unified local-first control plane facade combining CostKillSwitch,
 * RunawayExecutionWatchdog, and native x402 v2 payment interception.
 */
export function createControlPlane(opts = {}) {
  const sessionId = opts.sessionId || "default_session";
  const costKillSwitch = new CostKillSwitch(opts.costLimits || opts);
  const watchdog = new RunawayExecutionWatchdog({ ...(opts.watchdog || {}), sessionId });
  const receipts = [];
  const onReceipt = (receipt) => {
    receipts.push(receipt);
    if (typeof opts.onReceipt === "function") opts.onReceipt(receipt);
  };

  return {
    sessionId,
    costKillSwitch,
    watchdog,
    receipts,
    onReceipt,
    guardX402Fetch(x402Opts = {}) {
      return createX402GuardFetch({
        ...x402Opts,
        costKillSwitch: x402Opts.costKillSwitch === undefined ? costKillSwitch : x402Opts.costKillSwitch,
        watchdog: x402Opts.watchdog === undefined ? watchdog : x402Opts.watchdog,
        sessionId: x402Opts.sessionId || sessionId,
        onReceipt,
      });
    },
    installOnX402Client(x402Client, hookOpts = {}) {
      return installOnX402Client(x402Client, {
        ...hookOpts,
        costKillSwitch: hookOpts.costKillSwitch === undefined ? costKillSwitch : hookOpts.costKillSwitch,
        watchdog: hookOpts.watchdog === undefined ? watchdog : hookOpts.watchdog,
        sessionId: hookOpts.sessionId || sessionId,
        onReceipt,
      });
    },
    wrapAgentKitActionProvider(provider, wrapOpts = {}) {
      return wrapAgentKitActionProvider(provider, { costKillSwitch, watchdog, sessionId, onReceipt }, wrapOpts);
    },
    wrapLangChainTool(tool, wrapOpts = {}) {
      return wrapLangChainTool(tool, { costKillSwitch, watchdog, sessionId, onReceipt }, wrapOpts);
    },
    wrapViemWalletClient(walletClient, wrapOpts = {}) {
      return wrapViemWalletClient(walletClient, { costKillSwitch, watchdog, sessionId, onReceipt }, wrapOpts);
    },
  };
}

/**
 * Drop-in wrapper for Coinbase AgentKit ActionProviders (`getActions()` returning `{ name, invoke }`).
 * Uses atomic `reserveSpend` / `settleReservation` and never silently coerces NaN/null estimates to 0.
 */
export function wrapAgentKitActionProvider(actionProvider, controlPlane, opts = {}) {
  if (!actionProvider || typeof actionProvider.getActions !== "function") {
    throw new Error("wrapAgentKitActionProvider expects an object with getActions().");
  }
  const estimateCostUsd = opts.estimateCostUsd || (() => 0);

  return {
    ...actionProvider,
    getActions(...getArgs) {
      const actions = actionProvider.getActions(...getArgs);
      return actions.map((action) => ({
        ...action,
        async invoke(args, ...rest) {
          const est = estimateCostUsd(action.name, args);
          if (controlPlane.watchdog) {
            const step = controlPlane.watchdog.recordStep({
              tool: `agentkit:${action.name}`,
              args,
              stateDelta: opts.hasStateDelta ? opts.hasStateDelta(action.name, args) : { invoked: action.name },
            });
            if (!step.ok) {
              controlPlane.onReceipt?.(step.receipt);
              throw new Error(`Dizzy Watchdog blocked AgentKit action '${action.name}': ${step.error}`);
            }
          }
          let reservationId = null;
          if (controlPlane.costKillSwitch) {
            const res = controlPlane.costKillSwitch.reserveSpend({
              estimatedCostUsd: est,
              sessionId: controlPlane.sessionId,
            });
            if (!res.allowed) {
              controlPlane.onReceipt?.(res.receipt);
              throw new Error(`Dizzy CostKillSwitch blocked AgentKit action '${action.name}': ${res.reason}`);
            }
            reservationId = res.reservationId;
          }
          try {
            const result = await action.invoke(args, ...rest);
            if (controlPlane.costKillSwitch && reservationId) {
              const rec = controlPlane.costKillSwitch.settleReservation(reservationId);
              controlPlane.onReceipt?.(rec);
            }
            return result;
          } catch (err) {
            if (controlPlane.costKillSwitch && reservationId) {
              controlPlane.costKillSwitch.releaseReservation(reservationId);
            }
            throw err;
          }
        },
      }));
    },
  };
}

/**
 * Drop-in wrapper for LangChain Tool / DynamicStructuredTool (`invoke`, `call`, or `_call`).
 */
export function wrapLangChainTool(tool, controlPlane, opts = {}) {
  if (!tool || typeof tool !== "object") {
    throw new Error("wrapLangChainTool expects a LangChain tool object.");
  }
  const toolName = String(tool.name || "langchain_tool");
  const estimateCostUsd = opts.estimateCostUsd || (() => 0);

  async function guardedCall(fn, input, ...rest) {
    const est = estimateCostUsd(toolName, input);
    if (controlPlane.watchdog) {
      const step = controlPlane.watchdog.recordStep({
        tool: `langchain:${toolName}`,
        args: typeof input === "object" ? input : { input },
        stateDelta: { invoked: toolName },
      });
      if (!step.ok) {
        controlPlane.onReceipt?.(step.receipt);
        throw new Error(`Dizzy Watchdog blocked LangChain tool '${toolName}': ${step.error}`);
      }
    }
    let reservationId = null;
    if (controlPlane.costKillSwitch) {
      const res = controlPlane.costKillSwitch.reserveSpend({
        estimatedCostUsd: est,
        sessionId: controlPlane.sessionId,
      });
      if (!res.allowed) {
        controlPlane.onReceipt?.(res.receipt);
        throw new Error(`Dizzy CostKillSwitch blocked LangChain tool '${toolName}': ${res.reason}`);
      }
      reservationId = res.reservationId;
    }
    try {
      const result = await fn.call(tool, input, ...rest);
      if (controlPlane.costKillSwitch && reservationId) {
        const rec = controlPlane.costKillSwitch.settleReservation(reservationId);
        controlPlane.onReceipt?.(rec);
      }
      return result;
    } catch (err) {
      if (controlPlane.costKillSwitch && reservationId) {
        controlPlane.costKillSwitch.releaseReservation(reservationId);
      }
      throw err;
    }
  }

  return new Proxy(tool, {
    get(target, prop, receiver) {
      if (prop === "invoke" && typeof target.invoke === "function") {
        return (input, ...rest) => guardedCall(target.invoke, input, ...rest);
      }
      if (prop === "call" && typeof target.call === "function") {
        return (input, ...rest) => guardedCall(target.call, input, ...rest);
      }
      if (prop === "_call" && typeof target._call === "function") {
        return (input, ...rest) => guardedCall(target._call, input, ...rest);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

/**
 * Fail-closed wrapper for standalone `viem` WalletClient or `ethers` Signer.
 *
 * Security invariants enforced by default:
 *  - `sendTransaction`: caps native ETH value, checks `allowedRecipients`, blocks raw calldata (`tx.data`/`tx.input`) unless `allowRawCalldata: true`
 *  - `writeContract`: enforces token amount & recipient/spender caps on ERC-20/Permit2 mutations (`approve`, `transfer`, `transferFrom`, `permit`, etc.); blocks arbitrary unknown contract calls unless `allowArbitraryWriteContract: true`
 *  - `signTypedData`: fails CLOSED on unknown `primaryType`s (only allows `allowedTypedDataTypes`, defaulting to EIP-3009 `TransferWithAuthorization` / `ReceiveWithAuthorization`), checks domain `verifyingContract` / `chainId` when configured, enforces `maxTokenAmountAtomic` & `allowedRecipients`, and runs `watchdog` + `costKillSwitch`
 *  - Seals escape hatches (`account`, `extend`, `sendCalls`, `sendRawTransaction`, `signTransaction`, `signMessage`, `signAuthorization`, `deployContract`)
 */
export function wrapViemWalletClient(walletClient, controlPlane, opts = {}) {
  if (!walletClient || typeof walletClient !== "object") {
    throw new Error("wrapViemWalletClient expects a viem WalletClient or ethers Signer.");
  }

  const maxNativeValueWei =
    opts.maxNativeValueWei !== undefined ? parseSafeNonNegativeBigInt(opts.maxNativeValueWei, "maxNativeValueWei") : 0n;
  const maxTokenAmountAtomic =
    opts.maxTokenAmountAtomic !== undefined
      ? parseSafeNonNegativeBigInt(opts.maxTokenAmountAtomic, "maxTokenAmountAtomic")
      : opts.maxEip3009Atomic !== undefined
        ? parseSafeNonNegativeBigInt(opts.maxEip3009Atomic, "maxEip3009Atomic")
        : 100_000n;
  const tokenDecimals = Number.isInteger(opts.tokenDecimals) && opts.tokenDecimals >= 0 ? opts.tokenDecimals : 6;
  const allowedRecipients = Array.isArray(opts.allowedRecipients)
    ? new Set(opts.allowedRecipients.map((a) => String(a).trim().toLowerCase()))
    : null;
  const allowedContracts = Array.isArray(opts.allowedContracts)
    ? new Set(opts.allowedContracts.map((a) => String(a).trim().toLowerCase()))
    : null;
  const allowedChainIds = Array.isArray(opts.allowedChainIds)
    ? new Set(opts.allowedChainIds.map((c) => String(c)))
    : null;
  const allowedTypedDataTypes = new Set(
    (opts.allowedTypedDataTypes || DEFAULT_ALLOWED_TYPED_DATA_TYPES).map((t) => String(t))
  );
  const allowRawCalldata = Boolean(opts.allowRawCalldata);
  const allowArbitraryWriteContract = Boolean(opts.allowArbitraryWriteContract);
  const allowedEscapeHatches = new Set(opts.allowedEscapeHatches || []);

  function emitWalletReceipt(method, verdict, detail) {
    const body = {
      schema_version: WALLET_GUARD_RECEIPT_SCHEMA,
      timestamp: new Date().toISOString(),
      method,
      verdict,
      detail,
    };
    const receipt = { ...body, evidence_sha256: sha256Hex(body) };
    controlPlane.onReceipt?.(receipt);
    return receipt;
  }

  function block(method, reason) {
    emitWalletReceipt(method, "BLOCKED", reason);
    throw new Error(`Dizzy WalletGuard blocked ${method}: ${reason}`);
  }

  function assertRecipientAllowed(method, addr) {
    if (!allowedRecipients) return;
    const normalized = String(addr || "").trim().toLowerCase();
    if (!normalized || !allowedRecipients.has(normalized)) {
      block(method, `recipient '${addr}' is not in allowedRecipients`);
    }
  }

  function assertContractAllowed(method, addr) {
    if (!allowedContracts) return;
    const normalized = String(addr || "").trim().toLowerCase();
    if (!normalized || !allowedContracts.has(normalized)) {
      block(method, `contract '${addr}' is not in allowedContracts`);
    }
  }

  function parseOrBlockBigInt(method, raw, label) {
    try {
      return parseSafeNonNegativeBigInt(raw, label);
    } catch (err) {
      block(method, err.message);
    }
  }

  function reserveTokenCostOrBlock(method, atomicAmount) {
    if (!controlPlane.costKillSwitch) return null;
    const estMicros = atomicToMicroUsd(atomicAmount, tokenDecimals);
    const res = controlPlane.costKillSwitch.reserveSpend({
      estimatedCostMicros: estMicros,
      sessionId: controlPlane.sessionId,
    });
    if (!res.allowed) {
      controlPlane.onReceipt?.(res.receipt);
      block(method, `CostKillSwitch rejected spend (${res.reason})`);
    }
    return res.reservationId;
  }

  return new Proxy(walletClient, {
    get(target, prop, receiver) {
      if (prop === "account" && !allowedEscapeHatches.has("account")) {
        if (target.account && typeof target.account === "object" && typeof target.account.address === "string") {
          return Object.freeze({ address: target.account.address });
        }
        block("account", "direct unguarded wallet account access disabled by default");
      }

      if (typeof prop === "string" && BLOCKED_WALLET_ESCAPE_HATCHES.has(prop) && !allowedEscapeHatches.has(prop)) {
        if (typeof target[prop] === "function") {
          return async () => block(prop, "unguarded wallet escape hatch disabled by default");
        }
        block(prop, "direct unguarded wallet property access disabled by default");
      }

      if (prop === "sendTransaction" && typeof target.sendTransaction === "function") {
        return async (tx = {}, ...rest) => {
          const rawData = tx.data ?? tx.input;
          if (!allowRawCalldata && typeof rawData === "string" && rawData.trim() && rawData.trim() !== "0x") {
            block("sendTransaction", "raw calldata is blocked by default (set allowRawCalldata: true to opt in)");
          }
          const val =
            tx.value !== undefined && tx.value !== null
              ? parseOrBlockBigInt("sendTransaction", tx.value, "tx.value")
              : 0n;
          if (val > maxNativeValueWei) {
            block("sendTransaction", `value ${val} exceeds cap ${maxNativeValueWei}`);
          }
          assertRecipientAllowed("sendTransaction", tx.to);
          if (controlPlane.watchdog) {
            const step = controlPlane.watchdog.recordStep({
              tool: "wallet:sendTransaction",
              args: { to: tx.to, value: val.toString() },
              stateDelta: { tx: tx.to },
            });
            if (!step.ok) block("sendTransaction", `watchdog tripped (${step.error})`);
          }
          emitWalletReceipt("sendTransaction", "ALLOWED", `to=${tx.to} value=${val}`);
          return target.sendTransaction(tx, ...rest);
        };
      }

      if (prop === "writeContract" && typeof target.writeContract === "function") {
        return async (req = {}, ...rest) => {
          const fnRaw = String(req.functionName || "").trim();
          const fnLower = fnRaw.toLowerCase();
          const val =
            req.value !== undefined && req.value !== null
              ? parseOrBlockBigInt("writeContract", req.value, "req.value")
              : 0n;
          if (val > maxNativeValueWei) {
            block("writeContract", `native value ${val} exceeds cap ${maxNativeValueWei}`);
          }
          assertContractAllowed("writeContract", req.address);

          let reservationId = null;
          if (TOKEN_MUTATION_FUNCTIONS.has(fnLower)) {
            const args = Array.isArray(req.args) ? req.args : [];
            let recipientArg;
            let amountArg;
            if (fnLower === "transferfrom" || fnLower === "transferwithauthorization" || fnLower === "receivewithauthorization") {
              recipientArg = args[1];
              amountArg = args[2];
            } else if (fnLower === "approve" && args.length >= 4) {
              // Permit2 approve(token, spender, amount, expiration)
              assertContractAllowed("writeContract", args[0]);
              recipientArg = args[1];
              amountArg = args[2];
            } else {
              // approve(spender, amount), increaseAllowance(spender, amount), transfer(to, amount), permit(owner, spender, value, ...)
              recipientArg = fnLower === "permit" ? args[1] : args[0];
              amountArg = fnLower === "permit" ? args[2] : args[1];
            }
            const amountAtomic = parseOrBlockBigInt("writeContract", amountArg, `${fnRaw}.amount`);
            if (amountAtomic > maxTokenAmountAtomic) {
              block("writeContract", `${fnRaw} amount ${amountAtomic} exceeds cap ${maxTokenAmountAtomic}`);
            }
            assertRecipientAllowed("writeContract", recipientArg);
            reservationId = reserveTokenCostOrBlock("writeContract", amountAtomic);
          } else if (!allowArbitraryWriteContract) {
            block(
              "writeContract",
              `function '${fnRaw || "unknown"}' is not in token-guarded allowlist (set allowArbitraryWriteContract: true to opt in)`
            );
          }

          if (controlPlane.watchdog) {
            const step = controlPlane.watchdog.recordStep({
              tool: `wallet:writeContract:${fnRaw || "call"}`,
              args: { address: req.address, fn: fnRaw },
              stateDelta: { contract: req.address },
            });
            if (!step.ok) {
              if (reservationId && controlPlane.costKillSwitch) controlPlane.costKillSwitch.releaseReservation(reservationId);
              block("writeContract", `watchdog tripped (${step.error})`);
            }
          }

          try {
            const result = await target.writeContract(req, ...rest);
            if (reservationId && controlPlane.costKillSwitch) controlPlane.costKillSwitch.settleReservation(reservationId);
            emitWalletReceipt("writeContract", "ALLOWED", `address=${req.address} fn=${fnRaw}`);
            return result;
          } catch (err) {
            if (reservationId && controlPlane.costKillSwitch) controlPlane.costKillSwitch.releaseReservation(reservationId);
            throw err;
          }
        };
      }

      if (prop === "signTypedData" && typeof target.signTypedData === "function") {
        return async (typedData = {}, ...rest) => {
          const primaryType = String(typedData.primaryType || "").trim();
          if (!primaryType || !allowedTypedDataTypes.has(primaryType)) {
            block("signTypedData", `primaryType '${primaryType || "empty"}' is not in allowedTypedDataTypes`);
          }
          const domain = typedData.domain || {};
          if (allowedContracts) {
            assertContractAllowed("signTypedData", domain.verifyingContract);
          }
          if (allowedChainIds && !allowedChainIds.has(String(domain.chainId ?? ""))) {
            block("signTypedData", `domain.chainId '${domain.chainId}' is not in allowedChainIds`);
          }

          const msg = typedData.message || {};
          if (allowedContracts && msg.permitted?.token) {
            assertContractAllowed("signTypedData", msg.permitted.token);
          }
          const rawVal = msg.value ?? msg.amount ?? msg.details?.amount ?? msg.permitted?.amount;
          const authVal = parseOrBlockBigInt("signTypedData", rawVal, `${primaryType}.value`);
          if (authVal > maxTokenAmountAtomic) {
            block("signTypedData", `${primaryType} value ${authVal} exceeds cap ${maxTokenAmountAtomic}`);
          }
          const recipient = msg.to ?? msg.witness?.to ?? msg.spender;
          assertRecipientAllowed("signTypedData", recipient);

          if (controlPlane.watchdog) {
            const step = controlPlane.watchdog.recordStep({
              tool: `wallet:signTypedData:${primaryType}`,
              args: { recipient, value: authVal.toString() },
              stateDelta: { signed: primaryType },
            });
            if (!step.ok) block("signTypedData", `watchdog tripped (${step.error})`);
          }
          const reservationId = reserveTokenCostOrBlock("signTypedData", authVal);

          try {
            const sig = await target.signTypedData(typedData, ...rest);
            if (reservationId && controlPlane.costKillSwitch) controlPlane.costKillSwitch.settleReservation(reservationId);
            emitWalletReceipt("signTypedData", "ALLOWED", `primaryType=${primaryType} value=${authVal}`);
            return sig;
          } catch (err) {
            if (reservationId && controlPlane.costKillSwitch) controlPlane.costKillSwitch.releaseReservation(reservationId);
            throw err;
          }
        };
      }

      return Reflect.get(target, prop, receiver);
    },
  });
}
