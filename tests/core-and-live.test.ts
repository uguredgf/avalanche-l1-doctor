import { describe, expect, it } from 'vitest';
import { encodeFunctionData, encodeFunctionResult } from 'viem';
import { CANONICAL_5X100_SAMPLE, PARTIAL_MISSING_RPC_SAMPLE } from '../src/core/fixtures';
import { exportComparisonToJson, exportComparisonToMarkdown } from '../src/core/report';
import { comparePlans, simulatePlan } from '../src/core/simulator';
import { L1Snapshot } from '../src/core/types';
import {
  UINT64_MAX,
  normalizeId32ToHex,
  normalizeNodeIdToHex,
  parseUint64Decimal,
} from '../src/core/weights';
import { VALIDATOR_MANAGER_READ_ABI } from '../src/live/abi';
import { loadLiveL1Snapshot } from '../src/live/avalancheReadOnly';
import { FUJI_C_CHAIN_BLOCKCHAIN_ID } from '../src/live/catalog';

describe('Pure Core Edge Cases, Honesty Gates & Report Exporters', () => {
  it('validates bigint / decimal string weights strictly without float coercion', () => {
    expect(parseUint64Decimal('100')).toEqual({ ok: true, value: 100n, canonical: '100' });
    expect(parseUint64Decimal(UINT64_MAX.toString(10))).toEqual({
      ok: true,
      value: UINT64_MAX,
      canonical: '18446744073709551615',
    });
    expect(parseUint64Decimal('0').ok).toBe(false);
    expect(parseUint64Decimal('0', { allowZero: true }).ok).toBe(true);
    expect(parseUint64Decimal('-50').ok).toBe(false);
    expect(parseUint64Decimal('100.5').ok).toBe(false);
    expect(parseUint64Decimal('').ok).toBe(false);
    expect(parseUint64Decimal((UINT64_MAX + 1n).toString(10))).toMatchObject({
      ok: false,
      code: 'UINT64_OVERFLOW',
    });
  });

  it('decodes real Avalanche CB58 SubnetIDs and NodeIDs with SHA-256 checksum verification', () => {
    // Real Fuji zChain SubnetID -> verified on-chain ValidatorManager.subnetID() bytes32
    const zChainHex = normalizeId32ToHex('ZgGUEzEFrLSvUuMa4nXUz1qxtxzdsNp6BMaPqyhZYcuCeAS8g');
    expect(zChainHex).toBe('0x4a3278b10732a05c3aef1da940ee9a51db3f4f1637ab472a58bc0e9275b7f323');

    // Real Fuji NodeID
    const nodeNorm = normalizeNodeIdToHex('NodeID-JYZqTagSWa5NgQ28HcBULAEEdMWMJEj19');
    expect(nodeNorm.ok).toBe(true);
    if (nodeNorm.ok) {
      expect(nodeNorm.hex).toMatch(/^0x[0-9a-f]{40}$/);
    }

    // Corrupted checksum must be rejected
    const badChecksum = normalizeNodeIdToHex('NodeID-JYZqTagSWa5NgQ28HcBULAEEdMWMJEj18');
    expect(badChecksum.ok).toBe(false);
  });

  it('rejects duplicate NodeID while PendingRemoved until completeValidatorRemoval runs', () => {
    const base = CANONICAL_5X100_SAMPLE.snapshot;
    const node0 = base.validators[0].nodeId;

    const failReAddWhilePendingRemoved = simulatePlan(base, {
      id: 'readd-pending-removed',
      name: 'Re-add same NodeID before completeValidatorRemoval',
      steps: [
        { id: '1', kind: 'INITIATE_REMOVE', targetNodeId: node0 },
        { id: '2', kind: 'WAIT', durationSeconds: 3600 },
        { id: '3', kind: 'INITIATE_ADD', nodeId: node0, weight: '80' },
      ],
    });
    expect(failReAddWhilePendingRemoved.overallVerdict).toBe('FAIL');
    expect(failReAddWhilePendingRemoved.steps[2].code).toBe('NodeAlreadyRegistered');

    const passReAddAfterCompleteRemove = simulatePlan(base, {
      id: 'readd-after-complete-remove',
      name: 'Re-add same NodeID after completeValidatorRemoval',
      steps: [
        { id: '1', kind: 'INITIATE_REMOVE', targetNodeId: node0 },
        { id: '2', kind: 'COMPLETE_REMOVE', targetNodeId: node0 },
        { id: '3', kind: 'WAIT', durationSeconds: 3600 },
        { id: '4', kind: 'INITIATE_ADD', nodeId: node0, weight: '80' },
      ],
    });
    expect(passReAddAfterCompleteRemove.overallVerdict).toBe('PASS');
  });

  it('distinguishes 24h P-Chain expiry from EVM completion', () => {
    const base = CANONICAL_5X100_SAMPLE.snapshot;
    const expiredEval = simulatePlan(base, {
      id: 'expired-add',
      name: 'Wait >24h before completing P-Chain registration',
      steps: [
        {
          id: '1',
          kind: 'INITIATE_ADD',
          nodeId: '0x9999999999999999999999999999999999999999',
          weight: '100',
        },
        { id: '2', kind: 'WAIT', durationSeconds: 86_401 },
        {
          id: '3',
          kind: 'COMPLETE_ADD',
          targetNodeId: '0x9999999999999999999999999999999999999999',
        },
      ],
    });
    expect(expiredEval.overallVerdict).toBe('UNKNOWN');
    expect(expiredEval.indeterminateAtStepIndex).toBe(2);
    expect(expiredEval.steps[2].code).toBe('REGISTRATION_ACCEPTANCE_UNVERIFIED');
    const accepted = simulatePlan(base, { ...expiredEval.plan, steps: expiredEval.plan.steps.map(s => s.kind === 'COMPLETE_ADD' ? { ...s, pChainAcceptedBeforeExpiry: true } : s) });
    expect(accepted.overallVerdict).toBe('PASS');
  });

  it('never produces PASS on missing RPC, stale snapshots, unsupported manager, or partial data (always UNKNOWN unless deterministically invalid)', () => {
    // 1. Missing RPC preset
    const missingRpcReport = comparePlans(
      PARTIAL_MISSING_RPC_SAMPLE.snapshot,
      PARTIAL_MISSING_RPC_SAMPLE.plans
    );
    for (const ev of missingRpcReport.evaluations) {
      expect(ev.overallVerdict).toBe('UNKNOWN');
    }
    expect(missingRpcReport.recommendedPlanId).toBeNull();

    // 2. Stale snapshot (even when churn numbers would otherwise allow Order C!)
    const staleSnapshot: L1Snapshot = {
      ...CANONICAL_5X100_SAMPLE.snapshot,
      provenance: {
        ...CANONICAL_5X100_SAMPLE.snapshot.provenance,
        isStale: true,
        indeterminateReasons: ['EVM block timestamp is stale by 3600s.'],
      },
    };
    const [, , orderC] = CANONICAL_5X100_SAMPLE.plans;
    const staleEval = simulatePlan(staleSnapshot, orderC);
    expect(staleEval.overallVerdict).toBe('UNKNOWN');

    // 3. Unsupported manager contract
    const unsupportedSnapshot: L1Snapshot = {
      ...CANONICAL_5X100_SAMPLE.snapshot,
      provenance: {
        ...CANONICAL_5X100_SAMPLE.snapshot.provenance,
        contractSupport: 'unsupported',
        indeterminateReasons: [],
      },
    };
    expect(simulatePlan(unsupportedSnapshot, orderC).overallVerdict).toBe('UNKNOWN');
  });

  it('flags maintenance node shutdown below 80% operational guideline and exports clean JSON & Markdown reports', () => {
    const report = comparePlans(CANONICAL_5X100_SAMPLE.snapshot, CANONICAL_5X100_SAMPLE.plans);
    expect(report.evaluations[0].overallVerdict).toBe('FAIL'); // Order A
    expect(report.evaluations[1].overallVerdict).toBe('FAIL'); // Order B
    expect(report.evaluations[2].overallVerdict).toBe('PASS'); // Order C
    // Notice Order C operationalStatus is UNKNOWN_TELEMETRY because Validator #5 & Replacement #6 lack verified peer connectivity!
    expect(report.evaluations[2].operationalStatus).toBe('UNKNOWN_TELEMETRY');

    const md = exportComparisonToMarkdown(report);
    expect(md).toContain('# Avalanche L1 Doctor — Preflight Simulation Report');
    expect(md).toContain('SAMPLE_FIXTURE');
    expect(md).toContain('80% connected active validator weight');
    expect(md).toContain('AvalancheGo issue #2846');

    const json = JSON.parse(exportComparisonToJson(report));
    expect(json.recommendedPlanId).toBe('plan-add-wait-remove');
  });
});

