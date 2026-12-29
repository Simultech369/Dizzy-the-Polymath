import fs from "fs";
import path from "path";
import {
  CONSENSUS_REHEARSAL_STATES,
  createConsensusRehearsalStateMachine,
} from "./workflow_state_machines.mjs";

const DEFAULT_OPTIONS = [
  { option_id: "opt-1", description: "Local speculative serving path (preferred)", friction: "low" },
  { option_id: "opt-2", description: "Quantized fall-back path", friction: "medium" },
];

const VALID_WORKFLOW_STATES = new Set(Object.values(CONSENSUS_REHEARSAL_STATES));

function resolveConsensusStateFile() {
  const override = String(process.env.DIZZY_CONSENSUS_STATE_PATH || "").trim();
  return override ? path.resolve(process.cwd(), override) : path.resolve(process.cwd(), "runtime", "consensus_state.json");
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function hasVetoedSigner(state) {
  const chain = state?.signing_chain;
  if (!chain || typeof chain !== "object" || Array.isArray(chain)) return false;
  return Object.values(chain).some((v) => String(v || "").trim().toUpperCase() === "VETOED");
}

function resolveConsensusWorkflowState(state) {
  // Fail-closed: veto indicators always take precedence over stale workflow_state fields.
  const status = String(state?.consensus_status || "").trim().toLowerCase();
  if (state?.corrupt_state === true || status.includes("veto") || status.includes("rejected") || hasVetoedSigner(state)) {
    return CONSENSUS_REHEARSAL_STATES.VETOED;
  }
  const explicit = String(state?.workflow_state || "").trim().toLowerCase();
  if (VALID_WORKFLOW_STATES.has(explicit)) return explicit;
  if (status === "consensus reached" || status.includes("accepted")) {
    return CONSENSUS_REHEARSAL_STATES.CONSENSUS_REACHED;
  }
  return CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR;
}

export function getConsensusState() {
  const stateFile = resolveConsensusStateFile();
  if (fs.existsSync(stateFile)) {
    try {
      const content = fs.readFileSync(stateFile, "utf8");
      const parsed = JSON.parse(content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Consensus state file is not a JSON object");
      }
      const workflowState = resolveConsensusWorkflowState(parsed);
      return {
        ...parsed,
        workflow_state: workflowState,
      };
    } catch (error) {
      // Fail closed without overwriting corrupt disk state during a read.
      console.error("Failed to read consensus state; failing closed into vetoed posture:", error.message);
      return {
        ok: false,
        corrupt_state: true,
        error: "CONSENSUS_STATE_CORRUPT",
        workflow_state: CONSENSUS_REHEARSAL_STATES.VETOED,
        signing_chain: {
          codex: "VETOED",
          openclaude: "VETOED",
          antigravity: "VETOED",
        },
        consensus_status: "Vetoed (corrupt state file)",
        options: DEFAULT_OPTIONS,
        basis: "operator_reported_review_state",
        proof_limit: "not_cryptographic_not_live_multi_agent_protocol",
      };
    }
  }

  // Default state initialization (only when no state file exists yet)
  const defaultState = {
    ok: true,
    proposal_id: "consensus_rehearsal_default",
    workflow_state: CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR,
    signing_chain: {
      codex: "SIGNED",
      openclaude: "SIGNED",
      antigravity: "PENDING",
    },
    consensus_status: "Awaiting Operator",
    options: DEFAULT_OPTIONS,
    basis: "operator_reported_review_state",
    proof_limit: "not_cryptographic_not_live_multi_agent_protocol",
  };
  saveConsensusState(defaultState);
  return defaultState;
}

export function saveConsensusState(state) {
  const stateFile = resolveConsensusStateFile();
  try {
    ensureDir(path.dirname(stateFile));
    // Write atomically using a unique temp file to avoid concurrent write races
    const tmpFile = `${stateFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), "utf8");
    try {
      fs.renameSync(tmpFile, stateFile);
    } catch (renameErr) {
      if (renameErr.code === "EPERM" || renameErr.code === "EBUSY" || renameErr.code === "EXDEV") {
        fs.copyFileSync(tmpFile, stateFile);
        try { fs.unlinkSync(tmpFile); } catch {}
      } else {
        throw renameErr;
      }
    }
    return true;
  } catch (error) {
    console.error("Failed to save consensus state:", error);
    return false;
  }
}

export function signOffOperator() {
  const state = getConsensusState();
  const currentWorkflowState = resolveConsensusWorkflowState(state);
  const proposalId = state.proposal_id || "consensus_rehearsal_local";
  const fsm = createConsensusRehearsalStateMachine({
    proposalId,
    initialState: currentWorkflowState,
  });
  // Throws IllegalWorkflowTransitionError if vetoed -> consensus_reached or already consensus_reached
  const transitionReceipt = fsm.transition(CONSENSUS_REHEARSAL_STATES.CONSENSUS_REACHED, {
    actor: "operator",
    reason: "simulated_operator_signoff",
  });
  const nextState = {
    ...state,
    ok: true,
    proposal_id: proposalId,
    workflow_state: fsm.state,
    signing_chain: {
      ...(state.signing_chain || { codex: "SIGNED", openclaude: "SIGNED" }),
      antigravity: "SIGNED",
    },
    consensus_status: "Consensus Reached",
    last_transition_receipt: transitionReceipt,
  };
  const saved = saveConsensusState(nextState);
  if (!saved) {
    return {
      ok: false,
      error: "CONSENSUS_STATE_SAVE_FAILED",
      message: "Simulated operator sign-off was not recorded because consensus state persistence failed.",
      workflow_state: currentWorkflowState,
      signing_chain: state.signing_chain,
      consensus_status: state.consensus_status,
      basis: state.basis || "operator_reported_review_state",
      proof_limit: state.proof_limit || "not_cryptographic_not_live_multi_agent_protocol",
    };
  }
  return {
    ok: true,
    message: "Simulated operator sign-off recorded. Consensus reached in the local rehearsal state.",
    proposal_id: nextState.proposal_id,
    workflow_state: nextState.workflow_state,
    signing_chain: nextState.signing_chain,
    consensus_status: nextState.consensus_status,
    transition_receipt: transitionReceipt,
    basis: nextState.basis || "operator_reported_review_state",
    proof_limit: nextState.proof_limit || "not_cryptographic_not_live_multi_agent_protocol",
  };
}

export function vetoOperator() {
  const state = getConsensusState();
  const currentWorkflowState = resolveConsensusWorkflowState(state);
  const proposalId = state.proposal_id || "consensus_rehearsal_local";
  const fsm = createConsensusRehearsalStateMachine({
    proposalId,
    initialState: currentWorkflowState,
  });
  const transitionReceipt = fsm.transition(CONSENSUS_REHEARSAL_STATES.VETOED, {
    actor: "operator",
    reason: "simulated_operator_veto",
  });
  const nextState = {
    ...state,
    ok: true,
    proposal_id: proposalId,
    workflow_state: fsm.state,
    signing_chain: {
      codex: "VETOED",
      openclaude: "VETOED",
      antigravity: "VETOED",
    },
    consensus_status: "Vetoed",
    last_transition_receipt: transitionReceipt,
  };
  const saved = saveConsensusState(nextState);
  if (!saved) {
    return {
      ok: false,
      error: "CONSENSUS_STATE_SAVE_FAILED",
      message: "Simulated operator veto was not recorded because consensus state persistence failed.",
      workflow_state: currentWorkflowState,
      signing_chain: state.signing_chain,
      consensus_status: state.consensus_status,
      basis: state.basis || "operator_reported_review_state",
      proof_limit: state.proof_limit || "not_cryptographic_not_live_multi_agent_protocol",
    };
  }
  return {
    ok: true,
    message: "Simulated operator veto recorded in the local rehearsal state.",
    proposal_id: nextState.proposal_id,
    workflow_state: nextState.workflow_state,
    signing_chain: nextState.signing_chain,
    consensus_status: nextState.consensus_status,
    transition_receipt: transitionReceipt,
    basis: nextState.basis || "operator_reported_review_state",
    proof_limit: nextState.proof_limit || "not_cryptographic_not_live_multi_agent_protocol",
  };
}

export function initializeNewProposal(options = DEFAULT_OPTIONS) {
  const stateFile = resolveConsensusStateFile();
  const previousState = fs.existsSync(stateFile) ? getConsensusState() : null;
  const fromState = previousState
    ? resolveConsensusWorkflowState(previousState)
    : CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR;
  const proposalId = `consensus_rehearsal_${Date.now()}`;
  const fsm = createConsensusRehearsalStateMachine({
    proposalId,
    initialState: fromState,
  });
  const transitionReceipt = fsm.transition(CONSENSUS_REHEARSAL_STATES.AWAITING_OPERATOR, {
    actor: "operator",
    reason: "initialize_new_rehearsal_proposal",
  });
  const newState = {
    ok: true,
    proposal_id: proposalId,
    workflow_state: fsm.state,
    signing_chain: {
      codex: "SIGNED",
      openclaude: "SIGNED",
      antigravity: "PENDING",
    },
    consensus_status: "Awaiting Operator",
    options: options,
    last_transition_receipt: transitionReceipt,
    basis: "operator_reported_review_state",
    proof_limit: "not_cryptographic_not_live_multi_agent_protocol",
  };
  const saved = saveConsensusState(newState);
  if (!saved) {
    return {
      ...newState,
      ok: false,
      error: "CONSENSUS_STATE_SAVE_FAILED",
      message: "Simulated proposal state was not initialized because consensus state persistence failed.",
    };
  }
  return newState;
}
