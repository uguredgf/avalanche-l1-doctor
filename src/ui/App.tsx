import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { inspectChurnWindowAt, parseChurnConfig } from '../core/churn';
import { CANONICAL_5X100_SAMPLE, SAMPLE_PRESETS } from '../core/fixtures';
import { exportComparisonToJson, exportComparisonToMarkdown } from '../core/report';
import { buildStandardReplacementPlans, comparePlans } from '../core/simulator';
import {
  L1Snapshot,
  OperationalStatus,
  PlanDefinition,
  PlanStep,
  SnapshotMode,
  ValidatorEntry,
  Verdict,
} from '../core/types';
import { normalizeNodeIdToHex, parseUint64Decimal } from '../core/weights';
import { loadLiveL1Snapshot } from '../live/avalancheReadOnly';
import { LIVE_FUJI_CATALOG } from '../live/catalog';
import { GuidedWorkspace } from './GuidedWorkspace';

const DEFAULT_CANDIDATE_NODE = '0x2222222222222222222222222222222222222299';

function verdictPillClass(verdict: Verdict): string {
  if (verdict === 'PASS') return 'pill pill--pass';
  if (verdict === 'FAIL') return 'pill pill--fail';
  return 'pill pill--unknown';
}

function operationalPillClass(status: OperationalStatus): string {
  if (status === 'OK_GUIDELINE') return 'pill pill--pass';
  if (status === 'WARNING') return 'pill pill--fail';
  return 'pill pill--unknown';
}

function operationalLabel(status: OperationalStatus): string {
  if (status === 'OK_GUIDELINE') return '>=80% operational guideline met';
  if (status === 'WARNING') return 'Operational risk warning';
  return 'Telemetry unverified';
}

function shortenIdentifier(value: string, head = 12, tail = 8): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

function formatDurationHuman(secondsRaw: number | string): string {
  const sec = typeof secondsRaw === 'string' ? Number(secondsRaw) : secondsRaw;
  if (!Number.isFinite(sec) || sec === 0) return '0s (instant reset)';
  if (sec % 3600 === 0) return `${sec}s (${sec / 3600}h)`;
  if (sec % 60 === 0) return `${sec}s (${sec / 60}m)`;
  return `${sec}s`;
}

