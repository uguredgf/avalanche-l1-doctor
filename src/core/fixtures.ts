import { L1Snapshot, PlanDefinition } from './types';
import { buildStandardReplacementPlans } from './simulator';

export interface SampleScenarioPreset {
  id: string;
  badge: 'SAMPLE / FIXTURE';
  title: string;
  subtitle: string;
  snapshot: L1Snapshot;
  defaultRemoveNodeId: string;
  defaultAddNodeId: string;
  defaultAddWeight: string;
  plans: PlanDefinition[];
}

const SAMPLE_NODE_HEX = [
  '0x1111111111111111111111111111111111111101',
  '0x1111111111111111111111111111111111111102',
  '0x1111111111111111111111111111111111111103',
  '0x1111111111111111111111111111111111111104',
  '0x1111111111111111111111111111111111111105',
  '0x2222222222222222222222222222222222222299',
] as const;

export const CANONICAL_5X100_SAMPLE: SampleScenarioPreset = (() => {
  const baseTime = 1_770_000_000;
  const churnPeriodSeconds = 3600; // 1 hour (<= 86400s MAXIMUM_CHURN_PERIOD_LENGTH)
  const snapshot: L1Snapshot = {
    provenance: {
      mode: 'SAMPLE_FIXTURE',
      fixtureId: 'sample-5x100-churn20',
      fixtureTitle: 'SAMPLE / FIXTURE — 5 × 100 Equal Validators (20% Churn)',
      network: 'offline-fixture',
      subnetId: 'SampleSubnet5x100EqualWeight20PctChurnFixture',
      blockchainName: 'Sample Permissioned PoA L1 (Offline Fixture)',
      validatorManagerAddress: '0x0feedc0de0000000000000000000000000000000',
      contractSupport: 'ValidatorManager-v2-acp99',
      isValidatorSetInitialized: true,
      pChainEndpoint: 'offline-fixture://p-chain',
      pChainHeight: '100000',
      dataApiEndpoint: 'offline-fixture://data-api',
      evmBlockNumber: '5000',
      evmBlockTimestamp: baseTime,
      fetchedAtIso: new Date(baseTime * 1000).toISOString(),
      evaluatedTimestamp: baseTime,
      stalenessThresholdSeconds: 900,
      isStale: false,
      missingFields: ['Live node RPC peer/sync telemetry (offline fixture)'],
      warnings: [
        'Offline SAMPLE / FIXTURE dataset for deterministic comparison of replacement orders.',
      ],
      indeterminateReasons: [],
    },
    validators: [1, 2, 3, 4, 5].map((n, i) => ({
      validationId: `0x000000000000000000000000000000000000000000000000000000000000000${n}`,
      nodeId: SAMPLE_NODE_HEX[i],
      nodeIdHex: SAMPLE_NODE_HEX[i],
      weight: '100',
      status: 'Active',
      startedAt: baseTime - 86_400,
      onPChain: true,
      label: `Validator #${n}`,
      health: {
        online: true,
        synced: true,
        peerConnected: i < 4 ? true : null, // Validator #5 lacks confirmed peer check to demonstrate telemetry honesty
      },
    })),
    churn: {
      churnPeriodSeconds: String(churnPeriodSeconds),
      maximumChurnPercentage: 20,
      startTime: '0',
      initialWeight: '0',
      totalWeight: '500',
      churnAmount: '0',
    },
  };

  return {
    id: 'sample-5x100-churn20',
    badge: 'SAMPLE / FIXTURE',
    title: '5 × 100 Validators, 20% Churn (Canonical Replacement)',
    subtitle: 'Demonstrates why same-window replacement (200/100) and remove-first (100/80) fail, while add-complete-wait-remove (100/120) passes.',
    snapshot,
    defaultRemoveNodeId: SAMPLE_NODE_HEX[0],
    defaultAddNodeId: SAMPLE_NODE_HEX[5],
    defaultAddWeight: '100',
    plans: buildStandardReplacementPlans({
      removeNodeId: SAMPLE_NODE_HEX[0],
      addNodeId: SAMPLE_NODE_HEX[5],
      addWeight: '100',
      addLabel: 'Replacement Validator #6',
      churnPeriodSeconds,
      newNodeVerifiedHealthy: false,
    }),
  };
})();

