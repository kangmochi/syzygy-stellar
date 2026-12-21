import type {
  CheckOptions,
  CheckReport,
  CoveragePriority,
  FunctionCoverageRow,
  ScanReport,
  TestAnalysisReport,
  TestMatchStatus,
  TestReference,
} from '../types.js';

const COVERED_STATUSES: ReadonlySet<TestMatchStatus> = new Set([
  'COVERED_RUNTIME',
  'COVERED_STATIC_AST',
]);

function isCovered(status: TestMatchStatus): boolean {
  return COVERED_STATUSES.has(status);
}

function resolveStatus(
  functionName: string,
  analysis: TestAnalysisReport,
): { status: TestMatchStatus; testReferences: TestReference[] } {
  const runtimeRefs = analysis.coveredByRuntime[functionName];
  if (runtimeRefs !== undefined && runtimeRefs.length > 0) {
    return { status: 'COVERED_RUNTIME', testReferences: runtimeRefs };
  }
  const staticRefs = analysis.coveredByStaticAst[functionName];
  if (staticRefs !== undefined && staticRefs.length > 0) {
    return { status: 'COVERED_STATIC_AST', testReferences: staticRefs };
  }
  return { status: 'UNTESTED', testReferences: [] };
}

function computePriority(trafficSharePct: number, status: TestMatchStatus): CoveragePriority {
  if (isCovered(status)) return 'LOW';
  if (trafficSharePct >= 25) return 'CRITICAL';
  if (trafficSharePct >= 10) return 'HIGH';
  if (trafficSharePct > 0) return 'MEDIUM';
  return 'IDLE';
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Joins a live-traffic ScanReport with a TestAnalysisReport and evaluates the
 * CI coverage gate. Pure function: no I/O, no network, fully deterministic
 * (except for `generatedAt`).
 */
export function computeCoverageCheck(
  scan: ScanReport,
  analysis: TestAnalysisReport,
  options: CheckOptions,
): CheckReport {
  const warnings: string[] = [...scan.warnings, ...analysis.warnings];
  const dynamicCallWarnings = [...analysis.dynamicCalls];

  if (dynamicCallWarnings.length > 0) {
    warnings.push(
      `Detected ${dynamicCallWarnings.length} dynamic call expression(s) that cannot be statically confirmed; record them via RuntimeCoverageRecorder.`,
    );
  }

  const specFunctions = new Set(scan.spec.functions.map((f) => f.name));
  const totalCalls = scan.observedFunctions.reduce((sum, fn) => sum + fn.observedCalls, 0);
  const rows: FunctionCoverageRow[] = [];

  for (const observed of scan.observedFunctions) {
    const trafficSharePct =
      totalCalls > 0 ? round1((observed.observedCalls / totalCalls) * 100) : 0;
    const { status, testReferences } = resolveStatus(observed.name, analysis);
    rows.push({
      functionName: observed.name,
      inSpec: specFunctions.has(observed.name),
      observedCalls: observed.observedCalls,
      directCalls: observed.directCalls,
      subCalls: observed.subCalls,
      trafficSharePct,
      status,
      priority: computePriority(trafficSharePct, status),
      testReferences,
      sampleTxs: observed.sampleTxs ?? [],
    });
  }

  // Untested first (descending by observedCalls), then covered (descending).
  rows.sort((a, b) => {
    const aRank = isCovered(a.status) ? 1 : 0;
    const bRank = isCovered(b.status) ? 1 : 0;
    if (aRank !== bRank) return aRank - bRank;
    return b.observedCalls - a.observedCalls || a.functionName.localeCompare(b.functionName);
  });

  const totalObserved = rows.length;
  const coveredRows = rows.filter((r) => isCovered(r.status));
  const coveredCount = coveredRows.length;
  const untestedCount = rows.filter((r) => r.status === 'UNTESTED').length;
  const unknownDynamicCount = rows.filter((r) => r.status === 'UNKNOWN_DYNAMIC').length;

  const observedFunctionCoveragePct =
    totalObserved > 0 ? (coveredCount / totalObserved) * 100 : 100;

  const coveredCalls = coveredRows.reduce((sum, r) => sum + r.observedCalls, 0);
  const weightedTrafficCoveragePct = totalCalls > 0 ? (coveredCalls / totalCalls) * 100 : 100;

  const failReasons: string[] = [];

  if (options.failOn === 'untested') {
    const untested = rows.filter((r) => r.status === 'UNTESTED');
    if (untested.length > 0) {
      failReasons.push(
        `${untested.length} observed function(s) are UNTESTED: ` +
          untested.map((r) => r.functionName).join(', '),
      );
    }
  } else if (options.failOn === 'untested-runtime') {
    const notRuntime = rows.filter((r) => r.status !== 'COVERED_RUNTIME');
    if (notRuntime.length > 0) {
      failReasons.push(
        `${notRuntime.length} observed function(s) lack runtime-confirmed coverage: ` +
          notRuntime.map((r) => `${r.functionName} (${r.status})`).join(', '),
      );
    }
  }

  if (
    options.minCoveragePct !== undefined &&
    observedFunctionCoveragePct < options.minCoveragePct
  ) {
    failReasons.push(
      `Observed function coverage ${observedFunctionCoveragePct.toFixed(1)}% ` +
        `is below the required ${options.minCoveragePct}%.`,
    );
  }

  const ciPassed = failReasons.length === 0;

  return {
    schemaVersion: '1.0.0',
    tool: 'syzygy',
    generatedAt: new Date().toISOString(),
    network: scan.network,
    contractId: scan.contractId,
    rpcEndpointUsed: scan.rpcEndpointUsed,
    discoveryMethod: scan.discoveryMethod,
    coverageStatus: scan.coverageStatus,
    diagnosticEventsAvailable: scan.diagnosticEventsAvailable,
    summary: {
      totalSpecFunctions: scan.spec.functions.length,
      totalObservedFunctions: totalObserved,
      coveredObservedFunctions: coveredCount,
      untestedObservedFunctions: untestedCount,
      unknownDynamicFunctions: unknownDynamicCount,
      unobservedSpecFunctions: scan.unobservedSpecFunctions.length,
      observedFunctionCoveragePct: round1(observedFunctionCoveragePct),
      weightedTrafficCoveragePct: round1(weightedTrafficCoveragePct),
    },
    rows,
    unobservedSpecFunctions: [...scan.unobservedSpecFunctions],
    dynamicCallWarnings,
    warnings,
    ciPassed,
    exitCode: ciPassed ? 0 : 1,
    failReasons,
  };
}
