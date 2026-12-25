import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/ui/App';

describe('guided comparison on first visit', () => {
  it('shows the model fit separately from an explicitly selected order', () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('Best modeled option');
    expect(html).toContain('Select an order to view its steps');
    expect(html).not.toContain('guided-option-selected');
    expect(html).not.toContain('guided-sequence-head');
  });
});

import { GuidedWorkspace } from '../src/ui/GuidedWorkspace';
import { CANONICAL_5X100_SAMPLE } from '../src/core/fixtures';
import { comparePlans } from '../src/core/simulator';

it('offers manual weight, change limit and window inputs in the guided workspace', () => {
  const sample=CANONICAL_5X100_SAMPLE;
  const snapshot={...sample.snapshot,provenance:{...sample.snapshot.provenance,mode:'MANUAL' as const}};
  const noop=()=>{};
  const html=renderToStaticMarkup(createElement(GuidedWorkspace,{
    mode:'MANUAL',snapshot,report:comparePlans(snapshot,sample.plans),
    sampleId:sample.id,onSample:noop,onMode:noop,liveId:'',onLive:noop,liveLoading:false,
    liveError:null,onFetch:noop,target:sample.defaultRemoveNodeId,onTarget:noop,
    candidate:sample.defaultAddNodeId,onCandidate:noop,weight:sample.defaultAddWeight,onWeight:noop,
    onRun:noop,onManual:noop,onCustomApply:noop,onAdvanced:noop,onDownload:noop,onCopy:noop,copyFeedback:null,
  }));
  expect(html).toContain('Change limit (%)');
  expect(html).toContain('Window duration (seconds)');
  expect(html).toContain('Validator weights');
  expect(html).not.toContain('Edit custom network');
});

import { applyManualSettings } from '../src/core/manualSettings';

describe('inline custom settings', () => {
  const template=CANONICAL_5X100_SAMPLE.snapshot;
  const snapshot={...template,provenance:{...template.provenance,mode:'MANUAL' as const}};
  const first=snapshot.validators[0].nodeId;
  it('updates the validator weight, total and churn limit without changing the source snapshot',()=>{
    const result=applyManualSettings(snapshot,{percentage:'10',periodSeconds:'1800',weights:{[first]:'200'}});
    expect(result.ok).toBe(true);
    if(!result.ok) return;
    expect(result.snapshot.validators[0].weight).toBe('200');
    expect(result.snapshot.churn?.totalWeight).toBe('600');
    expect(result.snapshot.churn?.maximumChurnPercentage).toBe(10);
    expect(result.snapshot.churn?.churnPeriodSeconds).toBe('1800');
    expect(snapshot.validators[0].weight).toBe('100');
  });
  it('rejects invalid limits, periods and weights',()=>{
    for(const input of [
      {percentage:'21',periodSeconds:'3600',weights:{}},
      {percentage:'20',periodSeconds:'86401',weights:{}},
      {percentage:'20',periodSeconds:'3600',weights:{[first]:'0'}},
      {percentage:'20',periodSeconds:'3600',weights:{[first]:'18446744073709551615'}},
    ]) expect(applyManualSettings(snapshot,input).ok).toBe(false);
  });
});
