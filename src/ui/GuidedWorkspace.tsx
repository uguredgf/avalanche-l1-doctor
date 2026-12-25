import { useEffect, useRef, useState } from 'react';
import type { L1Snapshot, PlanComparisonReport, PlanEvaluation, SnapshotMode, Verdict } from '../core/types';
import { SAMPLE_PRESETS } from '../core/fixtures';
import { LIVE_FUJI_CATALOG } from '../live/catalog';
import { normalizeNodeIdToHex, parseUint64Decimal } from '../core/weights';
import './guided.css';
import { GuidedCustomSettings } from './GuidedCustomSettings';

type Props = {
  mode: SnapshotMode; snapshot: L1Snapshot | null; report: PlanComparisonReport | null;
  sampleId: string; onSample: (id: string) => void; onMode: (mode: SnapshotMode) => void;
  liveId: string; onLive: (id: string) => void; liveLoading: boolean; liveError: string | null; onFetch: () => void;
  target: string; onTarget: (id:string) => void; candidate: string; onCandidate: (id:string)=>void;
  weight: string; onWeight: (weight:string)=>void; onRun: ()=>void;
  onAdvanced: ()=>void; onManual:()=>void; onCustomApply:(snapshot:L1Snapshot)=>void; onDownload:()=>void; onCopy:()=>void; copyFeedback:string|null;
};

const demoNames = ['Standard replacement · 5 validators', 'Tight change limit · rounding', 'Missing network data'];
const names: Record<string,string> = {
  'plan-same-window':'Add and remove together',
  'plan-remove-first':'Remove first, then add',
  'plan-add-wait-remove':'Add first, wait, then remove',
  'plan-maintenance-drop-below-80':'Pause a validator for maintenance'
};
const planName = (e:PlanEvaluation) => names[e.plan.id] ?? e.plan.name;
function StatusIcon({verdict}:{verdict:Verdict}) {
  return <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{verdict==='PASS'?<path d="m5 12 4 4 10-10"/>:verdict==='FAIL'?<><path d="M12 7v6"/><path d="M12 17h.01"/></>:<><path d="M9 8a3 3 0 1 1 5 2.25c-1.5 1-2 2-2 3.25"/><path d="M12 17h.01"/></>}</svg>;
}
function Badge({verdict, model=false}:{verdict:Verdict; model?:boolean}) {
  const label=verdict==='PASS'?'Fits rules':verdict==='FAIL'?'Blocked':'Unconfirmed';
  return <span className={'guided-verdict guided-'+verdict.toLowerCase()}><StatusIcon verdict={verdict}/>{model?'Model: ':''}{label}</span>;
}
function duration(seconds:number) { if(!seconds)return 'No wait'; if(seconds%3600===0)return (seconds/3600)+' hr';if(seconds%60===0)return(seconds/60)+' min';return seconds+' sec';}
function explain(e:PlanEvaluation):string {
  const failure=e.steps.find(s=>s.verdict==='FAIL');
  if(failure?.code==='MaxChurnRateExceeded' && failure.metrics) return 'Needs '+failure.metrics.churnUsedAfter+' change weight, but only '+failure.metrics.maxAllowedChurn+' is allowed in that window.';
  if(failure?.code==='NodeAlreadyRegistered') return 'The replacement ID is already registered. Choose a different validator.';
  if(e.overallVerdict==='PASS') return 'The order fits the modeled contract rules. Verify actual node connectivity before making changes.';
  if(e.overallVerdict==='UNKNOWN' && e.conditionalModelVerdict==='PASS') return 'The reference model permits this order, but the live deployment is not fully verified.';
  if(e.overallVerdict==='UNKNOWN' && e.conditionalModelVerdict==='FAIL') return 'The reference model blocks this order. The exact live contract version is not verified.';
  if(e.overallVerdict==='UNKNOWN') return 'There is not enough verified information to determine the result.';
  return failure?.explanation ?? 'This order does not satisfy the modeled rules.';
}
function readableStep(kind:string) {
  const labels:Record<string,string>={INITIATE_ADD:'Request new validator',COMPLETE_ADD:'Confirm new validator',WAIT:'Wait for the next change window',INITIATE_REMOVE:'Request removal of old validator',COMPLETE_REMOVE:'Confirm removal',FAIL_ADD:'Cancel unsuccessful registration',UPDATE_WEIGHT:'Request weight change',STOP_NODE:'Check taking validator offline'};
  return labels[kind]??kind;
}