export function App(): React.JSX.Element {
  // Active source tab
  const [activeTab, setActiveTab] = useState<SnapshotMode>('SAMPLE_FIXTURE');
  const [guidedView, setGuidedView] = useState(true);
  // Reset the document after the new workspace is mounted, not before the switch.
  const useWorkspaceLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
  useWorkspaceLayoutEffect(() => { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); }, [guidedView]);

  // Sample state
  const [selectedSampleId, setSelectedSampleId] = useState<string>(CANONICAL_5X100_SAMPLE.id);

  // Live state
  const [livePresetId, setLivePresetId] = useState<string>(LIVE_FUJI_CATALOG[0].id);
  const [liveNetwork, setLiveNetwork] = useState<'fuji' | 'mainnet'>('fuji');
  const [liveSubnetId, setLiveSubnetId] = useState<string>(LIVE_FUJI_CATALOG[0].subnetId);
  const [liveManagerRpc, setLiveManagerRpc] = useState<string>(
    LIVE_FUJI_CATALOG[0].defaultManagerRpcUrl ?? ''
  );
  const [liveManagerAddress, setLiveManagerAddress] = useState<string>('');
  const [verifyAllValidatorsAt, setVerifyAllValidatorsAt] = useState<boolean>(true);
  const [liveLoading, setLiveLoading] = useState<boolean>(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveSnapshot, setLiveSnapshot] = useState<L1Snapshot | null>(null);
  const [clockSeconds, setClockSeconds] = useState(() => Math.floor(Date.now()/1000));
  useEffect(() => { const id = window.setInterval(() => setClockSeconds(Math.floor(Date.now()/1000)), 1000); return () => window.clearInterval(id); }, []);

  // Manual scenario state
  const [manualSnapshot, setManualSnapshot] = useState<L1Snapshot>(() => ({
    ...CANONICAL_5X100_SAMPLE.snapshot,
    provenance: {
      ...CANONICAL_5X100_SAMPLE.snapshot.provenance,
      mode: 'MANUAL',
      fixtureTitle: 'Manual Operator Scenario',
      network: 'custom',
      subnetId: 'ManualScenarioSubnet',
      blockchainName: 'Custom Operator L1',
      missingFields: [],
      warnings: ['User-authored manual scenario snapshot.'],
      indeterminateReasons: [],
    },
    validators: CANONICAL_5X100_SAMPLE.snapshot.validators.map((v) => ({
      ...v,
      health: { online: true, synced: true, peerConnected: true },
    })),
    churn: {
      churnPeriodSeconds: '3600',
      maximumChurnPercentage: 20,
      startTime: '0',
      initialWeight: '0',
      totalWeight: '500',
      churnAmount: '0',
    },
  }));
  const [manualNewValNodeId, setManualNewValNodeId] = useState<string>(
    '0x1111111111111111111111111111111111111106'
  );
  const [manualNewValWeight, setManualNewValWeight] = useState<string>('100');
  const [manualInputError, setManualInputError] = useState<string | null>(null);
  const manualInitialized=useRef(false);

  // Optional operator telemetry overrides for active snapshot validators (keyed by nodeId)
  const [confirmedHealthyNodes, setConfirmedHealthyNodes] = useState<Record<string, boolean>>({});

  // Plans & active plan selection
  const [plans, setPlans] = useState<PlanDefinition[]>(() => CANONICAL_5X100_SAMPLE.plans);
  const [selectedPlanId, setSelectedPlanId] = useState<string>(
    CANONICAL_5X100_SAMPLE.plans[2]?.id ?? CANONICAL_5X100_SAMPLE.plans[0].id
  );

  // Quick replacement generator controls
  const [replaceTargetNodeId, setReplaceTargetNodeId] = useState<string>(
    CANONICAL_5X100_SAMPLE.defaultRemoveNodeId
  );
  const [replaceNewNodeId, setReplaceNewNodeId] = useState<string>(
    CANONICAL_5X100_SAMPLE.defaultAddNodeId
  );
  const [replaceNewWeight, setReplaceNewWeight] = useState<string>(
    CANONICAL_5X100_SAMPLE.defaultAddWeight
  );
  const [replaceNewVerified, setReplaceNewVerified] = useState<boolean>(false);

  // New step builder controls
  const [newStepKind, setNewStepKind] = useState<PlanStep['kind']>('INITIATE_ADD');
  const [newStepNodeId, setNewStepNodeId] = useState<string>(DEFAULT_CANDIDATE_NODE);
  const [newStepWeight, setNewStepWeight] = useState<string>('100');
  const [newStepWaitSec, setNewStepWaitSec] = useState<string>('3600');

  // Report export view
  const [reportFormat, setReportFormat] = useState<'markdown' | 'json'>('markdown');
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  // Resolve current active snapshot (with any operator telemetry confirmations layered on top)
  const activeBaseSnapshot: L1Snapshot | null = useMemo(() => {
    if (activeTab === 'SAMPLE_FIXTURE') {
      const preset = SAMPLE_PRESETS.find((p) => p.id === selectedSampleId) ?? CANONICAL_5X100_SAMPLE;
      return preset.snapshot;
    }
    if (activeTab === 'LIVE') {
      if (!liveSnapshot) return null;
      const sourceTime = liveSnapshot.provenance.evmBlockTimestamp;
      if (sourceTime == null || Math.abs(clockSeconds-sourceTime) > liveSnapshot.provenance.stalenessThresholdSeconds) {
        return { ...liveSnapshot, provenance: { ...liveSnapshot.provenance, isStale: true, indeterminateReasons: [...liveSnapshot.provenance.indeterminateReasons, 'Live snapshot expired or lacks block timestamp; fetch again.'] } };
      }
      return liveSnapshot;
    }
    return manualSnapshot;
  }, [activeTab, selectedSampleId, liveSnapshot, manualSnapshot, clockSeconds]);

  const activeSnapshot: L1Snapshot | null = useMemo(() => {
    if (!activeBaseSnapshot) return null;
    return {
      ...activeBaseSnapshot,
      validators: activeBaseSnapshot.validators.map((v) => {
        const override = confirmedHealthyNodes[v.nodeId];
        if (override === undefined) return v;
        return {
          ...v,
          health: override
            ? { online: true, synced: true, peerConnected: true }
            : { online: null, synced: null, peerConnected: null },
        };
      }),
    };
  }, [activeBaseSnapshot, confirmedHealthyNodes]);

  // Run comparison across all plans whenever activeSnapshot or plans change
  const comparisonReport = useMemo(() => {
    if (!activeSnapshot) return null;
    return comparePlans(activeSnapshot, plans);
  }, [activeSnapshot, plans]);

  const activeEvaluation = useMemo(() => {
    if (!comparisonReport) return null;
    return (
      comparisonReport.evaluations.find((e) => e.plan.id === selectedPlanId) ??
      comparisonReport.evaluations[0] ??
      null
    );
  }, [comparisonReport, selectedPlanId]);

  const currentWindowSummary = useMemo(() => {
    if (!activeSnapshot?.churn) return null;
    const parsed = parseChurnConfig(activeSnapshot.churn);
    if (!parsed.ok) return null;
    return inspectChurnWindowAt(
      parsed.state,
      BigInt(Math.max(0, Math.floor(activeSnapshot.provenance.evaluatedTimestamp)))
    );
  }, [activeSnapshot]);

  // Handlers
  function handleSelectSamplePreset(sampleId: string) {
    const preset = SAMPLE_PRESETS.find((p) => p.id === sampleId);
    if (!preset) return;
    setSelectedSampleId(preset.id);
    setConfirmedHealthyNodes({});
    setReplaceTargetNodeId(preset.defaultRemoveNodeId);
    setReplaceNewNodeId(preset.defaultAddNodeId);
    setReplaceNewWeight(preset.defaultAddWeight);
    setPlans(preset.plans);
    setSelectedPlanId(preset.plans[2]?.id ?? preset.plans[0]?.id ?? '');
  }

  function handleSelectLiveCatalog(catalogId: string) {
    setLivePresetId(catalogId);
    setLiveSnapshot(null);
    const entry = LIVE_FUJI_CATALOG.find((c) => c.id === catalogId);
    if (!entry) return;
    setLiveNetwork(entry.network);
    setLiveSubnetId(entry.subnetId);
    setLiveManagerRpc(entry.defaultManagerRpcUrl ?? '');
    setLiveManagerAddress('');
  }

  async function handleFetchLiveSnapshot() {
    setLiveLoading(true);
    setLiveError(null);
    setLiveSnapshot(null);
    try {
      const snap = await loadLiveL1Snapshot({
        network: liveNetwork,
        subnetId: liveSubnetId,
        managerRpcUrl: liveManagerRpc || undefined,
        managerAddressOverride: liveManagerAddress || undefined,
        verifyAllValidatorsAt,
      });
      setLiveSnapshot(snap);
      setConfirmedHealthyNodes({});

      const firstVal = snap.validators[0];
      const removeId = firstVal ? firstVal.nodeId : '0x1111111111111111111111111111111111111101';
      const weight = firstVal ? firstVal.weight : '100';
      const periodSec = Math.max(Number(snap.churn?.churnPeriodSeconds ?? '3600'), 1);

      setReplaceTargetNodeId(removeId);
      setReplaceNewNodeId(DEFAULT_CANDIDATE_NODE);
      setReplaceNewWeight(weight);
      setNewStepNodeId(removeId);

      const nextPlans = buildStandardReplacementPlans({
        removeNodeId: removeId,
        addNodeId: DEFAULT_CANDIDATE_NODE,
        addWeight: weight,
        addLabel: 'Candidate Replacement Validator',
        churnPeriodSeconds: periodSec,
        newNodeVerifiedHealthy: replaceNewVerified,
      });
      setPlans(nextPlans);
      setSelectedPlanId(nextPlans[2]?.id ?? nextPlans[0].id);
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : String(err));
    } finally {
      setLiveLoading(false);
    }
  }

  function handleCloneCurrentToManual() {
    if (!activeSnapshot) return;
    const total = activeSnapshot.validators
      .filter((v) => v.status === 'Active' || v.status === 'PendingAdded')
      .reduce((acc, v) => acc + BigInt(v.weight), 0n);

    const cloned: L1Snapshot = {
      provenance: {
        ...activeSnapshot.provenance,
        mode: 'MANUAL',
        fixtureTitle: `Cloned from ${activeSnapshot.provenance.blockchainName || activeSnapshot.provenance.subnetId}`,
        network: 'custom',
        contractSupport: 'ValidatorManager-v2-acp99',
        isValidatorSetInitialized: true,
        isStale: false,
        indeterminateReasons: [],
        missingFields: [],
        warnings: ['Cloned into Manual Scenario Editor for offline what-if experimentation.'],
      },
      validators: activeSnapshot.validators.map((v) => ({
        ...v,
        health: v.health ? { ...v.health } : { online: null, synced: null, peerConnected: null },
      })),
      churn: activeSnapshot.churn
        ? { ...activeSnapshot.churn }
        : {
            churnPeriodSeconds: '3600',
            maximumChurnPercentage: 20,
            startTime: '0',
            initialWeight: '0',
            totalWeight: total.toString(10),
            churnAmount: '0',
          },
    };
    manualInitialized.current=true;
    setManualSnapshot(cloned);
    setActiveTab('MANUAL');
  }

  function updateManualChurnField(
    field: 'churnPeriodSeconds' | 'maximumChurnPercentage' | 'churnAmount',
    rawValue: string
  ) {
    setManualInputError(null);
    setManualSnapshot((prev) => {
      if (!prev.churn) return prev;
      if (field === 'maximumChurnPercentage') {
        const pct = Number(rawValue);
        if (!Number.isInteger(pct) || pct < 1 || pct > 20) {
          setManualInputError('ValidatorManager maximumChurnPercentage must be an integer between 1 and 20.');
          return prev;
        }
        return { ...prev, churn: { ...prev.churn, maximumChurnPercentage: pct } };
      }
      const parsed = parseUint64Decimal(rawValue, { allowZero: true });
      if (!parsed.ok) {
        setManualInputError(parsed.message);
        return prev;
      }
      if (field === 'churnPeriodSeconds' && parsed.value > 86_400n) {
        setManualInputError('ValidatorManager churnPeriodSeconds cannot exceed 86400s (24 hours).');
        return prev;
      }
      const startTime =
        field === 'churnAmount' && parsed.value > 0n
          ? String(prev.provenance.evaluatedTimestamp - 60)
          : field === 'churnAmount' && parsed.value === 0n
            ? '0'
            : prev.churn.startTime;
      const initialWeight =
        field === 'churnAmount' && parsed.value > 0n
          ? prev.churn.totalWeight
          : prev.churn.initialWeight;
      return {
        ...prev,
        churn: {
          ...prev.churn,
          [field]: parsed.canonical,
          startTime,
          initialWeight,
        },
      };
    });
  }

  function handleAddManualValidator() {
    setManualInputError(null);
    const norm = normalizeNodeIdToHex(manualNewValNodeId);
    if (!norm.ok) {
      setManualInputError(norm.message);
      return;
    }
    const wRes = parseUint64Decimal(manualNewValWeight, { allowZero: false });
    if (!wRes.ok) {
      setManualInputError(wRes.message);
      return;
    }
    const dup = manualSnapshot.validators.some(
      (v) => v.nodeIdHex === norm.hex || v.nodeId.trim() === manualNewValNodeId.trim()
    );
    if (dup) {
      setManualInputError(`Validator ${manualNewValNodeId.trim()} already exists in manual snapshot.`);
      return;
    }

    const nextEntry: ValidatorEntry = {
      validationId: `manual-${Date.now()}`,
      nodeId: manualNewValNodeId.trim(),
      nodeIdHex: norm.hex,
      weight: wRes.canonical,
      status: 'Active',
      onPChain: true,
      label: `Manual Validator #${manualSnapshot.validators.length + 1}`,
      health: { online: true, synced: true, peerConnected: true },
    };

    const nextValidators = [...manualSnapshot.validators, nextEntry];
    const nextTotal = nextValidators.reduce((acc, v) => acc + BigInt(v.weight), 0n);

    setManualSnapshot((prev) => ({
      ...prev,
      validators: nextValidators,
      churn: prev.churn
        ? {
            ...prev.churn,
            totalWeight: nextTotal.toString(10),
            initialWeight: prev.churn.startTime === '0' ? '0' : nextTotal.toString(10),
          }
        : null,
    }));
  }

  function handleDeleteManualValidator(nodeId: string) {
    setManualInputError(null);
    if (manualSnapshot.validators.length <= 1) {
      setManualInputError('At least one initial validator is required in a manual L1 snapshot.');
      return;
    }
    const nextValidators = manualSnapshot.validators.filter((v) => v.nodeId !== nodeId);
    const nextTotal = nextValidators.reduce((acc, v) => acc + BigInt(v.weight), 0n);
    setManualSnapshot((prev) => ({
      ...prev,
      validators: nextValidators,
      churn: prev.churn
        ? {
            ...prev.churn,
            totalWeight: nextTotal.toString(10),
            initialWeight: prev.churn.startTime === '0' ? '0' : nextTotal.toString(10),
          }
        : null,
    }));
  }

  function handleGenerateThreeOrders() {
    const periodSec = Math.max(Number(activeSnapshot?.churn?.churnPeriodSeconds ?? '3600'), 1);
    const generated = buildStandardReplacementPlans({
      removeNodeId: replaceTargetNodeId,
      addNodeId: replaceNewNodeId,
      addWeight: replaceNewWeight,
      addLabel: 'Replacement Validator',
      churnPeriodSeconds: periodSec,
      newNodeVerifiedHealthy: replaceNewVerified,
    });
    setPlans(generated);
    setSelectedPlanId(generated[2]?.id ?? generated[0].id);
  }

  function handleCreateCustomPlan() {
    const customId = `custom-plan-${Date.now()}`;
    const customPlan: PlanDefinition = {
      id: customId,
      name: `Custom Plan #${plans.length + 1}`,
      summary: 'Operator-authored custom multi-step validator & maintenance plan.',
      steps: [],
    };
    setPlans((prev) => [...prev, customPlan]);
    setSelectedPlanId(customId);
  }

  function handleAppendStepToActivePlan() {
    if (!activeEvaluation) return;
    const stepId = `step-${Date.now()}`;
    let step: PlanStep;

    switch (newStepKind) {
      case 'INITIATE_ADD':
        step = {
          id: stepId,
          kind: 'INITIATE_ADD',
          nodeId: newStepNodeId.trim(),
          weight: newStepWeight.trim(),
          health: replaceNewVerified
            ? { online: true, synced: true, peerConnected: true }
            : { online: null, synced: null, peerConnected: null },
        };
        break;
      case 'COMPLETE_ADD':
        step = {
          id: stepId,
          kind: 'COMPLETE_ADD',
          targetNodeId: newStepNodeId.trim(),
          markConnectedAndSynced: replaceNewVerified,
        };
        break;
      case 'FAIL_ADD':
        step = {
          id: stepId,
          kind: 'FAIL_ADD',
          targetNodeId: newStepNodeId.trim(),
        };
        break;
      case 'INITIATE_REMOVE':
        step = {
          id: stepId,
          kind: 'INITIATE_REMOVE',
          targetNodeId: newStepNodeId.trim(),
        };
        break;
      case 'COMPLETE_REMOVE':
        step = {
          id: stepId,
          kind: 'COMPLETE_REMOVE',
          targetNodeId: newStepNodeId.trim(),
        };
        break;
      case 'UPDATE_WEIGHT':
        step = {
          id: stepId,
          kind: 'UPDATE_WEIGHT',
          targetNodeId: newStepNodeId.trim(),
          newWeight: newStepWeight.trim(),
        };
        break;
      case 'WAIT':
        step = {
          id: stepId,
          kind: 'WAIT',
          durationSeconds: Number(newStepWaitSec),
        };
        break;
      case 'STOP_NODE':
        step = {
          id: stepId,
          kind: 'STOP_NODE',
          targetNodeId: newStepNodeId.trim(),
        };
        break;
    }

    setPlans((prev) =>
      prev.map((p) => (p.id === activeEvaluation.plan.id ? { ...p, steps: [...p.steps, step] } : p))
    );
  }

  function handleMoveStep(stepIndex: number, direction: -1 | 1) {
    if (!activeEvaluation) return;
    setPlans((prev) =>
      prev.map((p) => {
        if (p.id !== activeEvaluation.plan.id) return p;
        const nextIdx = stepIndex + direction;
        if (nextIdx < 0 || nextIdx >= p.steps.length) return p;
        const copy = [...p.steps];
        const [item] = copy.splice(stepIndex, 1);
        copy.splice(nextIdx, 0, item);
        return { ...p, steps: copy };
      })
    );
  }

  function handleRemoveStep(stepIndex: number) {
    if (!activeEvaluation) return;
    setPlans((prev) =>
      prev.map((p) =>
        p.id === activeEvaluation.plan.id
          ? { ...p, steps: p.steps.filter((_, idx) => idx !== stepIndex) }
          : p
      )
    );
  }

  const renderedReportText = useMemo(() => {
    if (!comparisonReport) return '';
    return reportFormat === 'markdown'
      ? exportComparisonToMarkdown(comparisonReport)
      : exportComparisonToJson(comparisonReport);
  }, [comparisonReport, reportFormat]);

  async function handleCopyReport(fmt: 'markdown' | 'json') {
    if (!comparisonReport) return;
    const text =
      fmt === 'markdown'
        ? exportComparisonToMarkdown(comparisonReport)
        : exportComparisonToJson(comparisonReport);
    try {
      await navigator.clipboard.writeText(text);
      setCopyFeedback(`Copied ${fmt.toUpperCase()} report to clipboard.`);
      setTimeout(() => setCopyFeedback(null), 2600);
    } catch {
      setCopyFeedback('Clipboard permission blocked; select text below or use Download.');
    }
  }

  function handleDownloadReport(fmt: 'markdown' | 'json') {
    if (!comparisonReport) return;
    const text =
      fmt === 'markdown'
        ? exportComparisonToMarkdown(comparisonReport)
        : exportComparisonToJson(comparisonReport);
    const ext = fmt === 'markdown' ? 'md' : 'json';
    const mime = fmt === 'markdown' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8';
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `avalanche-l1-doctor-report.${ext}`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  if (guidedView) return <GuidedWorkspace
    mode={activeTab} snapshot={activeSnapshot} report={comparisonReport}
    sampleId={selectedSampleId} onSample={handleSelectSamplePreset}
    onMode={(mode) => { if(mode===activeTab)return; if(mode==='SAMPLE_FIXTURE') handleSelectSamplePreset(selectedSampleId); if(mode==='LIVE') {handleSelectLiveCatalog(livePresetId); setConfirmedHealthyNodes({});} setActiveTab(mode); }}
    liveId={livePresetId} onLive={handleSelectLiveCatalog} liveLoading={liveLoading} liveError={liveError} onFetch={handleFetchLiveSnapshot}
    target={replaceTargetNodeId} onTarget={setReplaceTargetNodeId} candidate={replaceNewNodeId} onCandidate={setReplaceNewNodeId}
    weight={replaceNewWeight} onWeight={setReplaceNewWeight} onRun={handleGenerateThreeOrders}
    onAdvanced={()=>setGuidedView(false)} onManual={()=>{if(activeTab==='MANUAL')return;if(!manualInitialized.current&&activeSnapshot){handleCloneCurrentToManual();return;}manualInitialized.current=true;setActiveTab('MANUAL');const v=manualSnapshot.validators.find(v=>v.nodeId===replaceTargetNodeId&&v.status==='Active')??manualSnapshot.validators.find(v=>v.status==='Active');if(v){setReplaceTargetNodeId(v.nodeId);setReplaceNewWeight(v.weight);}}}
    onCustomApply={next=>{manualInitialized.current=true;const before=manualSnapshot.validators.find(v=>v.nodeId===replaceTargetNodeId);const after=next.validators.find(v=>v.nodeId===replaceTargetNodeId);setManualSnapshot(next);if(before&&after&&replaceNewWeight===before.weight)setReplaceNewWeight(after.weight);}}
    onDownload={()=>handleDownloadReport('markdown')} onCopy={()=>void handleCopyReport('markdown')} copyFeedback={copyFeedback}
  />;

  return (
    <div className="app-shell">
      <button type="button" className="btn advanced-return" onClick={()=>setGuidedView(true)}>Back to guided view</button>
      <header className="topbar">
        <div className="brand-block">
          <div className="brand-title-row">
            <span className="brand-mark" aria-hidden="true">
              L1
            </span>
            <h1 className="brand-heading">Avalanche L1 Doctor</h1>
            {activeTab === 'SAMPLE_FIXTURE' && (
              <span className="pill pill--sample">SAMPLE / FIXTURE</span>
            )}
            {activeTab === 'LIVE' && <span className="pill pill--live">LIVE READ-ONLY</span>}
            {activeTab === 'MANUAL' && <span className="pill pill--manual">MANUAL SCENARIO</span>}
          </div>
          <p className="brand-subtitle">
            Read-only multi-step validator replacement &amp; churn simulator for Avalanche L1 operators.
            Zero private keys, zero wallet prompts, zero transaction broadcasts.
          </p>
        </div>

        <div className="mode-tabs" role="tablist" aria-label="Snapshot data source mode">
          <button
            type="button"
            role="tab"
            className="mode-tab"
            aria-selected={activeTab === 'SAMPLE_FIXTURE'}
            onClick={() => setActiveTab('SAMPLE_FIXTURE')}
          >
            Sample / Fixture
          </button>
          <button
            type="button"
            role="tab"
            className="mode-tab"
            aria-selected={activeTab === 'LIVE'}
            onClick={() => setActiveTab('LIVE')}
          >
            Live Avalanche Read-Only
          </button>
          <button
            type="button"
            role="tab"
            className="mode-tab"
            aria-selected={activeTab === 'MANUAL'}
            onClick={() => setActiveTab('MANUAL')}
          >
            Manual Scenario
          </button>
        </div>
      </header>

      {/* Unmistakable Data Mode Banner */}
      {activeTab === 'SAMPLE_FIXTURE' && (
        <div className="mode-banner mode-banner--sample" role="status">
          <div>
            <strong>SAMPLE / FIXTURE MODE:</strong> Deterministic offline datasets cross-verified against{' '}
            <code>ValidatorManager.sol</code> (v2 / Solidity 0.8.25). Not connected to a live blockchain.
          </div>
          <button type="button" className="btn btn--sm" onClick={handleCloneCurrentToManual}>
            Clone into Manual Editor
          </button>
        </div>
      )}

      {activeTab === 'LIVE' && (
        <div className="mode-banner mode-banner--live" role="status">
          <div>
            <strong>LIVE READ-ONLY MODE:</strong> Queries official Avalanche P-Chain RPC, Data API (
            <code>listL1Validators</code>), and verified <code>ValidatorManager</code> <code>eth_call</code>.
            Missing RPC or stale state degrades honestly to <strong>UNKNOWN</strong>.
          </div>
          {liveSnapshot && (
            <button type="button" className="btn btn--sm" onClick={handleCloneCurrentToManual}>
              Clone Live State to Manual
            </button>
          )}
        </div>
      )}

      {activeTab === 'MANUAL' && (
        <div className="mode-banner mode-banner--manual" role="status">
          <div>
            <strong>MANUAL SCENARIO MODE:</strong> Operator-defined offline validator weights and churn
            parameters for custom maintenance &amp; replacement planning.
          </div>
        </div>
      )}

      <main className="workflow-stack">
        {/* STAGE 01: SNAPSHOT */}
        <section className="panel" aria-labelledby="stage-snapshot-heading">
          <div className="panel-header">
            <div>
              <h2 id="stage-snapshot-heading" className="panel-step-title">
                <span className="step-number">01</span>
                L1 Validator &amp; Churn Tracker Snapshot
              </h2>
              <p className="panel-caption">
                Inspect current validator weights, active churn window budget, and data provenance before
                evaluating multi-step plans.
              </p>
            </div>
          </div>

          {/* Source-specific controls */}
          {activeTab === 'SAMPLE_FIXTURE' && (
            <div className="preset-grid" role="group" aria-label="Sample fixture presets">
              {SAMPLE_PRESETS.map((preset) => {
                const isSelected = preset.id === selectedSampleId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-card ${isSelected ? 'preset-card--active' : ''}`}
                    aria-pressed={isSelected}
                    onClick={() => handleSelectSamplePreset(preset.id)}
                  >
                    <span className="pill pill--sample">{preset.badge}</span>
                    <div className="preset-card-title">{preset.title}</div>
                    <p className="preset-card-desc">{preset.subtitle}</p>
                  </button>
                );
              })}
            </div>
          )}

          {activeTab === 'LIVE' && (
            <div>
              <div className="control-grid" style={{ marginBottom: '14px' }}>
                <label className="field">
                  <span className="field-label">Fuji L1 Catalog Preset</span>
                  <select
                    className="select"
                    value={livePresetId}
                    onChange={(e) => handleSelectLiveCatalog(e.target.value)}
                  >
                    {LIVE_FUJI_CATALOG.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">Network</span>
                  <select
                    className="select"
                    value={liveNetwork}
                    onChange={(e) => {setLiveSnapshot(null); setLiveNetwork(e.target.value as 'fuji' | 'mainnet');}}
                  >
                    <option value="fuji">Avalanche Fuji Testnet</option>
                    <option value="mainnet">Avalanche Mainnet</option>
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">L1 Subnet ID (CB58)</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={liveSubnetId}
                    onChange={(e) => {setLiveSnapshot(null); setLiveSubnetId(e.target.value);}}
                    placeholder="e.g. 25YEBH59JH1B1BXaQp7KRE..."
                  />
                </label>
              </div>

              <div className="control-grid" style={{ marginBottom: '14px' }}>
                <label className="field">
                  <span className="field-label">
                    ValidatorManager EVM RPC URL (optional if hosted on public C-Chain)
                  </span>
                  <input
                    type="url"
                    className="input input--mono"
                    value={liveManagerRpc}
                    onChange={(e) => {setLiveSnapshot(null); setLiveManagerRpc(e.target.value);}}
                    placeholder="https://api.avax-test.network/ext/bc/C/rpc or sovereign L1 RPC"
                  />
                </label>

                <label className="field">
                  <span className="field-label">ValidatorManager Address Override (optional)</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={liveManagerAddress}
                    onChange={(e) => {setLiveSnapshot(null); setLiveManagerAddress(e.target.value);}}
                    placeholder="Auto-detected from l1ValidatorManagerDetails"
                  />
                </label>

                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={liveLoading || !liveSubnetId.trim()}
                    onClick={handleFetchLiveSnapshot}
                  >
                    {liveLoading ? 'Fetching Read-Only Snapshot...' : 'Fetch Live Snapshot'}
                  </button>
                </div>
              </div>

              <div style={{ marginBottom: '14px' }}>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={verifyAllValidatorsAt}
                    onChange={(e) => {setLiveSnapshot(null); setVerifyAllValidatorsAt(e.target.checked);}}
                  />
                  <span>
                    Also cross-check P-Chain <code>platform.getAllValidatorsAt(&quot;proposed&quot;)</code>{' '}
                    against <code>platform.getCurrentValidators</code>
                  </span>
                </label>
              </div>

              {liveError && (
                <div className="callout callout--error" role="alert">
                  <strong>Live Read-Only Query Failed:</strong> {liveError}
                </div>
              )}

              {!liveSnapshot && !liveLoading && !liveError && (
                <div className="empty-state">
                  Select a verified Fuji L1 preset or enter any Avalanche L1 Subnet ID above, then click{' '}
                  <strong>Fetch Live Snapshot</strong> to query P-Chain, Data API, and{' '}
                  <code>ValidatorManager.getChurnTracker()</code>.
                </div>
              )}
            </div>
          )}

          {activeTab === 'MANUAL' && manualSnapshot.churn && (
            <div style={{ marginBottom: '16px' }}>
              <div className="control-grid" style={{ marginBottom: '12px' }}>
                <label className="field">
                  <span className="field-label">Churn Period Seconds (0 .. 86400)</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={manualSnapshot.churn.churnPeriodSeconds}
                    onChange={(e) => updateManualChurnField('churnPeriodSeconds', e.target.value)}
                  />
                </label>

                <label className="field">
                  <span className="field-label">Max Churn Percentage (1 .. 20%)</span>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    className="input input--mono"
                    value={manualSnapshot.churn.maximumChurnPercentage}
                    onChange={(e) => updateManualChurnField('maximumChurnPercentage', e.target.value)}
                  />
                </label>

                <label className="field">
                  <span className="field-label">Already Used Churn in Active Window</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={manualSnapshot.churn.churnAmount}
                    onChange={(e) => updateManualChurnField('churnAmount', e.target.value)}
                  />
                </label>
              </div>

              <div className="control-grid">
                <label className="field">
                  <span className="field-label">Add Initial Validator (NodeID or 20-byte 0x hex)</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={manualNewValNodeId}
                    onChange={(e) => setManualNewValNodeId(e.target.value)}
                  />
                </label>

                <label className="field">
                  <span className="field-label">Initial Validator Weight (uint64 integer)</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={manualNewValWeight}
                    onChange={(e) => setManualNewValWeight(e.target.value)}
                  />
                </label>

                <div className="btn-row">
                  <button type="button" className="btn" onClick={handleAddManualValidator}>
                    + Add Validator to Snapshot
                  </button>
                </div>
              </div>

              {manualInputError && (
                <div className="callout callout--error" role="alert">
                  {manualInputError}
                </div>
              )}
            </div>
          )}

          {/* Snapshot Provenance & Metrics */}
          {activeSnapshot && (
            <>
              <div className="metrics-strip">
                <div className="metric-box">
                  <div className="metric-label">Subnet / L1 Name</div>
                  <div className="metric-value">
                    {activeSnapshot.provenance.blockchainName ||
                      shortenIdentifier(activeSnapshot.provenance.subnetId, 10, 6)}
                  </div>
                  <div className="metric-sub mono">
                    {shortenIdentifier(activeSnapshot.provenance.subnetId, 14, 8)}
                  </div>
                </div>

                <div className="metric-box">
                  <div className="metric-label">ValidatorManager Contract</div>
                  <div className="metric-value">{activeSnapshot.provenance.contractSupport}</div>
                  <div className="metric-sub mono">
                    {activeSnapshot.provenance.validatorManagerAddress
                      ? shortenIdentifier(activeSnapshot.provenance.validatorManagerAddress, 10, 6)
                      : 'address unavailable'}
                  </div>
                </div>

                <div className="metric-box">
                  <div className="metric-label">P-Chain / EVM Height</div>
                  <div className="metric-value">
                    P:{activeSnapshot.provenance.pChainHeight ?? 'n/a'} / EVM:
                    {activeSnapshot.provenance.evmBlockNumber ?? 'n/a'}
                  </div>
                  <div className="metric-sub">
                    Clock T={activeSnapshot.provenance.evaluatedTimestamp}
                    {activeSnapshot.provenance.isStale ? ' (STALE)' : ''}
                  </div>
                </div>

                <div className="metric-box">
                  <div className="metric-label">Contract / P-Chain Weight</div>
                  <div className="metric-value">
                    {activeSnapshot.churn?.totalWeight ?? 'UNKNOWN'} /{' '}
                    {activeSnapshot.validators
                      .filter((v) => v.onPChain)
                      .reduce((a, v) => a + BigInt(v.weight), 0n)
                      .toString(10)}
                  </div>
                  <div className="metric-sub">
                    {activeSnapshot.validators.length} validator record(s)
                  </div>
                </div>

                <div className="metric-box">
                  <div className="metric-label">Churn Window Config</div>
                  <div className="metric-value">
                    {activeSnapshot.churn
                      ? `${activeSnapshot.churn.maximumChurnPercentage}% / ${formatDurationHuman(activeSnapshot.churn.churnPeriodSeconds)}`
                      : 'UNKNOWN'}
                  </div>
                  <div className="metric-sub">
                    {currentWindowSummary
                      ? `Base ${currentWindowSummary.effectiveBaseWeight.toString()} → Max ${currentWindowSummary.maxAllowedChurn.toString()}`
                      : 'No verified eth_call state'}
                  </div>
                </div>

                <div className="metric-box">
                  <div className="metric-label">Active Window Remaining</div>
                  <div className="metric-value">
                    {currentWindowSummary
                      ? `${currentWindowSummary.remainingChurnBudget.toString()} / ${currentWindowSummary.maxAllowedChurn.toString()}`
                      : 'UNKNOWN'}
                  </div>
                  <div className="metric-sub">
                    {currentWindowSummary
                      ? currentWindowSummary.willResetAtTimestamp
                        ? 'Window ready for fresh reset'
                        : `Resets in ${currentWindowSummary.secondsUntilReset.toString()}s`
                      : 'Indeterminate'}
                  </div>
                </div>
              </div>

              {activeSnapshot.provenance.indeterminateReasons.length > 0 && (
                <div className="callout callout--warn" role="alert">
                  <strong>Indeterminate Snapshot State (Honest UNKNOWN Gate Active):</strong> Simulation
                  refuses to produce a false <code>PASS</code> because required contract or chain evidence is
                  missing/stale:
                  <ul className="callout-list">
                    {activeSnapshot.provenance.indeterminateReasons.map((reason, i) => (
                      <li key={i}>{reason}</li>
                    ))}
                  </ul>
                </div>
              )}

              {activeSnapshot.provenance.missingFields.length > 0 && (
                <div className="callout callout--neutral">
                  <strong>Missing or Unverified Telemetry Fields:</strong>{' '}
                  {activeSnapshot.provenance.missingFields.join(' · ')}
                </div>
              )}

              {/* Current Validator Table */}
              <div className="table-wrap" style={{ marginTop: '14px' }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Validator NodeID</th>
                      <th>Label</th>
                      <th>Weight</th>
                      <th>Contract Status</th>
                      <th>Node Sync &amp; Peer Visibility</th>
                      {activeTab === 'MANUAL' && <th>Edit</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {activeSnapshot.validators.map((v) => {
                      const isConfirmed =
                        v.health?.online === true &&
                        v.health?.synced === true &&
                        v.health?.peerConnected === true;
                      return (
                        <tr key={v.nodeId}>
                          <td className="mono" title={v.nodeId}>
                            {shortenIdentifier(v.nodeId, 16, 8)}
                          </td>
                          <td>{v.label || '—'}</td>
                          <td className="mono">{v.weight}</td>
                          <td>
                            <span
                              className={
                                v.status === 'Active' ? 'pill pill--pass' : 'pill pill--unknown'
                              }
                            >
                              {v.status}
                            </span>
                          </td>
                          <td>
                            <label className="checkbox-row">
                              <input
                                type="checkbox"
                                checked={isConfirmed}
                                onChange={(e) =>
                                  setConfirmedHealthyNodes((prev) => ({
                                    ...prev,
                                    [v.nodeId]: e.target.checked,
                                  }))
                                }
                              />
                              <span>
                                {isConfirmed ? 'Verified synced & connected' : 'Unverified (mark verified)'}
                              </span>
                            </label>
                          </td>
                          {activeTab === 'MANUAL' && (
                            <td>
                              <button
                                type="button"
                                className="btn btn--sm"
                                onClick={() => handleDeleteManualValidator(v.nodeId)}
                              >
                                Remove
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>

        {/* STAGE 02: PLAN BUILDER */}
        {activeSnapshot && (
          <section className="panel" aria-labelledby="stage-plan-heading">
            <div className="panel-header">
              <div>
                <h2 id="stage-plan-heading" className="panel-step-title">
                  <span className="step-number">02</span>
                  Multi-Step Replacement &amp; Maintenance Plan Builder
                </h2>
                <p className="panel-caption">
                  Generate the 3 canonical validator replacement sequences automatically, or customize
                  individual operations and wait windows.
                </p>
              </div>
              <button type="button" className="btn btn--sm" onClick={handleCreateCustomPlan}>
                + New Custom Plan
              </button>
            </div>

            {/* Quick 3-Order Replacement Generator */}
            <div
              style={{
                padding: '14px 16px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
                marginBottom: '18px',
              }}
            >
              <div className="control-grid">
                <label className="field">
                  <span className="field-label">Existing Validator to Remove</span>
                  <select
                    className="select mono"
                    value={replaceTargetNodeId}
                    onChange={(e) => setReplaceTargetNodeId(e.target.value)}
                  >
                    {activeSnapshot.validators.map((v) => (
                      <option key={v.nodeId} value={v.nodeId}>
                        {v.label ? `${v.label} (${shortenIdentifier(v.nodeId, 10, 6)})` : v.nodeId} — weight{' '}
                        {v.weight}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">Replacement Validator NodeID (CB58 or 20-byte hex)</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={replaceNewNodeId}
                    onChange={(e) => setReplaceNewNodeId(e.target.value)}
                  />
                </label>

                <label className="field">
                  <span className="field-label">Replacement Weight (uint64)</span>
                  <input
                    type="text"
                    className="input input--mono"
                    value={replaceNewWeight}
                    onChange={(e) => setReplaceNewWeight(e.target.value)}
                  />
                </label>

                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={handleGenerateThreeOrders}
                  >
                    Generate 3 Replacement Orders
                  </button>
                </div>
              </div>

              <div style={{ marginTop: '10px' }}>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={replaceNewVerified}
                    onChange={(e) => setReplaceNewVerified(e.target.checked)}
                  />
                  <span>
                    Operator confirms replacement node is bootstrapped, synced, and visible to active peers
                  </span>
                </label>
              </div>
            </div>

            {/* Plan selector tabs */}
            {comparisonReport && (
              <div className="plan-tabs" role="tablist" aria-label="Evaluated plans">
                {comparisonReport.evaluations.map((ev) => {
                  const isActive = activeEvaluation?.plan.id === ev.plan.id;
                  return (
                    <button
                      key={ev.plan.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`plan-tab ${isActive ? 'plan-tab--active' : ''}`}
                      onClick={() => setSelectedPlanId(ev.plan.id)}
                    >
                      <span>{ev.plan.name}</span>
                      <span className={verdictPillClass(ev.overallVerdict)}>{ev.overallVerdict}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Step Editor for Selected Plan */}
            {activeEvaluation && (
              <div>
                <div className="step-editor-list">
                  {activeEvaluation.plan.steps.length === 0 ? (
                    <div className="empty-state">
                      This custom plan has no steps yet. Use the controls below to append sequential
                      operations.
                    </div>
                  ) : (
                    activeEvaluation.plan.steps.map((step, idx) => (
                      <div key={step.id} className="step-editor-row">
                        <div>
                          <span className="mono" style={{ marginRight: '10px' }}>
                            #{idx + 1}
                          </span>
                          <strong>{step.kind}</strong>{' '}
                          <span className="mono">
                            {step.kind === 'INITIATE_ADD' && `${step.nodeId} (+${step.weight})`}
                            {(step.kind === 'COMPLETE_ADD' ||
                              step.kind === 'FAIL_ADD' ||
                              step.kind === 'INITIATE_REMOVE' ||
                              step.kind === 'COMPLETE_REMOVE' ||
                              step.kind === 'STOP_NODE') &&
                              step.targetNodeId}
                            {step.kind === 'UPDATE_WEIGHT' && `${step.targetNodeId} → ${step.newWeight}`}
                            {step.kind === 'WAIT' && `${step.durationSeconds}s`}
                          </span>
                        </div>
                        <div className="btn-row">
                          <button
                            type="button"
                            className="btn btn--sm"
                            disabled={idx === 0}
                            onClick={() => handleMoveStep(idx, -1)}
                            aria-label={`Move step ${idx + 1} up`}
                          >
                            Up
                          </button>
                          <button
                            type="button"
                            className="btn btn--sm"
                            disabled={idx === activeEvaluation.plan.steps.length - 1}
                            onClick={() => handleMoveStep(idx, 1)}
                            aria-label={`Move step ${idx + 1} down`}
                          >
                            Down
                          </button>
                          <button
                            type="button"
                            className="btn btn--sm"
                            onClick={() => handleRemoveStep(idx)}
                            aria-label={`Remove step ${idx + 1}`}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* Append step bar */}
                <div className="control-grid" style={{ marginTop: '14px' }}>
                  <label className="field">
                    <span className="field-label">Append Operation Kind</span>
                    <select
                      className="select"
                      value={newStepKind}
                      onChange={(e) => setNewStepKind(e.target.value as PlanStep['kind'])}
                    >
                      <option value="INITIATE_ADD">INITIATE_ADD (initiateValidatorRegistration)</option>
                      <option value="COMPLETE_ADD">COMPLETE_ADD (completeValidatorRegistration)</option>
                      <option value="FAIL_ADD">FAIL_ADD (completeValidatorRemoval on failed add)</option>
                      <option value="INITIATE_REMOVE">INITIATE_REMOVE (initiateValidatorRemoval)</option>
                      <option value="COMPLETE_REMOVE">COMPLETE_REMOVE (completeValidatorRemoval)</option>
                      <option value="UPDATE_WEIGHT">UPDATE_WEIGHT (initiateValidatorWeightUpdate)</option>
                      <option value="WAIT">WAIT (Advance Clock / Churn Window)</option>
                      <option value="STOP_NODE">STOP_NODE (Maintenance / Power Off Check)</option>
                    </select>
                  </label>

                  {newStepKind !== 'WAIT' && (
                    <label className="field">
                      <span className="field-label">Target / New NodeID</span>
                      <input
                        type="text"
                        className="input input--mono"
                        value={newStepNodeId}
                        onChange={(e) => setNewStepNodeId(e.target.value)}
                      />
                    </label>
                  )}

                  {(newStepKind === 'INITIATE_ADD' || newStepKind === 'UPDATE_WEIGHT') && (
                    <label className="field">
                      <span className="field-label">Weight (uint64 decimal)</span>
                      <input
                        type="text"
                        className="input input--mono"
                        value={newStepWeight}
                        onChange={(e) => setNewStepWeight(e.target.value)}
                      />
                    </label>
                  )}

                  {newStepKind === 'WAIT' && (
                    <label className="field">
                      <span className="field-label">Wait Seconds</span>
                      <input
                        type="number"
                        min={0}
                        className="input input--mono"
                        value={newStepWaitSec}
                        onChange={(e) => setNewStepWaitSec(e.target.value)}
                      />
                    </label>
                  )}

                  <div className="btn-row">
                    <button type="button" className="btn" onClick={handleAppendStepToActivePlan}>
                      + Append Step
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
        )}

        {/* STAGE 03: STEP-BY-STEP SIMULATION */}
        {activeSnapshot && activeEvaluation && (
          <section className="panel" aria-labelledby="stage-sim-heading">
            <div className="panel-header">
              <div>
                <h2 id="stage-sim-heading" className="panel-step-title">
                  <span className="step-number">03</span>
                  Sequential Simulation: {activeEvaluation.plan.name}
                </h2>
                <p className="panel-caption">
                  {activeEvaluation.plan.summary ||
                    'Step-by-step evaluation of ValidatorManager churn limits, base weight transitions, and operational readiness.'}
                </p>
              </div>
              <div className="btn-row">
                <span className={verdictPillClass(activeEvaluation.overallVerdict)}>
                  Contract: {activeEvaluation.overallVerdict}
                </span>
                <span className={operationalPillClass(activeEvaluation.operationalStatus)}>
                  {operationalLabel(activeEvaluation.operationalStatus)}
                </span>
              </div>
            </div>

            <div className="callout callout--neutral">
              <strong>Operational Context (Official Avalanche L1 Guidance):</strong> Maintaining{' '}
              <code>&gt;=80%</code> connected active validator weight is reported strictly as Avalanche&apos;s
              operational recommendation for healthy block finality (<code>upgrade/considerations</code>), not
              an unconditional consensus liveness guarantee. Even when contract churn passes, shutting down an
              old node before P-Chain removal and peer connectivity handoff can halt block production (
              <code>AvalancheGo #2846</code>).
            </div>

            {activeEvaluation.steps.length === 0 ? (
              <div className="empty-state">Add at least one step to run the sequential simulator.</div>
            ) : (
              <div className="timeline">
                {activeEvaluation.steps.map((s) => {
                  const cardMod =
                    s.verdict === 'FAIL'
                      ? 'timeline-card--fail'
                      : s.verdict === 'UNKNOWN'
                        ? 'timeline-card--unknown'
                        : '';
                  const usedNum = Number(s.metrics?.churnUsedAfter ?? '0');
                  const maxNum = Number(s.metrics?.maxAllowedChurn ?? '0');
                  const ratio = maxNum > 0 ? Math.min(1, usedNum / maxNum) : usedNum > 0 ? 1 : 0;
                  const isOverBudget = usedNum > maxNum;

                  return (
                    <article key={s.step.id} className={`timeline-card ${cardMod}`}>
                      <div className="timeline-top">
                        <div className="timeline-title">
                          <span className="mono" style={{ marginRight: '8px' }}>
                            Step {s.stepIndex + 1}
                          </span>
                          {s.title}
                        </div>
                        <div className="btn-row">
                          <span className="mono">
                            T={s.timestamp} (+{s.timestamp - activeSnapshot.provenance.evaluatedTimestamp}s)
                          </span>
                          <span className="pill pill--sample mono">{s.code}</span>
                          <span className={verdictPillClass(s.verdict)}>{s.verdict}</span>
                        </div>
                      </div>

                      <p className="timeline-explanation">{s.explanation}</p>

                      {s.metrics && (
                        <div className="timeline-metrics">
                          <div>
                            <div className="metric-label">
                              Window Base Weight {s.metrics.windowResetOccurred ? '(Reset)' : ''}
                            </div>
                            <div className="mono">{s.metrics.effectiveBaseWeight}</div>
                          </div>

                          <div>
                            <div className="metric-label">Churn Used / Period Limit</div>
                            <div className="mono">
                              {s.metrics.churnUsedAfter} / {s.metrics.maxAllowedChurn} (rem:{' '}
                              {s.metrics.remainingChurnBudget})
                            </div>
                            <div className="budget-meter" aria-hidden="true">
                              <div
                                className={`budget-meter-fill ${isOverBudget ? 'budget-meter-fill--over' : ''}`}
                                style={{ transform: `scaleX(${ratio})` }}
                              />
                            </div>
                          </div>

                          <div>
                            <div className="metric-label">Contract Total Weight</div>
                            <div className="mono">
                              {s.metrics.contractTotalWeightBefore} → {s.metrics.contractTotalWeightAfter}
                            </div>
                          </div>

                          <div>
                            <div className="metric-label">P-Chain Active Weight</div>
                            <div className="mono">
                              {s.metrics.pChainActiveWeightBefore} → {s.metrics.pChainActiveWeightAfter}
                            </div>
                          </div>
                        </div>
                      )}

                      {s.operational.headlines.length > 0 && (
                        <div style={{ marginTop: '10px', fontSize: '0.84rem', color: 'var(--ink-secondary)' }}>
                          <strong>Operational Check:</strong> {s.operational.headlines.join(' ')}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* STAGE 04: SEQUENCE COMPARISON & EXPORT */}
        {comparisonReport && (
          <section className="panel" aria-labelledby="stage-compare-heading">
            <div className="panel-header">
              <div>
                <h2 id="stage-compare-heading" className="panel-step-title">
                  <span className="step-number">04</span>
                  Sequence Comparison &amp; Diagnostic Report Export
                </h2>
                <p className="panel-caption">{comparisonReport.comparisonSummary}</p>
              </div>
            </div>

            <div className="table-wrap" style={{ marginBottom: '18px' }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Plan Sequence</th>
                    <th>Contract Verdict</th>
                    <th>Operational Advisory</th>
                    <th>Blocking Step / Key Outcome</th>
                    <th>Final Weight (Contract / P-Chain)</th>
                    <th>Elapsed Wait</th>
                  </tr>
                </thead>
                <tbody>
                  {comparisonReport.evaluations.map((ev) => {
                    const isSelected = activeEvaluation?.plan.id === ev.plan.id;
                    const failedStep =
                      ev.failedAtStepIndex !== null ? ev.steps.find(s => s.stepIndex === ev.failedAtStepIndex) : null;
                    return (
                      <tr
                        key={ev.plan.id}
                        className={`row-selectable ${isSelected ? 'row-selected' : ''}`}
                        onClick={() => setSelectedPlanId(ev.plan.id)}
                      >
                        <td>
                          <strong>{ev.plan.name}</strong>
                        </td>
                        <td>
                          <span className={verdictPillClass(ev.overallVerdict)}>
                            {ev.overallVerdict}
                          </span>
                          {ev.conditionalModelVerdict !== undefined && <div className="muted">Model only: {ev.conditionalModelVerdict}</div>}
                        </td>
                        <td>
                          <span className={operationalPillClass(ev.operationalStatus)}>
                            {operationalLabel(ev.operationalStatus)}
                          </span>
                        </td>
                        <td>
                          {failedStep ? (
                            <span>
                              Step {failedStep.stepIndex + 1}: <code>{failedStep.code}</code> (
                              {failedStep.metrics
                                ? `${failedStep.metrics.churnUsedAfter} / ${failedStep.metrics.maxAllowedChurn} churn`
                                : failedStep.title}
                              )
                            </span>
                          ) : ev.overallVerdict === 'UNKNOWN' ? (
                            <span>Indeterminate (missing/stale verified contract inputs)</span>
                          ) : (
                            <span>All {ev.steps.length} steps pass contract churn rules</span>
                          )}
                        </td>
                        <td className="mono">
                          {ev.finalMetrics.contractTotalWeight ?? 'UNKNOWN'} /{' '}
                          {ev.finalMetrics.pChainActiveWeight}
                        </td>
                        <td className="mono">{formatDurationHuman(ev.finalMetrics.totalElapsedSeconds)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Export Controls */}
            <div className="btn-row" style={{ justifyContent: 'space-between' }}>
              <div className="btn-row">
                <button
                  type="button"
                  className={`btn btn--sm ${reportFormat === 'markdown' ? 'btn--primary' : ''}`}
                  onClick={() => setReportFormat('markdown')}
                >
                  Preview Markdown
                </button>
                <button
                  type="button"
                  className={`btn btn--sm ${reportFormat === 'json' ? 'btn--primary' : ''}`}
                  onClick={() => setReportFormat('json')}
                >
                  Preview JSON
                </button>
              </div>

              <div className="btn-row">
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => handleCopyReport('markdown')}
                >
                  Copy Markdown
                </button>
                <button type="button" className="btn btn--sm" onClick={() => handleCopyReport('json')}>
                  Copy JSON
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => handleDownloadReport('markdown')}
                >
                  Download .md
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => handleDownloadReport('json')}
                >
                  Download .json
                </button>
              </div>
            </div>

            {copyFeedback && (
              <div className="callout callout--neutral" role="status" style={{ marginTop: '10px' }}>
                {copyFeedback}
              </div>
            )}

            <pre className="report-box" aria-label="Diagnostic report preview">
              {renderedReportText}
            </pre>
          </section>
        )}
      </main>
    </div>
  );
}
