export const LIVE_IMPLEMENTATION_UNATTESTED = 'Live manager read ABI is compatible with ACP-99 v2, but exact deployed implementation bytecode/proxy version has not been attested. Simulation is conditional, not an execution authorization.';

export type SnapshotMode = 'LIVE' | 'SAMPLE_FIXTURE' | 'MANUAL';

export type Verdict = 'PASS' | 'FAIL' | 'UNKNOWN';

export type OperationalStatus = 'OK_GUIDELINE' | 'WARNING' | 'UNKNOWN_TELEMETRY';

/**
 * Exact enum values from IACP99Manager.sol:
 * Unknown (0), PendingAdded (1), Active (2), PendingRemoved (3), Completed (4), Invalidated (5)
 */
export type ContractValidatorStatus =
  | 'Unknown'
  | 'PendingAdded'
  | 'Active'
  | 'PendingRemoved'
  | 'Completed'
  | 'Invalidated';

export interface NodeHealthInput {
  /** Whether the validator node has finished bootstrapping/syncing the L1 chain */
  synced?: boolean | null;
  /** Whether existing active validators observe this node as connected */
  peerConnected?: boolean | null;
  /** Whether the node process is currently online and participating in consensus */
  online?: boolean | null;
}

export interface ValidatorEntry {
  validationId: string;
  nodeId: string;
  /** Canonical 20-byte lowercase hex (0x + 40 hex chars) used by ValidatorManager._registeredValidators */
  nodeIdHex?: string;
  /** Weight serialized as a base-10 non-negative integer string (uint64) */
  weight: string;
  /** Modeled consensus weight retained while a manager weight change/removal awaits P-Chain acknowledgement. */
  pendingPChainWeight?: string;
  status: ContractValidatorStatus;
  startedAt?: number | null;
  endedAt?: number | null;
  /** Unix timestamp (seconds) when PendingAdded registration expires on P-Chain (startTime + 86400s) */
  registrationExpiry?: number | null;
  /** Whether this validator is currently active on the P-Chain validator set */
  onPChain?: boolean;
  label?: string;
  health?: NodeHealthInput;
}

/**
 * Mirrors ValidatorManager.getChurnTracker() -> (uint64 churnPeriodSeconds, uint8 maximumChurnPercentage, ValidatorChurnPeriod)
 */
export interface ChurnTrackerConfig {
  /** uint64 seconds (0 .. 86400 in standard ValidatorManager.sol) */
  churnPeriodSeconds: string;
  /** uint8 percentage (1 .. 20 in standard ValidatorManager.sol) */
  maximumChurnPercentage: number;
  /** uint256 unix timestamp of active churn period start (0 if never churned since conversion) */
  startTime: string;
  /** uint64 baseline weight locked at the start of the active churn period (0 if startTime == 0) */
  initialWeight: string;
  /** uint64 current tracked L1 total weight in contract storage */
  totalWeight: string;
  /** uint64 cumulative added + removed weight delta in the active churn period */
  churnAmount: string;
}

export type ContractSupportKind =
  | 'ValidatorManager-v2-acp99'
  | 'abi-compatible-unverified'
  | 'unsupported'
  | 'missing-rpc'
  | 'uninitialized'
  | 'unverified';

export interface SnapshotProvenance {
  mode: SnapshotMode;
  fixtureId?: string;
  fixtureTitle?: string;
  network: 'fuji' | 'mainnet' | 'offline-fixture' | 'custom';
  subnetId: string;
  subnetIdHex?: string;
  blockchainId?: string;
  blockchainName?: string;
  evmChainId?: number | null;
  validatorManagerBlockchainId?: string;
  validatorManagerAddress?: string;
  validatorManagerRpcUrl?: string;
  contractSupport: ContractSupportKind;
  isValidatorSetInitialized?: boolean | null;
  pChainEndpoint?: string;
  pChainHeight?: string | null;
  dataApiEndpoint?: string;
  evmBlockNumber?: string | null;
  evmBlockTimestamp?: number | null;
  fetchedAtIso: string;
  /** Initial simulation clock T0 (unix seconds). Uses EVM block timestamp when available. */
  evaluatedTimestamp: number;
  /** Max allowed age (seconds) between wall clock / reference clock and snapshot timestamp before marking stale */
  stalenessThresholdSeconds: number;
  isStale: boolean;
  missingFields: string[];
  warnings: string[];
  /**
   * Any structural reason we cannot safely assert contract PASS (missing RPC, unsupported ABI,
   * uninitialized validator set, stale snapshot, P-Chain vs contract weight mismatch, partial validator list).
   */
  indeterminateReasons: string[];
}