export function GuidedWorkspace(p:Props) {
  const {snapshot,report,mode}=p;
  const [dirty,setDirty]=useState(false);
  const [selected,setSelected]=useState<string|null>(null);
  const [error,setError]=useState<string|null>(null);
  const [ran,setRan]=useState(false);
  const [customPending,setCustomPending]=useState(false);
  const resultRef=useRef<HTMLElement>(null);

  useEffect(()=>{setDirty(false);setSelected(null);setError(null);setRan(false);setCustomPending(false);},[mode,p.sampleId,p.liveId,snapshot?.provenance.fetchedAtIso]);
  const validators=snapshot?.validators.filter(v=>v.status==='Active')??[];
  const firstPlan=report?.evaluations.find(e=>e.plan.id==='plan-same-window')?.plan;
  const plannedAdd=firstPlan?.steps.find(s=>s.kind==='INITIATE_ADD');
  const plannedRemove=firstPlan?.steps.find(s=>s.kind==='INITIATE_REMOVE');
  const matches=!!plannedAdd && !!plannedRemove && plannedAdd.kind==='INITIATE_ADD' && plannedRemove.kind==='INITIATE_REMOVE' && plannedAdd.nodeId.trim()===p.candidate.trim() && plannedAdd.weight===p.weight.trim() && plannedRemove.targetNodeId===p.target;
  const periodMatches=firstPlan && report?.evaluations.filter(e=>e.plan.id==='plan-remove-first'||e.plan.id==='plan-add-wait-remove').every(e=>e.plan.steps.every(s=>s.kind!=='WAIT'||s.durationSeconds===Math.max(Number(snapshot?.churn?.churnPeriodSeconds??'3600'),1)));
  const ready=Boolean(snapshot && report && !dirty && !customPending && matches && periodMatches && validators.some(v=>v.nodeId===p.target));
  const evaluations=ready?report!.evaluations:[];
  const best=evaluations.find(e=>e.plan.id===report?.recommendedPlanId);
  const chosen=evaluations.find(e=>e.plan.id===selected);
  const allBlocked=evaluations.length>0&&evaluations.every(e=>e.overallVerdict==='FAIL'||e.conditionalModelVerdict==='FAIL');
  const unknown=evaluations.some(e=>e.overallVerdict==='UNKNOWN');
  const metrics=report?.evaluations[0]?.initialMetrics;
  const stale=snapshot?.provenance.isStale;
  const targetVal=validators.find(v=>v.nodeId===p.target);
  const update=(fn:()=>void)=>{fn();setDirty(true);setSelected(null);setRan(false);setError(null);};
  function run(e:React.FormEvent) {
    e.preventDefault();
    if(!targetVal){setError('Choose a validator to replace.');return;}
    const norm=normalizeNodeIdToHex(p.candidate);
    if(!norm.ok){setError('Enter a valid replacement validator ID.');return;}
    if(!parseUint64Decimal(p.weight,{allowZero:false}).ok){setError('Enter a whole number greater than zero for the replacement weight.');return;}
    const duplicate=validators.some(v=>{const n=normalizeNodeIdToHex(v.nodeId);return n.ok&&n.hex===norm.hex;});
    if(duplicate){setError('Choose a replacement ID that is not already in the validator set.');return;}
    p.onRun();setDirty(false);setSelected(null);setError(null);setRan(true);
    if(window.matchMedia('(max-width: 760px)').matches) window.requestAnimationFrame(()=>resultRef.current?.scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'start'}));
  }
  return <div className="guided-shell">
    <header className="guided-header">
      <div className="guided-brand"><span className="guided-mark" aria-hidden="true"><svg width="23" height="23" viewBox="0 0 24 24" fill="none"><path d="M12 3 3.7 18h6.1l2.2-4 2.2 4h6.1L12 3Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/><path d="M12 8v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg></span><div><strong>L1 Doctor</strong><small>Avalanche validator planning</small></div></div>
      <button type="button" className="guided-quiet" disabled={p.liveLoading} onClick={p.onAdvanced}><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"><path d="M4 6h16M4 12h16M4 18h16"/><path d="M8 3v6m8 0v6m-6 0v6"/></svg> Advanced workspace</button>
    </header>
    <main className="guided-main">
      <div className="guided-intro"><div><h1>Plan a validator replacement.</h1><p>Compare replacement orders before changing the network. See what fits the rules and why.</p></div><span className="guided-readonly"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg> Read-only simulation</span></div>
      <div className="guided-grid">
        <section className="guided-config" aria-label="Configure a replacement">
          <div className="guided-section">
            <h2>1. Choose a network</h2>
            <p className="guided-subtitle">Start with an example or load actual network data.</p>
            <div className="guided-source" role="group" aria-label="Data source">
              <button type="button" aria-pressed={mode==='SAMPLE_FIXTURE'} disabled={p.liveLoading} onClick={()=>p.onMode('SAMPLE_FIXTURE')}>Example</button>
              <button type="button" aria-pressed={mode==='LIVE'} disabled={p.liveLoading} onClick={()=>p.onMode('LIVE')}>Live network</button>
              <button type="button" aria-pressed={mode==='MANUAL'} disabled={p.liveLoading} onClick={p.onManual}>Custom</button>
            </div>
            {mode==='SAMPLE_FIXTURE' && <label className="guided-field"><span>Example scenario</span><select value={p.sampleId} onChange={e=>p.onSample(e.target.value)}>{SAMPLE_PRESETS.map((s,i)=><option key={s.id} value={s.id}>{demoNames[i]??s.title}</option>)}</select></label>}
            {mode==='LIVE' && <><label className="guided-field"><span>Fuji test network</span><select value={p.liveId} disabled={p.liveLoading} onChange={e=>p.onLive(e.target.value)}>{LIVE_FUJI_CATALOG.map(c=><option key={c.id} value={c.id}>{c.name.split(' (')[0]}</option>)}</select></label><button type="button" className="guided-secondary" disabled={p.liveLoading} onClick={p.onFetch}>{p.liveLoading?'Loading network…':snapshot?'Refresh network data':'Load network data'}</button><button type="button" className="guided-text-button" disabled={p.liveLoading} onClick={p.onAdvanced}>Other networks or custom RPC</button>{p.liveError&&<p role="alert" className="guided-error">Could not load network. Try refreshing or use the advanced workspace.</p>}</>}
            {mode==='MANUAL'&&snapshot&&<GuidedCustomSettings snapshot={snapshot} onApply={next=>update(()=>p.onCustomApply(next))} onDraftChange={pending=>{setCustomPending(pending);setSelected(null);}}/>}
            {snapshot&&<><div className="guided-source-note"><span className={'guided-dot '+(mode==='LIVE'&&!stale?'live':'')}/>{mode==='SAMPLE_FIXTURE'?'Example data, not a real network':mode==='MANUAL'?'Your custom data':stale?'Data needs refresh or verification':'Live network data'}</div><dl className="guided-stats"><div><dt>Validators</dt><dd>{validators.length}</dd></div><div><dt>Total weight</dt><dd>{metrics?.pChainActiveWeight??'—'}</dd></div><div><dt>Change limit</dt><dd>{metrics?.currentWindowMaxChurn??'—'}</dd></div></dl><p className="guided-stat-caption">Weight represents how much each validator counts. The change limit is how much may change in the current window.</p></>}
          </div>
          <form className="guided-section guided-form" onSubmit={run}>
            <h2>2. What are you changing?</h2><p className="guided-subtitle">Pick the validator to replace and test a new one.</p>
            <label className="guided-field"><span>Validator to replace</span><select disabled={validators.length===0||p.liveLoading} value={targetVal?p.target:''} onChange={e=>{const val=validators.find(v=>v.nodeId===e.target.value);update(()=>{p.onTarget(e.target.value);if(val)p.onWeight(val.weight)});}}>{!targetVal&&<option value="">Select a validator</option>}{validators.map((v,i)=><option key={v.nodeId} value={v.nodeId}>{v.label??('Validator '+(i+1)+' · '+v.nodeId.slice(0,12)+'…')} · Weight {v.weight}</option>)}</select></label>
            <label className="guided-field"><span>Replacement weight</span><input inputMode="numeric" value={p.weight} disabled={!snapshot||p.liveLoading} onChange={e=>update(()=>p.onWeight(e.target.value))}/><small>Usually the same as the validator you replace.</small></label>
            <details className="guided-details"><summary>Replacement ID (optional for a hypothetical test)</summary><label className="guided-field"><span>New validator ID</span><input spellCheck={false} value={p.candidate} onChange={e=>update(()=>p.onCandidate(e.target.value))}/><small>A sample ID is prefilled for what-if planning. No validator is registered.</small></label></details>
            {error&&<p role="alert" className="guided-error">{error}</p>}
            <button className="guided-primary" type="submit" disabled={!snapshot||!targetVal||p.liveLoading||customPending}>Compare replacement plans <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M5 12h14m-5-5 5 5-5 5"/></svg></button>
          </form>
        </section>
        <section className="guided-results" ref={resultRef} aria-label="Simulation results">
          <div className="guided-results-head"><h2>3. Compare the options</h2>{ready&&<span className="guided-result-mode">{mode==='LIVE'?'Live evidence':mode==='MANUAL'?'Custom scenario':'Example result'}</span>}</div>
          {!ready ? <div className="guided-empty"><div className="guided-empty-icon"><svg viewBox="0 0 48 48" width="54" height="54" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M8 36h32M12 30V18m12 12V8m12 22V14"/><circle cx="12" cy="16" r="3"/><circle cx="24" cy="6" r="3"/><circle cx="36" cy="12" r="3"/></svg></div><h3>{p.liveLoading?'Loading live evidence':customPending?'Apply your custom settings':dirty?'Ready for a new comparison':'Your results go here'}</h3><p>{p.liveLoading?'Fetching public network data and checking the contract.':customPending?'Apply the changes in step 1 before comparing plans.':dirty?'Your inputs changed. Compare the plans again to see the updated result.':mode==='LIVE'?'Load a network, select a validator, and compare the possible orders.':'Choose a validator and compare the plans.'}</p></div>:
          <div className="guided-result-content" key={ran?'ran':'initial'}>
            <div className={'guided-outcome '+(best?'guided-outcome-ok':allBlocked?'guided-outcome-blocked':'guided-outcome-unknown')}>
              <div className="guided-outcome-icon"><StatusIcon verdict={best?'PASS':allBlocked&&!unknown?'FAIL':'UNKNOWN'}/></div>
              <div><h3>{best?planName(best):allBlocked?'No tested order fits the model':'More evidence is needed'}</h3><p>{best?'This order fits the modeled contract rules.':allBlocked?'The proposed weight change is blocked in each tested order.':'The tool cannot confirm a replacement plan from the available information.'}</p>{best&&<p className="guided-outcome-foot">A modeled result is not proof the live network will stay healthy.</p>}{unknown&&<p className="guided-outcome-foot">Live verdicts remain unconfirmed when exact contract or network evidence is missing. Model-only results are conditional.</p>}</div>
            </div>
            <p className="guided-order-help">Select an order to view its steps.</p><div className="guided-options-label"><span>Replacement orders</span><span>Result</span></div>
            <div className="guided-options">{evaluations.map((e,i)=><button type="button" key={e.plan.id} className={'guided-option '+(chosen?.plan.id===e.plan.id?'guided-option-selected':'')} aria-pressed={chosen?.plan.id===e.plan.id} onClick={()=>setSelected(chosen?.plan.id===e.plan.id?null:e.plan.id)}><span className="guided-order-count">{String(i+1).padStart(2,'0')}</span><span className="guided-option-copy"><strong>{planName(e)}</strong>{best?.plan.id===e.plan.id&&<span className="guided-best-label">Best modeled option</span>}<small>{explain(e)}</small></span><span className="guided-option-status"><Badge verdict={e.overallVerdict}/>{e.conditionalModelVerdict&&<small>Model: {e.conditionalModelVerdict==='PASS'?'fits rules':e.conditionalModelVerdict==='FAIL'?'blocked':'unknown'}</small>}</span></button>)}</div>
            {chosen&&<details className="guided-sequence" key={chosen.plan.id} open><summary className="guided-sequence-head"><span className="guided-sequence-title">Steps for selected order</span><span>{duration(chosen.finalMetrics.totalElapsedSeconds)}</span></summary><p className="guided-subtitle">{planName(chosen)}</p><ol className="guided-timeline">{chosen.steps.map(s=><li key={s.step.id}><span className={'guided-timeline-icon guided-'+s.verdict.toLowerCase()}><StatusIcon verdict={s.verdict}/></span><span><strong>{readableStep(s.step.kind)}</strong>{s.step.kind==='WAIT'&&<small>{duration(s.step.durationSeconds)}</small>}{s.verdict==='FAIL'&&<small>{s.metrics?'Change weight '+s.metrics.churnUsedAfter+' / '+s.metrics.maxAllowedChurn+' allowed':s.explanation}</small>}</span></li>)}</ol>{chosen.operationalStatus!=='OK_GUIDELINE'&&<p className="guided-health">Node connectivity must be checked separately before any real change.</p>}</details>}
            <details className="guided-tech"><summary>Technical evidence & report</summary><p>{snapshot?.provenance.contractSupport} · P-Chain height {snapshot?.provenance.pChainHeight??'unknown'}</p>{snapshot?.provenance.indeterminateReasons.map((reason,i)=><p key={i}>{reason}</p>)}<div className="guided-tech-actions"><button type="button" className="guided-secondary" onClick={p.onAdvanced}>Open detailed simulation</button><button type="button" className="guided-secondary" onClick={p.onDownload}>Download report</button><button type="button" className="guided-text-button" onClick={p.onCopy}>Copy report</button></div>{p.copyFeedback&&<p role="status">{p.copyFeedback}</p>}</details>
          </div>}
        </section>
      </div>
      <footer className="guided-footer"><span>Built for Avalanche L1 operators.</span><span>Simulation only · No wallet connection · No transactions</span></footer>
    </main>
  </div>;
}