describe('Additional conservative contract state gates', () => {
  const base = CANONICAL_5X100_SAMPLE.snapshot;
  const plan = CANONICAL_5X100_SAMPLE.plans[2];
  it('rejects uninitialized, impossible churn settings, duplicate nodes and mismatched totals', () => {
    const variants: L1Snapshot[] = [
      {...base, provenance:{...base.provenance,isValidatorSetInitialized:false,contractSupport:'uninitialized'}},
      {...base, churn:{...base.churn!,maximumChurnPercentage:21}},
      {...base, churn:{...base.churn!,churnPeriodSeconds:'86401'}},
      {...base, validators:[...base.validators,base.validators[0]]},
      {...base, churn:{...base.churn!,totalWeight:'600'}},
    ];
    for(const snapshot of variants) expect(simulatePlan(snapshot,plan).overallVerdict).toBe('UNKNOWN');
  });
  it('keeps a fresh live ABI-compatible model conditional without recommending an action', () => {
    const now=Math.floor(Date.now()/1000);
    const snapshot:L1Snapshot={...base, provenance:{...base.provenance,mode:'LIVE',contractSupport:'abi-compatible-unverified',evmBlockTimestamp:now,indeterminateReasons:['Live manager read ABI is compatible with ACP-99 v2, but exact deployed implementation bytecode/proxy version has not been attested. Simulation is conditional, not an execution authorization.']}};
    const report=comparePlans(snapshot,CANONICAL_5X100_SAMPLE.plans);
    expect(report.evaluations.map(e=>e.overallVerdict)).toEqual(['UNKNOWN','UNKNOWN','UNKNOWN']);
    expect(report.evaluations.map(e=>e.conditionalModelVerdict)).toEqual(['FAIL','FAIL','PASS']);
    expect(report.recommendedPlanId).toBeNull();
    const expired=comparePlans({...snapshot,provenance:{...snapshot.provenance,evmBlockTimestamp:now-901}},CANONICAL_5X100_SAMPLE.plans);
    expect(expired.evaluations.every(e=>e.overallVerdict==='UNKNOWN' && !e.conditionalModelVerdict)).toBe(true);
  });
  it('keeps consensus weight until removal acknowledgement and stops on a failed required step', () => {
    const target=base.validators[0].nodeId;
    const result = simulatePlan(base,{id:'remove',name:'Remove',steps:[{id:'1',kind:'INITIATE_REMOVE',targetNodeId:target},{id:'2',kind:'COMPLETE_REMOVE',targetNodeId:target}]});
    expect(result.steps[0].metrics?.pChainActiveWeightAfter).toBe('500');
    expect(result.steps[1].metrics?.pChainActiveWeightAfter).toBe('400');
    const failed=simulatePlan(base,{...CANONICAL_5X100_SAMPLE.plans[0],steps:[...CANONICAL_5X100_SAMPLE.plans[0].steps,{id:'extra',kind:'WAIT',durationSeconds:300}]});
    expect(failed.steps.length).toBe(3);
    expect(failed.finalMetrics.totalElapsedSeconds).toBe(0);
  });
  it('does not present a pending weight change as a finalized P-Chain update', () => {
    const result=simulatePlan(base,{id:'weight-update',name:'Pending weight change',steps:[{id:'1',kind:'UPDATE_WEIGHT',targetNodeId:base.validators[0].nodeId,newWeight:'110'}]});
    expect(result.overallVerdict).toBe('UNKNOWN');
    expect(result.steps[0].operational.status).toBe('UNKNOWN_TELEMETRY');
    expect(result.steps[0].metrics?.pChainActiveWeightAfter).toBe('500');
    expect(result.finalMetrics.pChainActiveWeight).toBe('500');
  });
});