export const FLOOR_ROUNDING_EDGE_SAMPLE: SampleScenarioPreset = (() => {
  const baseTime = 1_770_100_000;
  const churnPeriodSeconds = 86_400; // 24h max period
  const snapshot: L1Snapshot = {
    provenance: {
      mode: 'SAMPLE_FIXTURE',
      fixtureId: 'sample-rounding-503-15pct',
      fixtureTitle: 'SAMPLE / FIXTURE — Integer Rounding & 24h Expiry Edge Case',
      network: 'offline-fixture',
      subnetId: 'SampleSubnetRounding503Weight15PctChurnFixture',
      blockchainName: 'Sample Rounding & Maintenance L1 (Offline Fixture)',
      validatorManagerAddress: '0xfacade0000000000000000000000000000000000',
      contractSupport: 'ValidatorManager-v2-acp99',
      isValidatorSetInitialized: true,
      pChainHeight: '100250',
      evmBlockNumber: '9200',
      evmBlockTimestamp: baseTime,
      fetchedAtIso: new Date(baseTime * 1000).toISOString(),
      evaluatedTimestamp: baseTime,
      stalenessThresholdSeconds: 900,
      isStale: false,
      missingFields: [],
      warnings: [
        'Offline SAMPLE / FIXTURE: 503 total weight at 15% churn yields floor(503 * 15 / 100) = 75 max churn (76 reverts).',
      ],
      indeterminateReasons: [],
    },
    validators: [
      {
        validationId: '0x01',
        nodeId: SAMPLE_NODE_HEX[0],
        nodeIdHex: SAMPLE_NODE_HEX[0],
        weight: '126',
        status: 'Active',
        onPChain: true,
        label: 'Core Node A (126)',
        health: { online: true, synced: true, peerConnected: true },
      },
      {
        validationId: '0x02',
        nodeId: SAMPLE_NODE_HEX[1],
        nodeIdHex: SAMPLE_NODE_HEX[1],
        weight: '126',
        status: 'Active',
        onPChain: true,
        label: 'Core Node B (126)',
        health: { online: true, synced: true, peerConnected: true },
      },
      {
        validationId: '0x03',
        nodeId: SAMPLE_NODE_HEX[2],
        nodeIdHex: SAMPLE_NODE_HEX[2],
        weight: '126',
        status: 'Active',
        onPChain: true,
        label: 'Core Node C (126)',
        health: { online: true, synced: true, peerConnected: true },
      },
      {
        validationId: '0x04',
        nodeId: SAMPLE_NODE_HEX[3],
        nodeIdHex: SAMPLE_NODE_HEX[3],
        weight: '75',
        status: 'Active',
        onPChain: true,
        label: 'Edge Node D (75)',
        health: { online: true, synced: true, peerConnected: true },
      },
      {
        validationId: '0x05',
        nodeId: SAMPLE_NODE_HEX[4],
        nodeIdHex: SAMPLE_NODE_HEX[4],
        weight: '50',
        status: 'Active',
        onPChain: true,
        label: 'Edge Node E (50)',
        health: { online: true, synced: true, peerConnected: true },
      },
    ],
    churn: {
      churnPeriodSeconds: String(churnPeriodSeconds),
      maximumChurnPercentage: 15,
      startTime: String(baseTime - 1800),
      initialWeight: '503',
      totalWeight: '503',
      churnAmount: '0',
    },
  };

  return {
    id: 'sample-rounding-503-15pct',
    badge: 'SAMPLE / FIXTURE',
    title: '503 Total Weight, 15% Churn (Floor Rounding & Maintenance Check)',
    subtitle: 'floor(503 × 15 / 100) = 75 allowed churn. Shows exact integer truncation and 80% active maintenance threshold.',
    snapshot,
    defaultRemoveNodeId: SAMPLE_NODE_HEX[3],
    defaultAddNodeId: SAMPLE_NODE_HEX[5],
    defaultAddWeight: '75',
    plans: [
      ...buildStandardReplacementPlans({
        removeNodeId: SAMPLE_NODE_HEX[3],
        addNodeId: SAMPLE_NODE_HEX[5],
        addWeight: '75',
        addLabel: 'Replacement Edge Node F (75)',
        churnPeriodSeconds,
        newNodeVerifiedHealthy: true,
      }),
      {
        id: 'plan-maintenance-drop-below-80',
        name: 'Maintenance Check: Take Core Node A (126/503) Offline',
        summary: 'Simulates stopping a 126-weight validator during rolling upgrade (remaining 377/503 = 74.95% < 80% operational guideline).',
        steps: [
          {
            id: 'm-1',
            kind: 'STOP_NODE',
            targetNodeId: SAMPLE_NODE_HEX[0],
            note: 'Rolling OS/AvalancheGo upgrade reboot',
          },
        ],
      },
    ],
  };
})();

