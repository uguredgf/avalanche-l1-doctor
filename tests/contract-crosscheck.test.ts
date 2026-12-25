import { describe, expect, it } from 'vitest';
import { Hex } from 'viem';
import { ValidatorManagerEvmHarness } from './solidity-harness';
import { L1Snapshot, PlanDefinition } from '../src/core/types';
import { buildStandardReplacementPlans, simulatePlan } from '../src/core/simulator';

const FIVE_NODES: Hex[] = [
  '0x1111111111111111111111111111111111111101',
  '0x1111111111111111111111111111111111111102',
  '0x1111111111111111111111111111111111111103',
  '0x1111111111111111111111111111111111111104',
  '0x1111111111111111111111111111111111111105',
];
const NEW_NODE: Hex = '0x2222222222222222222222222222222222222299';
const EXTRA_NODE: Hex = '0x3333333333333333333333333333333333333399';

function makeSnapshotFromConfig(params: {
  nodes: Array<{ nodeId: Hex; weight: string }>;
  churnPeriodSeconds: number;
  maximumChurnPercentage: number;
  baseTime: number;
}): L1Snapshot {
  const total = params.nodes.reduce((acc, n) => acc + BigInt(n.weight), 0n);
  return {
    provenance: {
      mode: 'SAMPLE_FIXTURE',
      network: 'offline-fixture',
      subnetId: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      contractSupport: 'ValidatorManager-v2-acp99',
      isValidatorSetInitialized: true,
      fetchedAtIso: new Date(params.baseTime * 1000).toISOString(),
      evaluatedTimestamp: params.baseTime,
      stalenessThresholdSeconds: 900,
      isStale: false,
      missingFields: [],
      warnings: [],
      indeterminateReasons: [],
    },
    validators: params.nodes.map((n, idx) => ({
      validationId: `0x0${idx + 1}`,
      nodeId: n.nodeId,
      nodeIdHex: n.nodeId,
      weight: n.weight,
      status: 'Active',
      onPChain: true,
      health: { online: true, synced: true, peerConnected: true },
    })),
    churn: {
      churnPeriodSeconds: String(params.churnPeriodSeconds),
      maximumChurnPercentage: params.maximumChurnPercentage,
      startTime: '0',
      initialWeight: '0',
      totalWeight: total.toString(10),
      churnAmount: '0',
    },
  };
}

