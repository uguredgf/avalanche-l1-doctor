import type { L1Snapshot } from './types';
import { MAXIMUM_CHURN_PERIOD_SECONDS, MAXIMUM_CHURN_PERCENTAGE_LIMIT, parseUint64Decimal, UINT64_MAX } from './weights';

export type ManualSettingsInput = { percentage: string; periodSeconds: string; weights: Record<string,string> };
export type ManualSettingsResult = { ok:true; snapshot:L1Snapshot } | { ok:false; message:string };

export function applyManualSettings(snapshot:L1Snapshot,input:ManualSettingsInput):ManualSettingsResult {
  if(snapshot.provenance.mode!=='MANUAL'||!snapshot.churn) return {ok:false,message:'Use a custom scenario with change-window settings.'};
  const percentage=parseUint64Decimal(input.percentage);
  if(!percentage.ok||percentage.value>BigInt(MAXIMUM_CHURN_PERCENTAGE_LIMIT)) return {ok:false,message:'Change limit must be a whole number from 1 to 20%.'};
  const period=parseUint64Decimal(input.periodSeconds,{allowZero:true});
  if(!period.ok||period.value>MAXIMUM_CHURN_PERIOD_SECONDS) return {ok:false,message:'Window duration must be a whole number from 0 to 86400 seconds.'};
  const active=snapshot.validators.filter(v=>v.status==='Active');
  if(!active.length) return {ok:false,message:'At least one active validator is required.'};
  if(Object.keys(input.weights).some(id=>!active.some(v=>v.nodeId===id))) return {ok:false,message:'Only active validator weights can be edited here.'};
  let changed=false;
  let total=0n;
  const validators=[];
  for(const validator of snapshot.validators){
    if(validator.status!=='Active'&&validator.status!=='PendingAdded'){validators.push(validator);continue;}
    const raw=validator.status==='Active'&&Object.hasOwn(input.weights,validator.nodeId)?input.weights[validator.nodeId]:validator.weight;
    const parsed=parseUint64Decimal(raw);
    if(!parsed.ok) return {ok:false,message:'Every active validator weight must be a positive whole number within the supported range.'};
    if(parsed.canonical!==validator.weight){
      if(validator.pendingPChainWeight!==undefined) return {ok:false,message:'This validator has an in-flight weight change. Use the advanced workspace for that scenario.'};
      changed=true;
    }
    total+=parsed.value;
    if(total>UINT64_MAX) return {ok:false,message:'Combined validator weight exceeds the supported maximum.'};
    validators.push({...validator,weight:parsed.canonical});
  }
  return {ok:true,snapshot:{...snapshot,validators,
    churn:{...snapshot.churn,maximumChurnPercentage:Number(percentage.value),churnPeriodSeconds:period.canonical,
      ...(changed?{totalWeight:total.toString(),startTime:'0',initialWeight:'0',churnAmount:'0'}:{})}
  }};
}