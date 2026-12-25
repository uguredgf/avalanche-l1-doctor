import {
  ChurnStateBigInt,
  applyCheckAndUpdateChurnTracker,
  inspectChurnWindowAt,
  parseChurnConfig,
} from './churn';
import {
  ChurnStepMetrics,
  L1Snapshot,
  LIVE_IMPLEMENTATION_UNATTESTED,
  OperationalAdvisory,
  OperationalStatus,
  PlanComparisonReport,
  PlanDefinition,
  PlanEvaluation,
  PlanStep,
  SimulationStepResult,
  ValidatorEntry,
  Verdict,
} from './types';
import {
  OPERATIONAL_ONLINE_GUIDELINE_BPS,
  REGISTRATION_EXPIRY_SECONDS,
  UINT64_MAX,
  computeBasisPoints,
  formatBasisPoints,
  formatWeight,
  normalizeNodeIdToHex,
  parseUint64Decimal,
} from './weights';

interface InternalValidator {
  entry: ValidatorEntry;
  nodeKey: string; // canonical 20-byte hex when valid, else trimmed nodeId
  weightBig: bigint;
  /** Last observed/assumed P-Chain weight, separate from pending manager weight. */
  pChainWeightBig?: bigint;
}

function cloneValidators(list: InternalValidator[]): ValidatorEntry[] {
  return list.map((v) => ({
    ...v.entry,
    weight: formatWeight(v.weightBig),
    pendingPChainWeight: v.entry.onPChain && v.pChainWeightBig !== undefined ? formatWeight(v.pChainWeightBig) : undefined,
    health: v.entry.health ? { ...v.entry.health } : undefined,
  }));
}

function computePChainActiveWeight(validators: InternalValidator[]): bigint {
  let sum = 0n;
  for (const v of validators) {
    if (v.entry.onPChain) {
      sum += v.pChainWeightBig ?? v.weightBig;
    }
  }
  return sum;
}

/**
 * Evaluates operational health & Avalanche's 80% connected active weight guideline (from upgrade/considerations)
 * plus ProposerVM / AvalancheGo #2846 node shutdown preconditions.
 *
 * IMPORTANT: 80% active online weight is strictly reported as Avalanche's operational recommendation
 * for healthy block finality — never as a mathematical consensus liveness guarantee.
 */
function evaluateOperationalState(
  validators: InternalValidator[],
  contextNote?: { stoppedNode?: InternalValidator; pendingAdditionsCount?: number }
): OperationalAdvisory {
  const pChainValidators = validators.filter((v) => v.entry.onPChain);
  const pChainTotal = computePChainActiveWeight(validators);

  const missingTelemetry: string[] = [];
  let allConfirmed = pChainValidators.length > 0;
  let confirmedOnlineWeight = 0n;
  let optimisticOnlineWeight = 0n;

  for (const v of pChainValidators) {
    const h = v.entry.health;
    if (h?.online === false) {
      // Explicitly stopped / offline
      continue;
    }
    optimisticOnlineWeight += v.pChainWeightBig ?? v.weightBig;

    const isConfirmed = h?.online === true && h?.synced === true && h?.peerConnected === true;
    if (isConfirmed) {
      confirmedOnlineWeight += v.pChainWeightBig ?? v.weightBig;
    } else {
      allConfirmed = false;
      const missingParts: string[] = [];
      if (h?.online !== true) missingParts.push('online');
      if (h?.synced !== true) missingParts.push('L1 sync');
      if (h?.peerConnected !== true) missingParts.push('peer visibility');
      missingTelemetry.push(`${v.entry.label || v.entry.nodeId} (${missingParts.join(', ')})`);
    }
  }

  const optimisticOnlineBps = computeBasisPoints(optimisticOnlineWeight, pChainTotal);
  const confirmedOnlineBps = allConfirmed ? computeBasisPoints(confirmedOnlineWeight, pChainTotal) : null;

  const headlines: string[] = [];
  let status: OperationalStatus = 'OK_GUIDELINE';
  let meets80PercentGuideline: boolean | null = true;

  if (pChainTotal === 0n) {
    status = 'WARNING';
    meets80PercentGuideline = false;
    headlines.push('P-Chain active consensus weight is 0; network cannot produce blocks.');
  } else if (optimisticOnlineBps < OPERATIONAL_ONLINE_GUIDELINE_BPS) {
    status = 'WARNING';
    meets80PercentGuideline = false;
    headlines.push(
      `Online P-Chain active weight drops to ${formatBasisPoints(optimisticOnlineBps)} (${formatWeight(optimisticOnlineWeight)} / ${formatWeight(pChainTotal)}), below Avalanche's 80% operational guideline for healthy finality.`
    );
  } else if (!allConfirmed) {
    status = 'UNKNOWN_TELEMETRY';
    meets80PercentGuideline = null;
    headlines.push(
      `Upper-bound online weight is ${formatBasisPoints(optimisticOnlineBps)}, but live node sync/peer telemetry is unverified for ${missingTelemetry.length} active validator(s).`
    );
  } else if (confirmedOnlineBps !== null && confirmedOnlineBps < OPERATIONAL_ONLINE_GUIDELINE_BPS) {
    status = 'WARNING';
    meets80PercentGuideline = false;
    headlines.push(
      `Confirmed synced & peer-connected weight is ${formatBasisPoints(confirmedOnlineBps)} (${formatWeight(confirmedOnlineWeight)} / ${formatWeight(pChainTotal)}), below Avalanche's 80% operational guideline.`
    );
  } else {
    headlines.push(
      `Confirmed synced & peer-connected weight is ${formatBasisPoints(confirmedOnlineBps ?? optimisticOnlineBps)} (${formatWeight(confirmedOnlineWeight)} / ${formatWeight(pChainTotal)}), meeting the >=80% operational guideline (operational recommendation, not a consensus guarantee).`
    );
  }

  if (contextNote?.stoppedNode) {
    const stopped = contextNote.stoppedNode;
    if (stopped.entry.onPChain) {
      status = 'WARNING';
      headlines.push(
        `Node ${stopped.entry.label || stopped.entry.nodeId} is powered off while still registered in the P-Chain validator set (status: ${stopped.entry.status}). Early shutdown before P-Chain removal & peer handoff caused the AvalancheGo #2846 Fuji stall.`
      );
    }
  }

  const pendingAdded = validators.filter((v) => v.entry.status === 'PendingAdded');
  if (pendingAdded.length > 0) {
    headlines.push(
      `${pendingAdded.length} validator(s) in PendingAdded state: counted in contract churn/totalWeight, but P-Chain activation is modeled at the combined acknowledgement milestone; actual activation may precede EVM completion.`
    );
  }

  return {
    status,
    confirmedOnlineBps,
    optimisticOnlineBps,
    meets80PercentGuideline,
    headlines,
    missingTelemetry,
  };
}

