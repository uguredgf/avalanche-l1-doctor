import { buildStandardReplacementPlans, comparePlans } from '../src/core/simulator';
import { LIVE_FUJI_CATALOG } from '../src/live/catalog';
import { loadLiveL1Snapshot } from '../src/live/avalancheReadOnly';

const CANDIDATE_NEW_NODE = '0x2222222222222222222222222222222222222299';

async function main() {
  console.log('=== Avalanche L1 Doctor — Live Read-Only Fuji Probe ===\n');

  for (const entry of LIVE_FUJI_CATALOG) {
    console.log(`--- ${entry.name} ---`);
    console.log(`Subnet ID: ${entry.subnetId}`);
    try {
      const snapshot = await loadLiveL1Snapshot({
        network: entry.network,
        subnetId: entry.subnetId,
        managerRpcUrl: entry.defaultManagerRpcUrl,
        verifyAllValidatorsAt: true,
      });

      console.log('Mode:', snapshot.provenance.mode);
      console.log('P-Chain Height:', snapshot.provenance.pChainHeight);
      console.log('EVM Block:', snapshot.provenance.evmBlockNumber, 'Timestamp:', snapshot.provenance.evmBlockTimestamp);
      console.log('Contract Support:', snapshot.provenance.contractSupport, 'Address:', snapshot.provenance.validatorManagerAddress);
      console.log('Validators Count:', snapshot.validators.length);
      for (const v of snapshot.validators) {
        console.log(`  - ${v.nodeId} | weight=${v.weight} | status=${v.status} | valId=${v.validationId}`);
      }
      console.log('Churn State:', snapshot.churn);
      console.log('Missing Fields:', snapshot.provenance.missingFields);
      console.log('Indeterminate Reasons:', snapshot.provenance.indeterminateReasons);

      if (snapshot.validators.length > 0) {
        const targetToRemove = snapshot.validators[0];
        const periodNum = Number(snapshot.churn?.churnPeriodSeconds ?? '3600');
        const plans = buildStandardReplacementPlans({
          removeNodeId: targetToRemove.nodeId,
          addNodeId: CANDIDATE_NEW_NODE,
          addWeight: targetToRemove.weight,
          churnPeriodSeconds: periodNum > 0 ? periodNum : 1,
        });
        const comparison = comparePlans(snapshot, plans);
        console.log('Plan Verdicts:');
        for (const ev of comparison.evaluations) {
          console.log(`  * ${ev.plan.name}: contract=${ev.overallVerdict} | model-only=${ev.conditionalModelVerdict ?? 'not available'} | operational=${ev.operationalStatus}`);
        }
      }
    } catch (err) {
      console.error('Probe Error:', err);
    }
    console.log('');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
