import { useState } from 'react';
import type { L1Snapshot } from '../core/types';
import { applyManualSettings } from '../core/manualSettings';

type Props = { snapshot:L1Snapshot; onApply:(snapshot:L1Snapshot)=>void; onDraftChange:(pending:boolean)=>void };

export function GuidedCustomSettings({snapshot,onApply,onDraftChange}:Props) {
  const [percentage,setPercentage]=useState(String(snapshot.churn?.maximumChurnPercentage??20));
  const [period,setPeriod]=useState(snapshot.churn?.churnPeriodSeconds??'3600');
  const [weights,setWeights]=useState(()=>Object.fromEntries(snapshot.validators.filter(v=>v.status==='Active').map(v=>[v.nodeId,v.weight])));
  const [error,setError]=useState<string|null>(null);
  const validators=snapshot.validators.filter(v=>v.status==='Active');
  const hasChanges=(nextPercentage:string,nextPeriod:string,nextWeights:Record<string,string>)=>
    nextPercentage!==String(snapshot.churn?.maximumChurnPercentage??20)||nextPeriod!==(snapshot.churn?.churnPeriodSeconds??'3600')||
    validators.some(v=>nextWeights[v.nodeId]!==v.weight);
  const pending=hasChanges(percentage,period,weights);
  const changed=(pct:string,seconds:string,nextWeights:Record<string,string>)=>{
    setError(null);onDraftChange(hasChanges(pct,seconds,nextWeights));
  };
  function apply(e:React.FormEvent) {
    e.preventDefault();
    const result=applyManualSettings(snapshot,{percentage,periodSeconds:period,weights});
    if(!result.ok){setError(result.message);return;}
    setPercentage(String(result.snapshot.churn!.maximumChurnPercentage));
    setPeriod(result.snapshot.churn!.churnPeriodSeconds);
    setWeights(Object.fromEntries(result.snapshot.validators.filter(v=>v.status==='Active').map(v=>[v.nodeId,v.weight])));
    setError(null);onApply(result.snapshot);onDraftChange(false);
  }
  return <form className="guided-custom-editor" aria-label="Custom network settings" onSubmit={apply}>
    <p className="guided-custom-help">Configure a hypothetical network here. No real validator is changed.</p>
    <div className="guided-custom-grid">
      <label className="guided-field"><span>Change limit (%)</span><input inputMode="numeric" value={percentage} onChange={e=>{setPercentage(e.target.value);changed(e.target.value,period,weights)}}/><small>1–20%</small></label>
      <label className="guided-field"><span>Window duration (seconds)</span><input inputMode="numeric" value={period} onChange={e=>{setPeriod(e.target.value);changed(percentage,e.target.value,weights)}}/><small>0–86,400 seconds</small></label>
    </div>
    <fieldset className="guided-custom-weights">
      <legend>Validator weights</legend>
      <div className="guided-custom-list">
        {validators.map((v,i)=><label className="guided-field guided-custom-weight" key={v.nodeId}><span title={v.nodeId}>{v.label??'Validator '+(i+1)}</span><input aria-label={'Weight for '+(v.label??'Validator '+(i+1))} inputMode="numeric" value={weights[v.nodeId]??v.weight} onChange={e=>{const next={...weights,[v.nodeId]:e.target.value};setWeights(next);changed(percentage,period,next)}}/></label>)}
      </div>
    </fieldset>
    <p className="guided-custom-help">Changing a weight starts a fresh modeled window. Use Advanced workspace to edit validator IDs, add or remove validators, or configure pending operations.</p>
    {error&&<p role="alert" className="guided-error">{error}</p>}
    <button className="guided-secondary guided-apply-settings" type="submit" disabled={!pending}>Apply settings</button>
    {pending&&<span className="guided-pending-note" role="status">Unapplied changes</span>}
  </form>;
}