function stepLabel(step: PlanStep): string {
  switch (step.kind) {
    case 'INITIATE_ADD':
      return `Initiate Add ${step.label || step.nodeId} (+${step.weight})`;
    case 'COMPLETE_ADD':
      return `Complete Registration ${step.targetNodeId}`;
    case 'FAIL_ADD':
      return `Invalidate Failed/Expired Registration ${step.targetNodeId}`;
    case 'INITIATE_REMOVE':
      return `Initiate Removal ${step.targetNodeId}`;
    case 'COMPLETE_REMOVE':
      return `Complete Removal ${step.targetNodeId}`;
    case 'UPDATE_WEIGHT':
      return `Update Weight ${step.targetNodeId} → ${step.newWeight}`;
    case 'WAIT':
      return `Wait ${step.durationSeconds}s${step.note ? ` (${step.note})` : ''}`;
    case 'STOP_NODE':
      return `Stop Node ${step.targetNodeId} (Maintenance / Decommission)`;
  }
}

function buildMetricsSnapshot(
  churnBefore: ChurnStateBigInt,
  churnAfter: ChurnStateBigInt,
  currentTime: bigint,
  windowResetOccurred: boolean,
  effectiveBaseWeight: bigint,
  maxAllowedChurn: bigint,
  churnUsedBefore: bigint,
  weightDelta: bigint,
  churnUsedAfter: bigint,
  pChainBefore: bigint,
  pChainAfter: bigint,
  operational: OperationalAdvisory
): ChurnStepMetrics {
  const windowEndsAt = churnAfter.startTime === 0n ? 0n : churnAfter.startTime + churnAfter.churnPeriodSeconds;
  const secondsUntilReset =
    churnAfter.startTime === 0n || currentTime >= windowEndsAt ? 0n : windowEndsAt - currentTime;
  const remaining = maxAllowedChurn > churnUsedAfter ? maxAllowedChurn - churnUsedAfter : 0n;

  return {
    windowResetOccurred,
    windowStartTime: churnAfter.startTime.toString(10),
    windowEndsAt: windowEndsAt.toString(10),
    secondsUntilReset: secondsUntilReset.toString(10),
    effectiveBaseWeight: formatWeight(effectiveBaseWeight),
    maxAllowedChurn: formatWeight(maxAllowedChurn),
    churnUsedBefore: formatWeight(churnUsedBefore),
    weightDelta: formatWeight(weightDelta),
    churnUsedAfter: formatWeight(churnUsedAfter),
    remainingChurnBudget: formatWeight(remaining),
    contractTotalWeightBefore: formatWeight(churnBefore.totalWeight),
    contractTotalWeightAfter: formatWeight(churnAfter.totalWeight),
    pChainActiveWeightBefore: formatWeight(pChainBefore),
    pChainActiveWeightAfter: formatWeight(pChainAfter),
    onlineConsensusWeightAfter:
      operational.confirmedOnlineBps !== null
        ? formatWeight((pChainAfter * BigInt(operational.confirmedOnlineBps)) / 10_000n)
        : null,
    onlineConsensusBasisPoints: operational.confirmedOnlineBps,
  };
}

/**
 * Pure deterministic multi-step simulator for Avalanche L1 ValidatorManager plans.
 * Cross-verified against ava-labs/icm-contracts ValidatorManager.sol (Solidity 0.8.25).
 */