export const PARTIAL_MISSING_RPC_SAMPLE: SampleScenarioPreset = (() => {
  const baseTime = 1_770_200_000;
  const snapshot: L1Snapshot = {
    provenance: {
      mode: 'SAMPLE_FIXTURE',
      fixtureId: 'sample-missing-rpc-indeterminate',
      fixtureTitle: 'SAMPLE / FIXTURE — Missing L1 EVM RPC (Honest UNKNOWN Fallback)',
      network: 'offline-fixture',
      subnetId: 'JYgGCBey1VhVPJJjAhpnt9g7r6yUc9AKxFUZUJMRA6LgcW6Gp',
      blockchainName: 'Private-RPC L1 Example (Offline Fixture)',
      validatorManagerAddress: '0xfacade0000000000000000000000000000000000',
      contractSupport: 'missing-rpc',
      isValidatorSetInitialized: null,
      pChainHeight: '312355',
      fetchedAtIso: new Date(baseTime * 1000).toISOString(),
      evaluatedTimestamp: baseTime,
      stalenessThresholdSeconds: 900,
      isStale: false,
      missingFields: [
        'ValidatorManager EVM RPC endpoint (eth_call getChurnTracker unavailable)',
        'Active churnPeriodSeconds & maximumChurnPercentage',
        'Current window churnAmount & startTime',
      ],
      warnings: [
        'P-Chain validator set is readable (5 × 100 = 500), but L1 EVM RPC is not reachable; simulator refuses to guess PASS.',
      ],
      indeterminateReasons: [
        'ValidatorManager EVM RPC endpoint is missing; getChurnTracker() could not be verified via eth_call.',
      ],
    },
    validators: [1, 2, 3, 4, 5].map((n, i) => ({
      validationId: `0x0${n}`,
      nodeId: SAMPLE_NODE_HEX[i],
      nodeIdHex: SAMPLE_NODE_HEX[i],
      weight: '100',
      status: 'Active',
      onPChain: true,
      label: `P-Chain Validator #${n}`,
    })),
    churn: null,
  };

  return {
    id: 'sample-missing-rpc-indeterminate',
    badge: 'SAMPLE / FIXTURE',
    title: 'Partial Data / Missing Manager RPC (Honest UNKNOWN)',
    subtitle: 'P-Chain shows 5 × 100 validators, but ValidatorManager eth_call is unavailable. Demonstrates zero-guesswork UNKNOWN handling.',
    snapshot,
    defaultRemoveNodeId: SAMPLE_NODE_HEX[0],
    defaultAddNodeId: SAMPLE_NODE_HEX[5],
    defaultAddWeight: '100',
    plans: buildStandardReplacementPlans({
      removeNodeId: SAMPLE_NODE_HEX[0],
      addNodeId: SAMPLE_NODE_HEX[5],
      addWeight: '100',
      addLabel: 'Candidate Validator #6',
      churnPeriodSeconds: 3600,
    }),
  };
})();

export const SAMPLE_PRESETS: SampleScenarioPreset[] = [
  CANONICAL_5X100_SAMPLE,
  FLOOR_ROUNDING_EDGE_SAMPLE,
  PARTIAL_MISSING_RPC_SAMPLE,
];