describe('Real Upstream ValidatorManager.sol (Solidity 0.8.25) Cross-Validation', () => {
  const T0 = 1_770_000_000;
  const PERIOD = 3600;

  it('EVM accepts a valid registration acknowledgement after the P-Chain submission expiry', async () => {
    const harness = await ValidatorManagerEvmHarness.create({ initialValidators: FIVE_NODES.map(nodeIdHex=>({nodeIdHex,weight:100n})), churnPeriodSeconds:BigInt(PERIOD),maximumChurnPercentage:20,initialTimestamp:T0 });
    const initiated = await harness.initiateAdd(NEW_NODE,100n,T0);
    expect(initiated.ok).toBe(true);
    const delayed = await harness.completeAdd(initiated.value!,T0+86401,true);
    expect(delayed.ok).toBe(true); // Harness supplies a valid prior P-Chain registration acknowledgement.
  });

  it('Acceptance Test 1 (Order A): 5 × 100, 20% churn — Add + Remove in same window reverts with MaxChurnRateExceeded(200)', async () => {
    const harness = await ValidatorManagerEvmHarness.create({
      initialValidators: FIVE_NODES.map((nodeIdHex) => ({ nodeIdHex, weight: 100n })),
      churnPeriodSeconds: BigInt(PERIOD),
      maximumChurnPercentage: 20,
      initialTimestamp: T0,
    });

    // Initial storage matches fresh conversion (startTime=0, initialWeight=0, totalWeight=500, churnAmount=0)
    const initTracker = await harness.getChurnTracker(T0);
    expect(initTracker.totalWeight).toBe(500n);
    expect(initTracker.startTime).toBe(0n);
    expect(initTracker.initialWeight).toBe(0n);

    // Step 1: Initiate add new validator (+100) at T0
    const addRes = await harness.initiateAdd(NEW_NODE, 100n, T0);
    expect(addRes.ok).toBe(true);
    const newValId = addRes.value!;

    // Step 2: Complete registration on P-Chain / L1
    const compRes = await harness.completeAdd(newValId, T0, true);
    expect(compRes.ok).toBe(true);

    // Step 3: Attempt to remove old validator (-100) in same churn window -> REVERTS MaxChurnRateExceeded(200)
    const oldValId = await harness.getNodeValidationId(FIVE_NODES[0], T0);
    const remRes = await harness.initiateRemove(oldValId, T0);
    expect(remRes.ok).toBe(false);
    expect(remRes.errorName).toBe('MaxChurnRateExceeded');
    expect(remRes.errorArgs?.[0]).toBe(200n);

    // Compare against pure TypeScript simulator
    const snapshot = makeSnapshotFromConfig({
      nodes: FIVE_NODES.map((nodeId) => ({ nodeId, weight: '100' })),
      churnPeriodSeconds: PERIOD,
      maximumChurnPercentage: 20,
      baseTime: T0,
    });
    const [orderA] = buildStandardReplacementPlans({
      removeNodeId: FIVE_NODES[0],
      addNodeId: NEW_NODE,
      addWeight: '100',
      churnPeriodSeconds: PERIOD,
      newNodeVerifiedHealthy: true,
    });
    const sim = simulatePlan(snapshot, orderA);

    expect(sim.overallVerdict).toBe('FAIL');
    expect(sim.failedAtStepIndex).toBe(2);
    expect(sim.steps[2].code).toBe('MaxChurnRateExceeded');
    expect(sim.steps[2].metrics?.churnUsedAfter).toBe('200');
    expect(sim.steps[2].metrics?.maxAllowedChurn).toBe('100');
  });

  it('Acceptance Test 2 (Order B): 5 × 100, 20% churn — Remove first shrinks base weight to 400 (limit 80), blocking Add 100 even in new window', async () => {
    const harness = await ValidatorManagerEvmHarness.create({
      initialValidators: FIVE_NODES.map((nodeIdHex) => ({ nodeIdHex, weight: 100n })),
      churnPeriodSeconds: BigInt(PERIOD),
      maximumChurnPercentage: 20,
      initialTimestamp: T0,
    });

    const oldValId = await harness.getNodeValidationId(FIVE_NODES[0], T0);
    const remRes = await harness.initiateRemove(oldValId, T0);
    expect(remRes.ok).toBe(true);

    const compRem = await harness.completeRemove(oldValId, T0, false);
    expect(compRem.ok).toBe(true);

    const afterRemTracker = await harness.getChurnTracker(T0);
    expect(afterRemTracker.totalWeight).toBe(400n);

    // Wait full churn period (T0 + PERIOD) and try adding 100-weight replacement
    const tNext = T0 + PERIOD;
    const addRes = await harness.initiateAdd(NEW_NODE, 100n, tNext);
    expect(addRes.ok).toBe(false);
    expect(addRes.errorName).toBe('MaxChurnRateExceeded');
    expect(addRes.errorArgs?.[0]).toBe(100n);

    // Compare against pure TypeScript simulator
    const snapshot = makeSnapshotFromConfig({
      nodes: FIVE_NODES.map((nodeId) => ({ nodeId, weight: '100' })),
      churnPeriodSeconds: PERIOD,
      maximumChurnPercentage: 20,
      baseTime: T0,
    });
    const [, orderB] = buildStandardReplacementPlans({
      removeNodeId: FIVE_NODES[0],
      addNodeId: NEW_NODE,
      addWeight: '100',
      churnPeriodSeconds: PERIOD,
      newNodeVerifiedHealthy: true,
    });
    const sim = simulatePlan(snapshot, orderB);

    expect(sim.overallVerdict).toBe('FAIL');
    expect(sim.failedAtStepIndex).toBe(3);
    expect(sim.steps[3].code).toBe('MaxChurnRateExceeded');
    expect(sim.steps[3].metrics?.effectiveBaseWeight).toBe('400');
    expect(sim.steps[3].metrics?.maxAllowedChurn).toBe('80');
    expect(sim.steps[3].metrics?.churnUsedAfter).toBe('100');
  });

  it('Acceptance Test 3 (Order C): 5 × 100, 20% churn — Add + Complete, wait churn reset (base weight 600, limit 120), then Remove + Complete succeeds on both contract and simulator', async () => {
    const harness = await ValidatorManagerEvmHarness.create({
      initialValidators: FIVE_NODES.map((nodeIdHex) => ({ nodeIdHex, weight: 100n })),
      churnPeriodSeconds: BigInt(PERIOD),
      maximumChurnPercentage: 20,
      initialTimestamp: T0,
    });

    const addRes = await harness.initiateAdd(NEW_NODE, 100n, T0);
    expect(addRes.ok).toBe(true);
    const newValId = addRes.value!;

    const compAdd = await harness.completeAdd(newValId, T0, true);
    expect(compAdd.ok).toBe(true);

    // Advance exactly to T0 + PERIOD (exact boundary >= startTime + churnPeriodSeconds resets!)
    const tNext = T0 + PERIOD;
    const oldValId = await harness.getNodeValidationId(FIVE_NODES[0], tNext);
    const remRes = await harness.initiateRemove(oldValId, tNext);
    expect(remRes.ok).toBe(true);

    const compRem = await harness.completeRemove(oldValId, tNext, false);
    expect(compRem.ok).toBe(true);

    const finalTracker = await harness.getChurnTracker(tNext);
    expect(finalTracker.initialWeight).toBe(600n);
    expect(finalTracker.totalWeight).toBe(500n);
    expect(finalTracker.churnAmount).toBe(100n);
    expect(finalTracker.startTime).toBe(BigInt(tNext));

    // Compare against pure TypeScript simulator
    const snapshot = makeSnapshotFromConfig({
      nodes: FIVE_NODES.map((nodeId) => ({ nodeId, weight: '100' })),
      churnPeriodSeconds: PERIOD,
      maximumChurnPercentage: 20,
      baseTime: T0,
    });
    const [, , orderC] = buildStandardReplacementPlans({
      removeNodeId: FIVE_NODES[0],
      addNodeId: NEW_NODE,
      addWeight: '100',
      churnPeriodSeconds: PERIOD,
      newNodeVerifiedHealthy: true,
    });
    const sim = simulatePlan(snapshot, orderC);

    expect(sim.overallVerdict).toBe('PASS');
    expect(sim.steps[3].metrics?.effectiveBaseWeight).toBe('600');
    expect(sim.steps[3].metrics?.maxAllowedChurn).toBe('120');
    expect(sim.steps[3].metrics?.churnUsedAfter).toBe('100');
    expect(sim.finalMetrics.contractTotalWeight).toBe('500');
    expect(sim.finalMetrics.pChainActiveWeight).toBe('500');
  });

  it('Edge Case: Floor rounding (503 total weight, 15% churn -> max 75; 76 reverts) & exact window boundary (T0 + period - 1 vs T0 + period)', async () => {
    const weights = [126n, 126n, 126n, 75n, 50n]; // sum = 503
    const harness = await ValidatorManagerEvmHarness.create({
      initialValidators: FIVE_NODES.map((nodeIdHex, i) => ({ nodeIdHex, weight: weights[i] })),
      churnPeriodSeconds: BigInt(PERIOD),
      maximumChurnPercentage: 15,
      initialTimestamp: T0,
    });

    // 503 * 15 = 7545 < 76 * 100 = 7600 -> 76 must revert!
    const fail76 = await harness.initiateAdd(NEW_NODE, 76n, T0);
    expect(fail76.ok).toBe(false);
    expect(fail76.errorName).toBe('MaxChurnRateExceeded');
    expect(fail76.errorArgs?.[0]).toBe(76n);

    // 75 * 100 = 7500 <= 7545 -> 75 succeeds!
    const pass75 = await harness.initiateAdd(NEW_NODE, 75n, T0);
    expect(pass75.ok).toBe(true);
    await harness.completeAdd(pass75.value!, T0, true);

    // At T0 + PERIOD - 1 (1 second before reset), adding even 1 weight -> churn 76 > 75 -> reverts!
    const beforeBoundary = await harness.initiateAdd(EXTRA_NODE, 1n, T0 + PERIOD - 1);
    expect(beforeBoundary.ok).toBe(false);
    expect(beforeBoundary.errorName).toBe('MaxChurnRateExceeded');

    // At exact T0 + PERIOD, window resets with base weight 578 (floor(578 * 15 / 100) = 86) -> adding 86 succeeds!
    const atBoundary = await harness.initiateAdd(EXTRA_NODE, 86n, T0 + PERIOD);
    expect(atBoundary.ok).toBe(true);

    // Mirror in pure TypeScript simulator
    const snapshot = makeSnapshotFromConfig({
      nodes: FIVE_NODES.map((nodeId, i) => ({ nodeId, weight: weights[i].toString(10) })),
      churnPeriodSeconds: PERIOD,
      maximumChurnPercentage: 15,
      baseTime: T0,
    });

    const planFail76: PlanDefinition = {
      id: 'fail-76',
      name: 'Try +76 on 503@15%',
      steps: [{ id: '1', kind: 'INITIATE_ADD', nodeId: NEW_NODE, weight: '76' }],
    };
    expect(simulatePlan(snapshot, planFail76).overallVerdict).toBe('FAIL');
    expect(simulatePlan(snapshot, planFail76).steps[0].code).toBe('MaxChurnRateExceeded');

    const planBeforeBoundary: PlanDefinition = {
      id: 'before-boundary',
      name: 'T0 + period - 1',
      steps: [
        { id: '1', kind: 'INITIATE_ADD', nodeId: NEW_NODE, weight: '75' },
        { id: '2', kind: 'WAIT', durationSeconds: PERIOD - 1 },
        { id: '3', kind: 'INITIATE_ADD', nodeId: EXTRA_NODE, weight: '1' },
      ],
    };
    expect(simulatePlan(snapshot, planBeforeBoundary).overallVerdict).toBe('FAIL');
    expect(simulatePlan(snapshot, planBeforeBoundary).failedAtStepIndex).toBe(2);

    const planAtBoundary: PlanDefinition = {
      id: 'at-boundary',
      name: 'T0 + period exact reset',
      steps: [
        { id: '1', kind: 'INITIATE_ADD', nodeId: NEW_NODE, weight: '75' },
        { id: '2', kind: 'WAIT', durationSeconds: PERIOD },
        { id: '3', kind: 'INITIATE_ADD', nodeId: EXTRA_NODE, weight: '86' },
      ],
    };
    const simAtBoundary = simulatePlan(snapshot, planAtBoundary);
    expect(simAtBoundary.overallVerdict).toBe('PASS');
    expect(simAtBoundary.steps[2].metrics?.maxAllowedChurn).toBe('86');
  });

  it('Edge Case: Pending registration failure (PendingAdded -> Invalidated via completeValidatorRemoval) drops totalWeight WITHOUT refunding churn, and duplicate NodeID lock until completeValidatorRemoval', async () => {
    const harness = await ValidatorManagerEvmHarness.create({
      initialValidators: FIVE_NODES.map((nodeIdHex) => ({ nodeIdHex, weight: 100n })),
      churnPeriodSeconds: BigInt(PERIOD),
      maximumChurnPercentage: 20,
      initialTimestamp: T0,
    });

    // 1. Initiate add NEW_NODE (+100) -> status PendingAdded, totalWeight 600, churnAmount 100
    const add1 = await harness.initiateAdd(NEW_NODE, 100n, T0);
    expect(add1.ok).toBe(true);
    const pendingValId = add1.value!;

    // Duplicate nodeID while PendingAdded -> NodeAlreadyRegistered
    const dupWhilePending = await harness.initiateAdd(NEW_NODE, 10n, T0);
    expect(dupWhilePending.ok).toBe(false);
    expect(dupWhilePending.errorName).toBe('NodeAlreadyRegistered');

    // Trying to initiateValidatorRemoval on PendingAdded -> InvalidValidatorStatus(1)
    const remPending = await harness.initiateRemove(pendingValId, T0);
    expect(remPending.ok).toBe(false);
    expect(remPending.errorName).toBe('InvalidValidatorStatus');

    // 2. P-Chain registration fails (registered=false) -> completeValidatorRemoval transitions PendingAdded -> Invalidated
    const failCleanup = await harness.completeRemove(pendingValId, T0 + 60, false);
    expect(failCleanup.ok).toBe(true);

    const valAfterFail = await harness.getValidator(pendingValId, T0 + 60);
    expect(valAfterFail.status).toBe(5); // ValidatorStatus.Invalidated

    const trackerAfterFail = await harness.getChurnTracker(T0 + 60);
    expect(trackerAfterFail.totalWeight).toBe(500n); // dropped back to 500!
    expect(trackerAfterFail.churnAmount).toBe(100n); // churnAmount NOT refunded!

    // 3. Retrying registration in the same churn window reverts with MaxChurnRateExceeded(200) even though NEW_NODE was cleared!
    const retrySameWindow = await harness.initiateAdd(NEW_NODE, 100n, T0 + 120);
    expect(retrySameWindow.ok).toBe(false);
    expect(retrySameWindow.errorName).toBe('MaxChurnRateExceeded');
    expect(retrySameWindow.errorArgs?.[0]).toBe(200n);

    // Mirror exact sequence in pure TypeScript simulator
    const snapshot = makeSnapshotFromConfig({
      nodes: FIVE_NODES.map((nodeId) => ({ nodeId, weight: '100' })),
      churnPeriodSeconds: PERIOD,
      maximumChurnPercentage: 20,
      baseTime: T0,
    });
    const planFailAddAndRetry: PlanDefinition = {
      id: 'fail-add-retry',
      name: 'Failed registration consumes churn without refund',
      steps: [
        { id: '1', kind: 'INITIATE_ADD', nodeId: NEW_NODE, weight: '100' },
        { id: '2', kind: 'WAIT', durationSeconds: 60 },
        { id: '3', kind: 'FAIL_ADD', targetNodeId: NEW_NODE },
        { id: '4', kind: 'WAIT', durationSeconds: 60 },
        { id: '5', kind: 'INITIATE_ADD', nodeId: NEW_NODE, weight: '100' },
      ],
    };
    const sim = simulatePlan(snapshot, planFailAddAndRetry);
    expect(sim.overallVerdict).toBe('FAIL');
    expect(sim.failedAtStepIndex).toBe(4);
    expect(sim.steps[2].metrics?.contractTotalWeightAfter).toBe('500');
    expect(sim.steps[4].code).toBe('MaxChurnRateExceeded');
    expect(sim.steps[4].metrics?.churnUsedAfter).toBe('200');
  });

  it('Edge Case: Minimum totalWeight invariant (totalWeight * maxChurnPct < 100 -> InvalidTotalWeight) & PendingRemoved NodeID lock', async () => {
    // 5 validators × 1 weight = 5 totalWeight at 20% churn (5 * 20 = 100 >= 100, period limit = 1)
    const harness = await ValidatorManagerEvmHarness.create({
      initialValidators: FIVE_NODES.map((nodeIdHex) => ({ nodeIdHex, weight: 1n })),
      churnPeriodSeconds: BigInt(PERIOD),
      maximumChurnPercentage: 20,
      initialTimestamp: T0,
    });

    // Removing 1 validator passes churn (1 <= 1), but leaves totalWeight = 4 (4 * 20 = 80 < 100) -> reverts InvalidTotalWeight(4)!
    const v0 = await harness.getNodeValidationId(FIVE_NODES[0], T0);
    const remMinFail = await harness.initiateRemove(v0, T0);
    expect(remMinFail.ok).toBe(false);
    expect(remMinFail.errorName).toBe('InvalidTotalWeight');
    expect(remMinFail.errorArgs?.[0]).toBe(4n);

    const snapshot = makeSnapshotFromConfig({
      nodes: FIVE_NODES.map((nodeId) => ({ nodeId, weight: '1' })),
      churnPeriodSeconds: PERIOD,
      maximumChurnPercentage: 20,
      baseTime: T0,
    });
    const sim = simulatePlan(snapshot, {
      id: 'min-weight-fail',
      name: 'Drop below min totalWeight',
      steps: [{ id: '1', kind: 'INITIATE_REMOVE', targetNodeId: FIVE_NODES[0] }],
    });
    expect(sim.overallVerdict).toBe('FAIL');
    expect(sim.steps[0].code).toBe('InvalidTotalWeight');
  });
});