export interface L1Snapshot {
  provenance: SnapshotProvenance;
  validators: ValidatorEntry[];
  churn: ChurnTrackerConfig | null;
}

export type PlanStep =
  | {
      id: string;
      kind: 'INITIATE_ADD';
      nodeId: string;
      weight: string;
      label?: string;
      health?: NodeHealthInput;
    }
  | {
      id: string;
      kind: 'COMPLETE_ADD';
      targetNodeId: string;
      markConnectedAndSynced?: boolean;
      /** P-Chain already accepted the registration before expiry; EVM acknowledgement may arrive later. */
      pChainAcceptedBeforeExpiry?: boolean;
    }
  | {
      id: string;
      kind: 'FAIL_ADD';
      targetNodeId: string;
      reason?: string;
    }
  | {
      id: string;
      kind: 'INITIATE_REMOVE';
      targetNodeId: string;
    }
  | {
      id: string;
      kind: 'COMPLETE_REMOVE';
      targetNodeId: string;
    }
  | {
      id: string;
      kind: 'UPDATE_WEIGHT';
      targetNodeId: string;
      newWeight: string;
    }
  | {
      id: string;
      kind: 'WAIT';
      durationSeconds: number;
      note?: string;
    }
  | {
      id: string;
      kind: 'STOP_NODE';
      targetNodeId: string;
      note?: string;
    };

export interface ChurnStepMetrics {
  windowResetOccurred: boolean;
  windowStartTime: string;
  windowEndsAt: string;
  secondsUntilReset: string;
  /** Effective base weight governing this window's churn budget */
  effectiveBaseWeight: string;
  /** Floor((effectiveBaseWeight * maximumChurnPercentage) / 100) */
  maxAllowedChurn: string;
  churnUsedBefore: string;
  weightDelta: string;
  churnUsedAfter: string;
  remainingChurnBudget: string;
  contractTotalWeightBefore: string;
  contractTotalWeightAfter: string;
  pChainActiveWeightBefore: string;
  pChainActiveWeightAfter: string;
  onlineConsensusWeightAfter: string | null;
  onlineConsensusBasisPoints: number | null;
}

export interface OperationalAdvisory {
  status: OperationalStatus;
  /** Basis points (0..10000) of P-Chain active weight confirmed online & connected, or null if telemetry missing */
  confirmedOnlineBps: number | null;
  /** Basis points (0..10000) assuming nodes without explicit offline flag are online (upper bound, not confirmed) */
  optimisticOnlineBps: number;
  meets80PercentGuideline: boolean | null;
  headlines: string[];
  missingTelemetry: string[];
}

export interface SimulationStepResult {
  stepIndex: number;
  step: PlanStep;
  timestamp: number;
  verdict: Verdict;
  /** Solidity custom error name or domain failure code when verdict === 'FAIL' or 'UNKNOWN' */
  code: string;
  title: string;
  explanation: string;
  metrics: ChurnStepMetrics | null;
  operational: OperationalAdvisory;
  validatorsAfter: ValidatorEntry[];
}

export interface PlanDefinition {
  id: string;
  name: string;
  summary?: string;
  steps: PlanStep[];
}

export interface PlanEvaluation {
  plan: PlanDefinition;
  overallVerdict: Verdict;
  /** Mathematical preview assuming the observed ABI follows the pinned reference contract. Never an operational recommendation. */
  conditionalModelVerdict?: Verdict;
  operationalStatus: OperationalStatus;
  failedAtStepIndex: number | null;
  indeterminateAtStepIndex: number | null;
  initialMetrics: {
    contractTotalWeight: string | null;
    pChainActiveWeight: string;
    currentWindowMaxChurn: string | null;
    currentWindowUsedChurn: string | null;
    currentWindowRemainingChurn: string | null;
    churnPeriodSeconds: string | null;
    maximumChurnPercentage: number | null;
  };
  finalMetrics: {
    contractTotalWeight: string | null;
    pChainActiveWeight: string;
    finalTimestamp: number;
    totalElapsedSeconds: number;
  };
  steps: SimulationStepResult[];
  keyFindings: string[];
}

export interface PlanComparisonReport {
  generatedAtIso: string;
  snapshot: L1Snapshot;
  evaluations: PlanEvaluation[];
  recommendedPlanId: string | null;
  comparisonSummary: string;
}