describe('Live Read-Only Avalanche Adapter Honesty & Cross-Source Verification (Mocked Transport)', () => {
  const SUBNET_ID = 'ZgGUEzEFrLSvUuMa4nXUz1qxtxzdsNp6BMaPqyhZYcuCeAS8g';
  const SUBNET_HEX = '0x4a3278b10732a05c3aef1da940ee9a51db3f4f1637ab472a58bc0e9275b7f323';
  const NODE_ID = 'NodeID-JYZqTagSWa5NgQ28HcBULAEEdMWMJEj19';
  const MANAGER_ADDR = '0x2bec67eead9cb9f7e048d411644e727e6db082be';
  const NOW = 1_798_223_300;

  it('parses verified P-Chain + Data API + eth_call responses and detects stale or diverging weights', async () => {
    const VAL_ID = ('0x' + '12'.repeat(32)) as `0x${string}`;
    const NODE_HEX = normalizeNodeIdToHex(NODE_ID);
    if (!NODE_HEX.ok) throw new Error('Invalid test fixture');
    const createMockFetch = (opts: { blockTimestamp: number; contractWeight: bigint; validatorWeight?: bigint; failValidator?: boolean; zeroId?: boolean; wrongSubnet?: boolean; uninitialized?: boolean; wrongChain?: boolean }): typeof fetch => {
      return (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/subnets/')) {
          return new Response(
            JSON.stringify({
              subnetId: SUBNET_ID,
              isL1: true,
              l1ValidatorManagerDetails: {
                blockchainId: FUJI_C_CHAIN_BLOCKCHAIN_ID,
                contractAddress: MANAGER_ADDR,
              },
              blockchains: [{ blockchainName: 'zChain', evmChainId: 878317 }],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/l1Validators')) {
          return new Response(
            JSON.stringify({
              validators: [{ nodeId: NODE_ID, subnetId: SUBNET_ID, weight: 404 }],
            }),
            { status: 200 }
          );
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.method === 'platform.getHeight') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { height: '312355' } }));
        }
        if (body.method === 'platform.getCurrentValidators') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                validators: [{ nodeID: NODE_ID, weight: '404', startTime: '1798000000', validationID: VAL_ID }],
              },
            })
          );
        }
        if (body.method === 'platform.getAllValidatorsAt') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { validatorSets: { [SUBNET_ID]: { totalWeight: '404', validators: [{ weight: '404', nodeIDs: [NODE_ID] }] } } } }));
        if (body.method === 'eth_chainId') return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: opts.wrongChain ? '0xa86a' : '0xa869' }));
        if (body.method === 'eth_getBlockByNumber') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                number: '0x3c56366',
                timestamp: `0x${opts.blockTimestamp.toString(16)}`,
                hash: '0x' + '11'.repeat(32),
                parentHash: '0x' + '00'.repeat(32),
                nonce: '0x0000000000000000',
                sha3Uncles: '0x' + '00'.repeat(32),
                logsBloom: '0x' + '00'.repeat(256),
                transactionsRoot: '0x' + '00'.repeat(32),
                stateRoot: '0x' + '00'.repeat(32),
                receiptsRoot: '0x' + '00'.repeat(32),
                miner: '0x0000000000000000000000000000000000000000',
                difficulty: '0x0',
                totalDifficulty: '0x0',
                extraData: '0x',
                size: '0x100',
                gasLimit: '0x1000000',
                gasUsed: '0x0',
                transactions: [],
                uncles: [],
              },
            })
          );
        }
        if (body.method === 'eth_getCode') {
          expect(body.params[1]).toBe('0x3c56366');
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x6080604052' }));
        }
        if (body.method === 'eth_call') {
          expect(body.params[1]).toBe('0x3c56366');
          const data: string = (body.params?.[0]?.data ?? '').toLowerCase();
          const selInit = encodeFunctionData({
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'isValidatorSetInitialized',
          }).toLowerCase();
          const selSubnet = encodeFunctionData({
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'subnetID',
          }).toLowerCase();
          const selWeight = encodeFunctionData({
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'l1TotalWeight',
          }).toLowerCase();
          const selChurn = encodeFunctionData({
            abi: VALIDATOR_MANAGER_READ_ABI,
            functionName: 'getChurnTracker',
          }).toLowerCase();

          let encodedResult = '0x';
          if (data.startsWith(selInit)) {
            encodedResult = encodeFunctionResult({
              abi: VALIDATOR_MANAGER_READ_ABI,
              functionName: 'isValidatorSetInitialized',
              result: !opts.uninitialized,
            });
          } else if (data.startsWith(selSubnet)) {
            encodedResult = encodeFunctionResult({
              abi: VALIDATOR_MANAGER_READ_ABI,
              functionName: 'subnetID',
              result: opts.wrongSubnet ? ('0x' + '00'.repeat(32)) as `0x${string}` : SUBNET_HEX,
            });
          } else if (data.startsWith(selWeight)) {
            encodedResult = encodeFunctionResult({
              abi: VALIDATOR_MANAGER_READ_ABI,
              functionName: 'l1TotalWeight',
              result: opts.contractWeight,
            });
          } else if (data.startsWith(selChurn)) {
            encodedResult = encodeFunctionResult({
              abi: VALIDATOR_MANAGER_READ_ABI,
              functionName: 'getChurnTracker',
              result: [
                3600n,
                20,
                {
                  startTime: BigInt(NOW - 300),
                  initialWeight: 414n,
                  totalWeight: opts.contractWeight,
                  churnAmount: 10n,
                },
              ],
            });
          } else if (data.startsWith(encodeFunctionData({abi: VALIDATOR_MANAGER_READ_ABI, functionName:'getValidator', args:[VAL_ID]}).slice(0,10).toLowerCase())) {
            if (opts.failValidator) return new Response(JSON.stringify({ jsonrpc:'2.0', id:1, error:{code:-32000,message:'validator unavailable'} }));
            encodedResult = encodeFunctionResult({abi: VALIDATOR_MANAGER_READ_ABI, functionName:'getValidator', result:{status:2, nodeID:NODE_HEX.hex as `0x${string}`,startingWeight:404n,sentNonce:0n,receivedNonce:0n,weight:opts.validatorWeight ?? opts.contractWeight,startTime:0n,endTime:0n}});
          } else {
            encodedResult = encodeFunctionResult({
              abi: VALIDATOR_MANAGER_READ_ABI,
              functionName: 'getNodeValidationID',
              result: opts.zeroId ? ('0x'+'00'.repeat(32)) as `0x${string}` : VAL_ID,
            });
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: encodedResult }));
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch;
    };

    // Fresh + matching weight -> clean verified snapshot
    const cleanSnap = await loadLiveL1Snapshot({
      network: 'fuji',
      subnetId: SUBNET_ID,
      nowUnixSeconds: NOW,
      fetchImpl: createMockFetch({ blockTimestamp: NOW - 5, contractWeight: 404n }),
    });
    expect(cleanSnap.provenance.contractSupport).toBe('abi-compatible-unverified');
    expect(cleanSnap.provenance.isStale).toBe(false);
    expect(cleanSnap.provenance.indeterminateReasons).toHaveLength(1);
    expect(cleanSnap.provenance.indeterminateReasons[0]).toContain('not been attested');
    expect(cleanSnap.churn?.totalWeight).toBe('404');

    // Stale block -> marks isStale=true and indeterminateReasons non-empty
    const staleSnap = await loadLiveL1Snapshot({
      network: 'fuji',
      subnetId: SUBNET_ID,
      nowUnixSeconds: NOW,
      stalenessThresholdSeconds: 600,
      fetchImpl: createMockFetch({ blockTimestamp: NOW - 1200, contractWeight: 404n }),
    });
    expect(staleSnap.provenance.isStale).toBe(true);
    expect(staleSnap.provenance.indeterminateReasons.length).toBeGreaterThan(0);

    // Diverging contract vs P-Chain weight -> marks indeterminateReasons non-empty
    const divergedSnap = await loadLiveL1Snapshot({
      network: 'fuji',
      subnetId: SUBNET_ID,
      nowUnixSeconds: NOW,
      fetchImpl: createMockFetch({ blockTimestamp: NOW - 5, contractWeight: 504n }),
    });
    expect(divergedSnap.provenance.indeterminateReasons.some((r) => r.includes('Unreconciled weight difference'))).toBe(true);
    // Same reported total, but per-validator EVM weight differs. Never overwrite P-Chain evidence.
    for (const [extra, reason] of [
      [{validatorWeight:405n}, 'per-validator weight mismatch'],
      [{failValidator:true}, 'Unverified manager validator'],
      [{zeroId:true}, 'Missing manager validation ID'],
      [{wrongSubnet:true}, 'does not match'],
      [{wrongChain:true}, 'chain identity not verified'],
    ] as const) {
      const snap=await loadLiveL1Snapshot({network:'fuji',subnetId:SUBNET_ID,nowUnixSeconds:NOW,fetchImpl:createMockFetch({blockTimestamp:NOW-5,contractWeight:404n,...extra})});
      expect(snap.validators[0].weight).toBe('404');
      expect(snap.provenance.indeterminateReasons.some(r=>r.includes(reason))).toBe(true);
    }
    const notInitialized = await loadLiveL1Snapshot({network:'fuji',subnetId:SUBNET_ID,nowUnixSeconds:NOW,fetchImpl:createMockFetch({blockTimestamp:NOW-5,contractWeight:404n,uninitialized:true})});
    expect(notInitialized.provenance.isValidatorSetInitialized).toBe(false);
  });
});
