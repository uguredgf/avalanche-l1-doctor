import { PlanComparisonReport, PlanEvaluation } from './types';

export function exportComparisonToJson(report: PlanComparisonReport): string {
  return JSON.stringify(report, null, 2);
}

function formatVerdictBadge(verdict: string): string {
  if (verdict === 'PASS') return 'PASS (Modeled Contract Rules Satisfied; not operational authorization)';
  if (verdict === 'FAIL') return 'FAIL (Rejected / Unsafe)';
  return 'UNKNOWN (Indeterminate / Missing Verified Data)';
}

function renderPlanMarkdown(ev: PlanEvaluation): string {
  const lines: string[] = [];
  lines.push(`### ${ev.plan.name}`);
  if (ev.plan.summary) {
    lines.push(`> ${ev.plan.summary}`);
  }
  lines.push('');
  lines.push(`- **Contract Verdict:** \`${formatVerdictBadge(ev.overallVerdict)}\``);
  lines.push(`- **Operational Advisory:** \`${ev.operationalStatus}\``);
  if (ev.conditionalModelVerdict !== undefined) lines.push(`- **Conditional model only (assuming pinned ACP-99 v2 implementation):** ${ev.conditionalModelVerdict}. Not a verified live result.`);
  lines.push(
    `- **Weight Trajectory:** Contract \`${ev.initialMetrics.contractTotalWeight ?? 'unknown'}\` → \`${ev.finalMetrics.contractTotalWeight ?? 'unknown'}\` | P-Chain Active \`${ev.initialMetrics.pChainActiveWeight}\` → \`${ev.finalMetrics.pChainActiveWeight}\``
  );
  lines.push(`- **Simulated Elapsed Time:** \`${ev.finalMetrics.totalElapsedSeconds}s\``);
  lines.push('');
  lines.push('| # | Timestamp | Step | Verdict | Code | Churn Used / Limit | Base Weight | Contract → P-Chain Weight |');
  lines.push('|---|-----------|------|---------|------|--------------------|-------------|---------------------------|');

  for (const s of ev.steps) {
    const churnCell = s.metrics ? `${s.metrics.churnUsedAfter} / ${s.metrics.maxAllowedChurn}` : 'n/a';
    const baseCell = s.metrics
      ? `${s.metrics.effectiveBaseWeight}${s.metrics.windowResetOccurred ? ' (reset)' : ''}`
      : 'n/a';
    const weightCell = s.metrics
      ? `${s.metrics.contractTotalWeightAfter} / ${s.metrics.pChainActiveWeightAfter}`
      : 'n/a';
    lines.push(
      `| ${s.stepIndex + 1} | \`${s.timestamp}\` | ${s.title} | **${s.verdict}** | \`${s.code}\` | \`${churnCell}\` | \`${baseCell}\` | \`${weightCell}\` |`
    );
  }
  lines.push('');
  for (const s of ev.steps) {
    lines.push(`- **Step ${s.stepIndex + 1} (${s.verdict}):** ${s.explanation}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function exportComparisonToMarkdown(report: PlanComparisonReport): string {
  const { snapshot } = report;
  const p = snapshot.provenance;
  const lines: string[] = [];

  lines.push('# Avalanche L1 Doctor — Preflight Simulation Report');
  lines.push('');
  lines.push(`- **Generated At:** \`${report.generatedAtIso}\``);
  lines.push(`- **Data Mode:** \`${p.mode}\`${p.fixtureTitle ? ` (${p.fixtureTitle})` : ''}`);
  lines.push(`- **Network / Subnet ID:** \`${p.network}\` / \`${p.subnetId}\``);
  if (p.blockchainName) lines.push(`- **L1 Blockchain:** \`${p.blockchainName}\``);
  lines.push(
    `- **ValidatorManager:** \`${p.validatorManagerAddress ?? 'unavailable'}\` (\`${p.contractSupport}\`, initialized: \`${String(p.isValidatorSetInitialized ?? 'unknown')}\`)`
  );
  lines.push(
    `- **Heights & Timestamps:** P-Chain Height \`${p.pChainHeight ?? 'n/a'}\` | EVM Block \`${p.evmBlockNumber ?? 'n/a'}\` | Evaluated Clock \`${p.evaluatedTimestamp}\` | Stale: \`${p.isStale}\``
  );
  if (snapshot.churn) {
    lines.push(
      `- **Churn Tracker Snapshot:** Period \`${snapshot.churn.churnPeriodSeconds}s\`, Max Churn \`${snapshot.churn.maximumChurnPercentage}%\`, Initial Weight \`${snapshot.churn.initialWeight}\`, Total Weight \`${snapshot.churn.totalWeight}\`, Used \`${snapshot.churn.churnAmount}\`, Window Start \`${snapshot.churn.startTime}\``
    );
  } else {
    lines.push('- **Churn Tracker Snapshot:** `UNAVAILABLE (UNKNOWN)`');
  }

  if (p.missingFields.length > 0) {
    lines.push(`- **Missing / Unverified Fields:** ${p.missingFields.join('; ')}`);
  }
  if (p.indeterminateReasons.length > 0) {
    lines.push(`- **Indeterminate Reasons:** ${p.indeterminateReasons.join('; ')}`);
  }
  lines.push('');
  lines.push('## Executive Summary');
  lines.push('');
  lines.push(report.comparisonSummary);
  lines.push('');
  lines.push(
    '> **Operational Note:** Maintaining >=80% connected active validator weight is reported strictly per official Avalanche L1 operational guidance (`upgrade/considerations`) for healthy finality, and does not constitute an unconditional consensus liveness guarantee. Always verify peer connectivity and P-Chain removal completion before shutting down an old validator node (see AvalancheGo issue #2846).'
  );
  lines.push('');
  lines.push('## Sequence Comparison Matrix');
  lines.push('');
  lines.push('| Plan | Contract Verdict | Operational Advisory | Failed Step | Final Contract Weight | Simulated Time |');
  lines.push('|------|------------------|----------------------|-------------|-----------------------|----------------|');
  for (const ev of report.evaluations) {
    const failedLabel = ev.failedAtStepIndex !== null ? `Step ${ev.failedAtStepIndex + 1}` : '—';
    lines.push(
      `| ${ev.plan.name} | **${ev.overallVerdict}** | \`${ev.operationalStatus}\` | ${failedLabel} | \`${ev.finalMetrics.contractTotalWeight ?? 'unknown'}\` | \`${ev.finalMetrics.totalElapsedSeconds}s\` |`
    );
  }
  lines.push('');
  lines.push('## Detailed Step-by-Step Evaluations');
  lines.push('');
  for (const ev of report.evaluations) {
    lines.push(renderPlanMarkdown(ev));
  }

  return lines.join('\n');
}