export function simulatePlan(snapshot: L1Snapshot, plan: PlanDefinition): PlanEvaluation {
  const baseIndeterminateReasons = [...snapshot.provenance.indeterminateReasons];
  if (snapshot.provenance.mode === 'LIVE') {
    const ts = snapshot.provenance.evmBlockTimestamp;
    if (ts == null || Math.abs(Math.floor(Date.now()/1000)-ts) > snapshot.provenance.stalenessThresholdSeconds) baseIndeterminateReasons.push('Live block snapshot is stale or missing. Refresh required.');
    if (snapshot.provenance.contractSupport !== 'ValidatorManager-v2-acp99' && snapshot.provenance.contractSupport === 'abi-compatible-unverified' && !baseIndeterminateReasons.includes(LIVE_IMPLEMENTATION_UNATTESTED)) baseIndeterminateReasons.push(LIVE_IMPLEMENTATION_UNATTESTED);
  }
  if (snapshot.provenance.isStale && !baseIndeterminateReasons.some((r) => r.includes('stale'))) {
    baseIndeterminateReasons.push('Snapshot timestamp exceeds staleness threshold.');
  }
  if (
    snapshot.provenance.contractSupport !== 'ValidatorManager-v2-acp99' &&
    snapshot.provenance.contractSupport !== 'abi-compatible-unverified'
  ) {
    baseIndeterminateReasons.push(
      `ValidatorManager contract support is "${snapshot.provenance.contractSupport}" (verified ACP-99 v2 getChurnTracker state unavailable).`
    );
  }

  if (snapshot.provenance.isValidatorSetInitialized !== true) baseIndeterminateReasons.push('ValidatorManager initialization not confirmed.');
  let parsedChurn: ChurnStateBigInt | null = null;
  if (snapshot.churn !== null) {
    const res = parseChurnConfig(snapshot.churn);
    if (res.ok) {
      parsedChurn = res.state;
    } else {
      baseIndeterminateReasons.push(res.message);
    }
  } else {
    baseIndeterminateReasons.push('Missing ValidatorManager churn tracker state.');
  }

  // Build initial validator table
  const validators: InternalValidator[] = [];
  const nodeIds = new Set<string>(), validationIds = new Set<string>();
  for (const v of snapshot.validators) {
    const wRes = parseUint64Decimal(v.weight, { allowZero: true });
    if (!wRes.ok) {
      baseIndeterminateReasons.push(`Snapshot validator ${v.nodeId} has invalid weight "${v.weight}".`);
      continue;
    }
    const norm = normalizeNodeIdToHex(v.nodeId);
    if (v.status === 'PendingRemoved' && v.onPChain && !v.pendingPChainWeight) baseIndeterminateReasons.push(`Pending removal lacks independently observed P-Chain weight: ${v.nodeId}`);
    const key = norm.ok ? norm.hex : v.nodeId.trim();
    if (!norm.ok || nodeIds.has(key) || !v.validationId || validationIds.has(v.validationId.toLowerCase())) baseIndeterminateReasons.push(`Invalid or duplicate initial validator identity: ${v.nodeId}`);
    if ((v.status === 'Active' || v.status === 'PendingAdded') && wRes.value === 0n) baseIndeterminateReasons.push(`Zero weight for registered validator: ${v.nodeId}`);
    nodeIds.add(key); validationIds.add(v.validationId.toLowerCase());
    validators.push({
      entry: {
        ...v,
        nodeIdHex: v.nodeIdHex ?? (norm.ok ? norm.hex : undefined),
        onPChain: v.onPChain ?? v.status === 'Active',
        health: v.health ? { ...v.health } : undefined,
      },
      nodeKey: norm.ok ? norm.hex : v.nodeId.trim(),
      weightBig: wRes.value,
      pChainWeightBig: v.pendingPChainWeight && /^\d+$/.test(v.pendingPChainWeight) ? BigInt(v.pendingPChainWeight) : undefined,
    });
  }

  const trackedWeight = validators.filter(v => v.entry.status === 'Active' || v.entry.status === 'PendingAdded').reduce((sum,v) => sum + v.weightBig, 0n);
  if (parsedChurn && (trackedWeight !== parsedChurn.totalWeight || trackedWeight === 0n)) baseIndeterminateReasons.push('Initial validator weights do not reconcile to churn total.');
  let currentTime = BigInt(Math.max(0, Math.floor(snapshot.provenance.evaluatedTimestamp)));
  const initialPChainWeight = computePChainActiveWeight(validators);
  const initialWindow = parsedChurn ? inspectChurnWindowAt(parsedChurn, currentTime) : null;

  const initialMetrics: PlanEvaluation['initialMetrics'] = {
    contractTotalWeight: parsedChurn ? formatWeight(parsedChurn.totalWeight) : null,
    pChainActiveWeight: formatWeight(initialPChainWeight),
    currentWindowMaxChurn: initialWindow ? formatWeight(initialWindow.maxAllowedChurn) : null,
    currentWindowUsedChurn: initialWindow ? formatWeight(initialWindow.churnUsedBefore) : null,
    currentWindowRemainingChurn: initialWindow ? formatWeight(initialWindow.remainingChurnBudget) : null,
    churnPeriodSeconds: parsedChurn ? parsedChurn.churnPeriodSeconds.toString(10) : null,
    maximumChurnPercentage: parsedChurn ? Number(parsedChurn.maximumChurnPercentage) : null,
  };

  const stepResults: SimulationStepResult[] = [];
  let failedAtStepIndex: number | null = null;
  let indeterminateAtStepIndex: number | null = null;
  let churnState = parsedChurn;

  const findRegisteredValidator = (nodeIdInput: string): InternalValidator | undefined => {
    const norm = normalizeNodeIdToHex(nodeIdInput);
    const key = norm.ok ? norm.hex : nodeIdInput.trim();
    // In ValidatorManager.sol, _registeredValidators[nodeID] points to the single non-ended validation period
    // (Active, PendingAdded, or PendingRemoved).
    return validators.find(
      (v) =>
        (v.nodeKey === key || v.entry.nodeId.trim() === nodeIdInput.trim()) &&
        (v.entry.status === 'Active' || v.entry.status === 'PendingAdded' || v.entry.status === 'PendingRemoved')
    );
  };

  for (let idx = 0; idx < plan.steps.length; idx++) {
    if (failedAtStepIndex !== null) break; // a reverted required operation blocks the rest of this sequence
    const step = plan.steps[idx];
    const pChainBefore = computePChainActiveWeight(validators);

    // 1. Pure clock advance
    if (step.kind === 'WAIT') {
      if (!Number.isFinite(step.durationSeconds) || step.durationSeconds < 0 || !Number.isInteger(step.durationSeconds)) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'INVALID_WAIT_DURATION',
          title: stepLabel(step),
          explanation: `Wait duration (${step.durationSeconds}) must be a non-negative integer number of seconds.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      currentTime += BigInt(step.durationSeconds);
      const op = evaluateOperationalState(validators);

      // Check if any PendingAdded registrations crossed their 24h expiry during this wait
      const expiredPending = validators.filter(
        (v) =>
          v.entry.status === 'PendingAdded' &&
          v.entry.registrationExpiry != null &&
          Number(currentTime) > v.entry.registrationExpiry
      );

      let waitExplanation = `Advanced simulation clock by ${step.durationSeconds}s to T=${currentTime.toString()}.`;
      if (churnState) {
        const view = inspectChurnWindowAt(churnState, currentTime);
        if (view.willResetAtTimestamp) {
          waitExplanation += ` Churn window is ready to reset on the next weight-changing transaction with new base weight ${formatWeight(view.effectiveBaseWeight)} and period limit ${formatWeight(view.maxAllowedChurn)}.`;
        } else {
          waitExplanation += ` Current churn window remains active for another ${view.secondsUntilReset.toString()}s (remaining budget: ${formatWeight(view.remainingChurnBudget)} / ${formatWeight(view.maxAllowedChurn)}).`;
        }
      }
      if (expiredPending.length > 0) {
        waitExplanation += ` WARNING: ${expiredPending.map((v) => v.entry.nodeId).join(', ')} exceeded REGISTRATION_EXPIRY_LENGTH (86400s) while still PendingAdded. New P-Chain registration cannot be assumed; a prior accepted registration can still be acknowledged on EVM.`;
      }

      const verdict: Verdict = baseIndeterminateReasons.length > 0 ? 'UNKNOWN' : 'PASS';
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const metrics = churnState
        ? (() => {
            const view = inspectChurnWindowAt(churnState, currentTime);
            return buildMetricsSnapshot(
              churnState,
              churnState,
              currentTime,
              view.willResetAtTimestamp,
              view.effectiveBaseWeight,
              view.maxAllowedChurn,
              view.churnUsedBefore,
              0n,
              view.churnUsedBefore,
              pChainBefore,
              pChainBefore,
              op
            );
          })()
        : null;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code: verdict === 'UNKNOWN' ? 'INDETERMINATE_SNAPSHOT' : 'TIME_ADVANCED',
        title: stepLabel(step),
        explanation:
          verdict === 'UNKNOWN'
            ? `${waitExplanation} Verdict remains UNKNOWN because snapshot is incomplete/stale: ${baseIndeterminateReasons.join(' ')}`
            : waitExplanation,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    // 2. Operational node shutdown step (off-chain maintenance / power-off check)
    if (step.kind === 'STOP_NODE') {
      const target =
        findRegisteredValidator(step.targetNodeId) ??
        validators.find((v) => v.entry.nodeId.trim() === step.targetNodeId.trim());

      if (!target) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'UNKNOWN_NODE',
          title: stepLabel(step),
          explanation: `Cannot model stopping "${step.targetNodeId}": node is not present in the validator set.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      target.entry.health = {
        ...target.entry.health,
        online: false,
        peerConnected: false,
      };
      const pChainAfter = computePChainActiveWeight(validators);
      const op = evaluateOperationalState(validators, { stoppedNode: target });

      let verdict: Verdict;
      let code: string;
      let explanation: string;

      if (baseIndeterminateReasons.length > 0) {
        verdict = 'UNKNOWN';
        code = 'INDETERMINATE_SNAPSHOT';
        explanation = `Snapshot state is indeterminate (${baseIndeterminateReasons.join(' ')}). ${op.headlines.join(' ')}`;
      } else if (op.meets80PercentGuideline === false) {
        verdict = 'FAIL';
        code = 'BELOW_80_PERCENT_OPERATIONAL_GUIDELINE';
        explanation = op.headlines.join(' ');
      } else if (target.entry.onPChain) {
        // Node is still active on P-Chain when shut down!
        if (op.status === 'UNKNOWN_TELEMETRY') {
          verdict = 'UNKNOWN';
          code = 'UNVERIFIED_REMAINING_CONSENSUS_TELEMETRY';
          explanation = `Node ${target.entry.nodeId} stopped while still on P-Chain (${target.entry.status}). Remaining peer sync/connectivity is unverified — risk of ProposerVM block stall (AvalancheGo #2846). ${op.headlines.join(' ')}`;
        } else {
          verdict = 'UNKNOWN';
          code = 'MAINTENANCE_WITH_ACTIVE_NODE_OFFLINE_WARNING';
          explanation = `Node ${target.entry.nodeId} taken offline for maintenance while still in P-Chain set. Confirmed online weight stays >=80% operational guideline, though Avalanche recommends completing P-Chain removal before permanent shutdown (AvalancheGo #2846).`;
        }
      } else if (op.status === 'UNKNOWN_TELEMETRY') {
        verdict = 'UNKNOWN';
        code = 'UNVERIFIED_NODE_CONNECTIVITY';
        explanation = `Contract removal completed, so ${target.entry.nodeId} is no longer in P-Chain active weight, but remaining validators lack verified sync/peer telemetry: ${op.missingTelemetry.join('; ')}. Verify peer connectivity before powering off hardware (AvalancheGo #2846).`;
      } else {
        verdict = 'PASS';
        code = 'SAFE_NODE_DECOMMISSION';
        explanation = `Node ${target.entry.nodeId} is already removed from P-Chain consensus (${target.entry.status}) and confirmed active synced weight satisfies the >=80% operational guideline.`;
      }

      if (verdict === 'FAIL' && failedAtStepIndex === null) failedAtStepIndex = idx;
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const metrics = churnState
        ? (() => {
            const view = inspectChurnWindowAt(churnState, currentTime);
            return buildMetricsSnapshot(
              churnState,
              churnState,
              currentTime,
              false,
              view.effectiveBaseWeight,
              view.maxAllowedChurn,
              view.churnUsedBefore,
              0n,
              view.churnUsedBefore,
              pChainBefore,
              pChainAfter,
              op
            );
          })()
        : null;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code,
        title: stepLabel(step),
        explanation,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    // 3. Deterministic local input syntax checks that don't depend on chain RPC
    if (step.kind === 'INITIATE_ADD') {
      const nodeNorm = normalizeNodeIdToHex(step.nodeId);
      if (!nodeNorm.ok) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'InvalidNodeID',
          title: stepLabel(step),
          explanation: nodeNorm.message,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      const wRes = parseUint64Decimal(step.weight, { allowZero: false });
      if (!wRes.ok) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: wRes.code,
          title: stepLabel(step),
          explanation: wRes.message,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }
    }

    if (step.kind === 'UPDATE_WEIGHT') {
      const wRes = parseUint64Decimal(step.newWeight, { allowZero: false });
      if (!wRes.ok) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: wRes.code,
          title: stepLabel(step),
          explanation: wRes.message,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }
    }

    // 4. Contract initialization gate (ValidatorManager.sol modifier initializedValidatorSet)
    if (snapshot.provenance.contractSupport === 'uninitialized' || snapshot.provenance.isValidatorSetInitialized === false) {
      const op = evaluateOperationalState(validators);
      if (failedAtStepIndex === null) failedAtStepIndex = idx;
      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict: 'FAIL',
        code: 'InvalidInitializationStatus',
        title: stepLabel(step),
        explanation: 'ValidatorManager.isValidatorSetInitialized() is false; contract reverts until initializeValidatorSet is executed.',
        metrics: null,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    // 5. Honest UNKNOWN gate if churn state is unavailable (missing RPC / unsupported manager)
    if (!churnState) {
      const op = evaluateOperationalState(validators);
      if (indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;
      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict: 'UNKNOWN',
        code: 'INDETERMINATE_CHURN_STATE',
        title: stepLabel(step),
        explanation: `Cannot evaluate contract churn/state transition safely: ${baseIndeterminateReasons.join(' ')}`,
        metrics: null,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    // 6. Execute contract transitions against verified ValidatorManager.sol v2 rules
    if (step.kind === 'INITIATE_ADD') {
      const nodeNorm = normalizeNodeIdToHex(step.nodeId);
      const wRes = parseUint64Decimal(step.weight, { allowZero: false });
      if (!nodeNorm.ok || !wRes.ok) continue; // already handled above

      // ValidatorManager.sol line 335:
      // if (uint256(weight) + uint256($._churnTracker.totalWeight) > type(uint64).max) revert InvalidTotalWeight(weight);
      if (wRes.value + churnState.totalWeight > UINT64_MAX) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'InvalidTotalWeight',
          title: stepLabel(step),
          explanation: `Adding weight ${wRes.canonical} to current contract totalWeight ${formatWeight(churnState.totalWeight)} overflows uint64; ValidatorManager reverts with InvalidTotalWeight.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      // ValidatorManager.sol line 350:
      // if ($._registeredValidators[nodeID] != bytes32(0)) revert NodeAlreadyRegistered(nodeID);
      const existing = findRegisteredValidator(step.nodeId);
      if (existing) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'NodeAlreadyRegistered',
          title: stepLabel(step),
          explanation: `Node ${step.nodeId} is already mapped in _registeredValidators with status "${existing.entry.status}"${existing.entry.status === 'PendingRemoved' ? ' (note: _registeredValidators is only cleared after completeValidatorRemoval)' : ''}.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      const churnBefore = churnState;
      const transition = applyCheckAndUpdateChurnTracker(churnState, wRes.value, 0n, currentTime);

      if (!transition.ok) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        const failMetrics = buildMetricsSnapshot(
          churnBefore,
          churnBefore,
          currentTime,
          transition.windowResetOccurred,
          transition.effectiveBaseWeight,
          transition.maxAllowedChurn,
          transition.churnUsedBefore,
          transition.weightDelta,
          transition.attemptedChurnAmount,
          pChainBefore,
          pChainBefore,
          op
        );
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: transition.errorCode,
          title: stepLabel(step),
          explanation: `${transition.message} Transaction reverts; validator is NOT registered.`,
          metrics: failMetrics,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      churnState = transition.nextState;
      const expiry = Number(currentTime + REGISTRATION_EXPIRY_SECONDS);
      validators.push({
        entry: {
          validationId: `sim-val-${idx + 1}-${nodeNorm.hex.slice(2, 10)}`,
          nodeId: step.nodeId.trim(),
          nodeIdHex: nodeNorm.hex,
          weight: wRes.canonical,
          status: 'PendingAdded',
          startedAt: null,
          endedAt: null,
          registrationExpiry: expiry,
          onPChain: false,
          label: step.label,
          health: step.health ? { ...step.health } : { online: null, synced: null, peerConnected: null },
        },
        nodeKey: nodeNorm.hex,
        weightBig: wRes.value,
      });

      const pChainAfter = computePChainActiveWeight(validators);
      const op = evaluateOperationalState(validators);
      const metrics = buildMetricsSnapshot(
        churnBefore,
        churnState,
        currentTime,
        transition.windowResetOccurred,
        transition.effectiveBaseWeight,
        transition.maxAllowedChurn,
        transition.churnUsedBefore,
        transition.weightDelta,
        transition.churnUsedAfter,
        pChainBefore,
        pChainAfter,
        op
      );

      const verdict: Verdict = baseIndeterminateReasons.length > 0 ? 'UNKNOWN' : 'PASS';
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const baseMsg = `${transition.windowResetOccurred ? 'New churn window initialized. ' : ''}initiateValidatorRegistration accepted (${formatWeight(transition.churnUsedAfter)} / ${formatWeight(transition.maxAllowedChurn)} churn used; contract totalWeight ${formatWeight(churnBefore.totalWeight)} → ${formatWeight(churnState.totalWeight)}). Status is PendingAdded; the P-Chain RegisterL1ValidatorTx must be accepted before T=${expiry}. The subsequent EVM acknowledgement may arrive later.`;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code: verdict === 'UNKNOWN' ? 'INDETERMINATE_SNAPSHOT' : 'InitiatedValidatorRegistration',
        title: stepLabel(step),
        explanation:
          verdict === 'UNKNOWN'
            ? `${baseMsg} Marked UNKNOWN due to snapshot provenance: ${baseIndeterminateReasons.join(' ')}`
            : baseMsg,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    if (step.kind === 'COMPLETE_ADD') {
      const target = findRegisteredValidator(step.targetNodeId);
      if (!target || target.entry.status !== 'PendingAdded') {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: target ? 'InvalidValidatorStatus' : 'InvalidValidationID',
          title: stepLabel(step),
          explanation: target
            ? `Cannot complete registration for ${step.targetNodeId}: current status is "${target.entry.status}", expected "PendingAdded".`
            : `No pending registration found for ${step.targetNodeId}.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      if (target.entry.registrationExpiry != null && Number(currentTime) > target.entry.registrationExpiry && !step.pChainAcceptedBeforeExpiry && !target.entry.onPChain) {
        const op = evaluateOperationalState(validators);
        if (indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'UNKNOWN',
          code: 'REGISTRATION_ACCEPTANCE_UNVERIFIED',
          title: stepLabel(step),
          explanation: `P-Chain registration expiry passed at T=${target.entry.registrationExpiry}. EVM completion may still succeed if registration was accepted before expiry; a verified acknowledgement is required.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      target.entry.status = 'Active';
      target.entry.startedAt = Number(currentTime);
      target.entry.onPChain = true;
      if (step.markConnectedAndSynced) {
        target.entry.health = { online: true, synced: true, peerConnected: true };
      }

      const pChainAfter = computePChainActiveWeight(validators);
      const op = evaluateOperationalState(validators);
      const view = inspectChurnWindowAt(churnState, currentTime);
      const metrics = buildMetricsSnapshot(
        churnState,
        churnState,
        currentTime,
        false,
        view.effectiveBaseWeight,
        view.maxAllowedChurn,
        view.churnUsedBefore,
        0n,
        view.churnUsedBefore,
        pChainBefore,
        pChainAfter,
        op
      );

      const verdict: Verdict = baseIndeterminateReasons.length > 0 ? 'UNKNOWN' : 'PASS';
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const baseMsg = `completeValidatorRegistration succeeded: ${step.targetNodeId} transitioned PendingAdded → Active. P-Chain active consensus weight increased ${formatWeight(pChainBefore)} → ${formatWeight(pChainAfter)} (no extra churn charged at completion).`;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code: verdict === 'UNKNOWN' ? 'INDETERMINATE_SNAPSHOT' : 'CompletedValidatorRegistration',
        title: stepLabel(step),
        explanation:
          verdict === 'UNKNOWN'
            ? `${baseMsg} Marked UNKNOWN due to snapshot provenance: ${baseIndeterminateReasons.join(' ')}`
            : baseMsg,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    if (step.kind === 'FAIL_ADD') {
      // Mirrors completeValidatorRemoval(messageIndex) when status == PendingAdded and P-Chain returns registered == false!
      // ValidatorManager.sol lines 596-602:
      //   $._churnTracker.totalWeight -= validator.weight;
      //   validator.status = ValidatorStatus.Invalidated;
      //   delete $._registeredValidators[validator.nodeID];
      const target = findRegisteredValidator(step.targetNodeId);
      if (!target || target.entry.status !== 'PendingAdded') {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'InvalidValidatorStatus',
          title: stepLabel(step),
          explanation: `Cannot invalidate ${step.targetNodeId}: status is "${target?.entry.status ?? 'Unknown'}", expected "PendingAdded".`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      const churnBefore = churnState;
      const nextTotalWeight = churnState.totalWeight - target.weightBig;
      churnState = {
        ...churnState,
        totalWeight: nextTotalWeight,
        // Crucial contract detail: churnAmount is NOT refunded when PendingAdded is Invalidated!
      };
      target.entry.status = 'Invalidated';
      target.entry.onPChain = false;

      const pChainAfter = computePChainActiveWeight(validators);
      const op = evaluateOperationalState(validators);
      const view = inspectChurnWindowAt(churnState, currentTime);
      const metrics = buildMetricsSnapshot(
        churnBefore,
        churnState,
        currentTime,
        false,
        view.effectiveBaseWeight,
        view.maxAllowedChurn,
        view.churnUsedBefore,
        0n,
        view.churnUsedBefore,
        pChainBefore,
        pChainAfter,
        op
      );

      const verdict: Verdict = baseIndeterminateReasons.length > 0 ? 'UNKNOWN' : 'PASS';
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const baseMsg = `completeValidatorRemoval(registered=false) cleaned up failed registration: ${step.targetNodeId} is now Invalidated and removed from _registeredValidators. Contract totalWeight dropped ${formatWeight(churnBefore.totalWeight)} → ${formatWeight(churnState.totalWeight)}, while consumed churn (${formatWeight(churnState.churnAmount)}) is NOT refunded in the current window.`;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code: verdict === 'UNKNOWN' ? 'INDETERMINATE_SNAPSHOT' : 'InvalidatedPendingRegistration',
        title: stepLabel(step),
        explanation:
          verdict === 'UNKNOWN'
            ? `${baseMsg} Marked UNKNOWN due to snapshot provenance: ${baseIndeterminateReasons.join(' ')}`
            : baseMsg,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    if (step.kind === 'INITIATE_REMOVE') {
      const target =
        findRegisteredValidator(step.targetNodeId) ??
        validators.find((v) => v.entry.nodeId.trim() === step.targetNodeId.trim());

      if (!target || target.entry.status !== 'Active') {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'InvalidValidatorStatus',
          title: stepLabel(step),
          explanation: target
            ? `ValidatorManager._initiateValidatorRemoval requires status "Active", but ${step.targetNodeId} has status "${target.entry.status}".`
            : `Validator ${step.targetNodeId} does not exist (status "Unknown").`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      const churnBefore = churnState;
      const removedWeight = target.weightBig;
      const transition = applyCheckAndUpdateChurnTracker(churnState, 0n, removedWeight, currentTime);

      if (!transition.ok) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        const failMetrics = buildMetricsSnapshot(
          churnBefore,
          churnBefore,
          currentTime,
          transition.windowResetOccurred,
          transition.effectiveBaseWeight,
          transition.maxAllowedChurn,
          transition.churnUsedBefore,
          transition.weightDelta,
          transition.attemptedChurnAmount,
          pChainBefore,
          pChainBefore,
          op
        );
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: transition.errorCode,
          title: stepLabel(step),
          explanation: `${transition.message} initiateValidatorRemoval reverts; ${step.targetNodeId} remains Active.`,
          metrics: failMetrics,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      churnState = transition.nextState;
      target.entry.status = 'PendingRemoved';
      target.entry.endedAt = Number(currentTime);
      target.pChainWeightBig ??= target.weightBig;
      target.weightBig = 0n;
      target.entry.weight = '0';
      // The manager records removal immediately. The model retains P-Chain consensus weight until COMPLETE_REMOVE acknowledges the exit.

      const pChainAfter = computePChainActiveWeight(validators);
      const op = evaluateOperationalState(validators);
      const metrics = buildMetricsSnapshot(
        churnBefore,
        churnState,
        currentTime,
        transition.windowResetOccurred,
        transition.effectiveBaseWeight,
        transition.maxAllowedChurn,
        transition.churnUsedBefore,
        transition.weightDelta,
        transition.churnUsedAfter,
        pChainBefore,
        pChainAfter,
        op
      );

      const verdict: Verdict = baseIndeterminateReasons.length > 0 ? 'UNKNOWN' : 'PASS';
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const pendingAdds = validators.filter((v) => v.entry.status === 'PendingAdded');
      const pendingWarn =
        pendingAdds.length > 0
          ? ` CAUTION: ${pendingAdds.length} replacement validator(s) are still PendingAdded (not active on P-Chain), so active P-Chain consensus weight is only ${formatWeight(pChainAfter)} while contract totalWeight is ${formatWeight(churnState.totalWeight)}!`
          : '';

      const baseMsg = `${transition.windowResetOccurred ? 'New churn window initialized (base weight ' + formatWeight(transition.effectiveBaseWeight) + ', limit ' + formatWeight(transition.maxAllowedChurn) + '). ' : ''}initiateValidatorRemoval accepted (${formatWeight(transition.churnUsedAfter)} / ${formatWeight(transition.maxAllowedChurn)} churn used; contract totalWeight ${formatWeight(churnBefore.totalWeight)} → ${formatWeight(churnState.totalWeight)}). Status is PendingRemoved; P-Chain weight is retained in the model until acknowledged exit. Do not power off before P-Chain SetL1ValidatorWeightTx + completeValidatorRemoval finish.${pendingWarn}`;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code: verdict === 'UNKNOWN' ? 'INDETERMINATE_SNAPSHOT' : 'InitiatedValidatorRemoval',
        title: stepLabel(step),
        explanation:
          verdict === 'UNKNOWN'
            ? `${baseMsg} Marked UNKNOWN due to snapshot provenance: ${baseIndeterminateReasons.join(' ')}`
            : baseMsg,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    if (step.kind === 'COMPLETE_REMOVE') {
      const target = findRegisteredValidator(step.targetNodeId);
      if (!target || target.entry.status !== 'PendingRemoved') {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'InvalidValidatorStatus',
          title: stepLabel(step),
          explanation: target
            ? `completeValidatorRemoval for exit requires status "PendingRemoved", but ${step.targetNodeId} has status "${target.entry.status}".`
            : `Validator ${step.targetNodeId} has no PendingRemoved validation period.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      target.entry.status = 'Completed';
      target.entry.onPChain = false;

      const pChainAfter = computePChainActiveWeight(validators);
      const op = evaluateOperationalState(validators);
      const view = inspectChurnWindowAt(churnState, currentTime);
      const metrics = buildMetricsSnapshot(
        churnState,
        churnState,
        currentTime,
        false,
        view.effectiveBaseWeight,
        view.maxAllowedChurn,
        view.churnUsedBefore,
        0n,
        view.churnUsedBefore,
        pChainBefore,
        pChainAfter,
        op
      );

      const verdict: Verdict = baseIndeterminateReasons.length > 0 ? 'UNKNOWN' : 'PASS';
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const baseMsg = `completeValidatorRemoval succeeded: P-Chain exit acknowledged, ${step.targetNodeId} is now Completed and cleared from _registeredValidators (NodeID may be reused if needed).`;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code: verdict === 'UNKNOWN' ? 'INDETERMINATE_SNAPSHOT' : 'CompletedValidatorRemoval',
        title: stepLabel(step),
        explanation:
          verdict === 'UNKNOWN'
            ? `${baseMsg} Marked UNKNOWN due to snapshot provenance: ${baseIndeterminateReasons.join(' ')}`
            : baseMsg,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
      continue;
    }

    if (step.kind === 'UPDATE_WEIGHT') {
      const wRes = parseUint64Decimal(step.newWeight, { allowZero: false });
      if (!wRes.ok) continue;

      const target =
        findRegisteredValidator(step.targetNodeId) ??
        validators.find((v) => v.entry.nodeId.trim() === step.targetNodeId.trim());

      if (!target || target.entry.status !== 'Active') {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: 'InvalidValidatorStatus',
          title: stepLabel(step),
          explanation: target
            ? `initiateValidatorWeightUpdate requires status "Active", but ${step.targetNodeId} is "${target.entry.status}".`
            : `Validator ${step.targetNodeId} not found.`,
          metrics: null,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      const churnBefore = churnState;
      const oldWeight = target.weightBig;
      const transition = applyCheckAndUpdateChurnTracker(churnState, wRes.value, oldWeight, currentTime);

      if (!transition.ok) {
        const op = evaluateOperationalState(validators);
        if (failedAtStepIndex === null) failedAtStepIndex = idx;
        const failMetrics = buildMetricsSnapshot(
          churnBefore,
          churnBefore,
          currentTime,
          transition.windowResetOccurred,
          transition.effectiveBaseWeight,
          transition.maxAllowedChurn,
          transition.churnUsedBefore,
          transition.weightDelta,
          transition.attemptedChurnAmount,
          pChainBefore,
          pChainBefore,
          op
        );
        stepResults.push({
          stepIndex: idx,
          step,
          timestamp: Number(currentTime),
          verdict: 'FAIL',
          code: transition.errorCode,
          title: stepLabel(step),
          explanation: `${transition.message} Weight update reverts.`,
          metrics: failMetrics,
          operational: op,
          validatorsAfter: cloneValidators(validators),
        });
        continue;
      }

      churnState = transition.nextState;
      target.pChainWeightBig ??= target.weightBig;
      target.weightBig = wRes.value;
      target.entry.weight = wRes.canonical;
      // Manager weight changes immediately, P-Chain consensus weight does not until Warp acknowledgement.
      const pChainAfter = pChainBefore;
      const op: OperationalAdvisory = { ...evaluateOperationalState(validators), status: 'UNKNOWN_TELEMETRY', confirmedOnlineBps: null, meets80PercentGuideline: null, headlines: ['Weight update initiated; P-Chain acknowledgement is not simulated.'], missingTelemetry: ['P-Chain weight acknowledgement'] };
      baseIndeterminateReasons.push('Pending weight update: subsequent P-Chain consensus weights are unverified.');
      const metrics = buildMetricsSnapshot(
        churnBefore,
        churnState,
        currentTime,
        transition.windowResetOccurred,
        transition.effectiveBaseWeight,
        transition.maxAllowedChurn,
        transition.churnUsedBefore,
        transition.weightDelta,
        transition.churnUsedAfter,
        pChainBefore,
        pChainAfter,
        op
      );

      const verdict: Verdict = baseIndeterminateReasons.length > 0 ? 'UNKNOWN' : 'PASS';
      if (verdict === 'UNKNOWN' && indeterminateAtStepIndex === null) indeterminateAtStepIndex = idx;

      const baseMsg = `${transition.windowResetOccurred ? 'New churn window initialized. ' : ''}Manager weight update initiated (P-Chain acknowledgment unverified): ${formatWeight(oldWeight)} → ${wRes.canonical} (delta ${formatWeight(transition.weightDelta)}; churn used ${formatWeight(transition.churnUsedAfter)} / ${formatWeight(transition.maxAllowedChurn)}).`;

      stepResults.push({
        stepIndex: idx,
        step,
        timestamp: Number(currentTime),
        verdict,
        code: verdict === 'UNKNOWN' ? 'INDETERMINATE_SNAPSHOT' : 'InitiatedValidatorWeightUpdate',
        title: stepLabel(step),
        explanation:
          verdict === 'UNKNOWN'
            ? `${baseMsg} Marked UNKNOWN due to snapshot provenance: ${baseIndeterminateReasons.join(' ')}`
            : baseMsg,
        metrics,
        operational: op,
        validatorsAfter: cloneValidators(validators),
      });
    }
  }

  // Overall verdict computation: never return PASS if any step failed, any step is UNKNOWN, or snapshot has indeterminate reasons!
  let overallVerdict: Verdict = 'PASS';
  if (baseIndeterminateReasons.length > 0 || indeterminateAtStepIndex !== null || plan.steps.length === 0) {
    overallVerdict = 'UNKNOWN';
  } else if (failedAtStepIndex !== null) {
    overallVerdict = 'FAIL';
  }

  // Aggregate operational status across steps
  let operationalStatus: OperationalStatus = 'OK_GUIDELINE';
  for (const s of stepResults) {
    if (s.operational.status === 'WARNING') {
      operationalStatus = 'WARNING';
      break;
    }
    if (s.operational.status === 'UNKNOWN_TELEMETRY') {
      operationalStatus = 'UNKNOWN_TELEMETRY';
    }
  }
  if (stepResults.length === 0) {
    operationalStatus = evaluateOperationalState(validators).status;
  }

  const keyFindings: string[] = [];
  if (baseIndeterminateReasons.length > 0) {
    keyFindings.push(`Indeterminate snapshot inputs: ${baseIndeterminateReasons.join(' | ')}`);
  }
  if (failedAtStepIndex !== null) {
    const failed = stepResults.find(s => s.stepIndex === failedAtStepIndex)!;
    keyFindings.push(`Blocked at Step ${failedAtStepIndex + 1} (${failed.title}): [${failed.code}] ${failed.explanation}`);
  } else if (overallVerdict === 'PASS') {
    keyFindings.push('All ValidatorManager contract churn & lifecycle transitions pass sequentially.');
  }
  if (operationalStatus === 'WARNING') {
    keyFindings.push('Operational risk flagged: active connected weight or premature node shutdown violates safe L1 operating guidelines.');
  } else if (operationalStatus === 'UNKNOWN_TELEMETRY') {
    keyFindings.push(
      'Node sync & peer-visibility telemetry is unverified; confirm new validator is synced/connected and P-Chain removal is finalized before powering off old node (AvalancheGo #2846).'
    );
  }

  const finalPChainWeight = computePChainActiveWeight(validators);
  const finalTimestamp = Number(currentTime);

  return {
    plan,
    overallVerdict,
    operationalStatus,
    failedAtStepIndex,
    indeterminateAtStepIndex,
    initialMetrics,
    finalMetrics: {
      contractTotalWeight: churnState ? formatWeight(churnState.totalWeight) : null,
      pChainActiveWeight: formatWeight(finalPChainWeight),
      finalTimestamp,
      totalElapsedSeconds: finalTimestamp - Math.floor(snapshot.provenance.evaluatedTimestamp),
    },
    steps: stepResults,
    keyFindings,
  };
}

/**
 * Builds the three canonical replacement sequence alternatives for comparing order-dependent churn effects.
 */
export function buildStandardReplacementPlans(params: {
  removeNodeId: string;
  addNodeId: string;
  addWeight: string;
  addLabel?: string;
  churnPeriodSeconds: number;
  newNodeVerifiedHealthy?: boolean;
}): PlanDefinition[] {
  const waitSeconds = Math.max(params.churnPeriodSeconds, 1);
  const health = params.newNodeVerifiedHealthy
    ? { online: true, synced: true, peerConnected: true }
    : { online: null, synced: null, peerConnected: null };

  return [
    {
      id: 'plan-same-window',
      name: 'Order A: Add + Remove in Same Window',
      summary: 'Adds replacement validator and immediately initiates removal of old validator without waiting for churn window reset.',
      steps: [
        {
          id: 'a-1',
          kind: 'INITIATE_ADD',
          nodeId: params.addNodeId,
          weight: params.addWeight,
          label: params.addLabel,
          health,
        },
        {
          id: 'a-2',
          kind: 'COMPLETE_ADD',
          targetNodeId: params.addNodeId,
          markConnectedAndSynced: params.newNodeVerifiedHealthy,
        },
        {
          id: 'a-3',
          kind: 'INITIATE_REMOVE',
          targetNodeId: params.removeNodeId,
        },
      ],
    },
    {
      id: 'plan-remove-first',
      name: 'Order B: Remove First → Wait Reset → Add New',
      summary: 'Removes old validator first, waits for a fresh churn period, then attempts to add the replacement validator against the reduced base weight.',
      steps: [
        {
          id: 'b-1',
          kind: 'INITIATE_REMOVE',
          targetNodeId: params.removeNodeId,
        },
        {
          id: 'b-2',
          kind: 'COMPLETE_REMOVE',
          targetNodeId: params.removeNodeId,
        },
        {
          id: 'b-3',
          kind: 'WAIT',
          durationSeconds: waitSeconds,
          note: 'Wait full churnPeriodSeconds',
        },
        {
          id: 'b-4',
          kind: 'INITIATE_ADD',
          nodeId: params.addNodeId,
          weight: params.addWeight,
          label: params.addLabel,
          health,
        },
      ],
    },
    {
      id: 'plan-add-wait-remove',
      name: 'Order C: Add & Complete → Wait Reset → Remove Old',
      summary: 'Adds and completes replacement on P-Chain before 24h expiry, waits for churn period reset (raising base weight), then removes old validator.',
      steps: [
        {
          id: 'c-1',
          kind: 'INITIATE_ADD',
          nodeId: params.addNodeId,
          weight: params.addWeight,
          label: params.addLabel,
          health,
        },
        {
          id: 'c-2',
          kind: 'COMPLETE_ADD',
          targetNodeId: params.addNodeId,
          markConnectedAndSynced: params.newNodeVerifiedHealthy,
        },
        {
          id: 'c-3',
          kind: 'WAIT',
          durationSeconds: waitSeconds,
          note: 'Wait full churnPeriodSeconds for new base weight',
        },
        {
          id: 'c-4',
          kind: 'INITIATE_REMOVE',
          targetNodeId: params.removeNodeId,
        },
        {
          id: 'c-5',
          kind: 'COMPLETE_REMOVE',
          targetNodeId: params.removeNodeId,
        },
      ],
    },
  ];
}

export function comparePlans(snapshot: L1Snapshot, plans: PlanDefinition[]): PlanComparisonReport {
  const canPreviewModel = snapshot.provenance.mode === 'LIVE' && snapshot.provenance.contractSupport === 'abi-compatible-unverified' && snapshot.provenance.indeterminateReasons.length === 1 && snapshot.provenance.indeterminateReasons[0] === LIVE_IMPLEMENTATION_UNATTESTED && !snapshot.provenance.isStale && snapshot.provenance.evmBlockTimestamp != null && Math.abs(Math.floor(Date.now()/1000)-snapshot.provenance.evmBlockTimestamp) <= snapshot.provenance.stalenessThresholdSeconds;
  const evaluations = plans.map((p) => {
    const result = simulatePlan(snapshot, p);
    if (canPreviewModel) {
      const assumed: L1Snapshot = { ...snapshot, provenance: { ...snapshot.provenance, mode: 'MANUAL', contractSupport: 'ValidatorManager-v2-acp99', indeterminateReasons: [] } };
      result.conditionalModelVerdict = simulatePlan(assumed,p).overallVerdict;
    }
    return result;
  });
  const passing = evaluations.find((e) => e.overallVerdict === 'PASS');

  let comparisonSummary: string;
  if (snapshot.provenance.indeterminateReasons.length > 0) {
    comparisonSummary = `Snapshot has missing/stale/unsupported fields (${snapshot.provenance.indeterminateReasons.join('; ')}); no sequence is marked PASS without verified live contract & validator state.`;
  } else if (passing) {
    const failedCount = evaluations.filter((e) => e.overallVerdict === 'FAIL').length;
    comparisonSummary = `${passing.plan.name} passes contract churn rules (${failedCount} alternative order(s) rejected by ValidatorManager). Review operational node-connectivity checks before shutting down hardware.`;
  } else if (evaluations.some(e => e.overallVerdict === 'UNKNOWN')) {
    comparisonSummary = 'One or more sequences are indeterminate. Verify missing evidence before selecting any operation.';
  } else {
    comparisonSummary = 'None of the evaluated sequences pass under current churn limits and weights; consider multi-period staged weight adjustments.';
  }

  return {
    generatedAtIso: new Date().toISOString(),
    snapshot,
    evaluations,
    recommendedPlanId: passing ? passing.plan.id : null,
    comparisonSummary,
  };
}
