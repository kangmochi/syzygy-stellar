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

function getOwnRefs(
  map: Record<string, TestReference[]>,
  functionName: string,
): TestReference[] | undefined {
  if (!Object.hasOwn(map, functionName)) return undefined;
  const value = map[functionName];
  return Array.isArray(value) ? value : undefined;
}

function resolveStatus(
  functionName: string,
  analysis: TestAnalysisReport,
): { status: TestMatchStatus; testReferences: TestReference[] } {
  const runtimeRefs = getOwnRefs(analysis.coveredByRuntime, functionName);
  if (runtimeRefs !== undefined && runtimeRefs.length > 0) {
    return { status: 'COVERED_RUNTIME', testReferences: runtimeRefs };
  }
  const staticRefs = getOwnRefs(analysis.coveredByStaticAst, functionName);
  if (staticRefs !== undefined && staticRefs.length > 0) {
    return { status: 'COVERED_STATIC_AST', testReferences: staticRefs };
  }
  if (analysis.dynamicCalls.length > 0) {
    return { status: 'UNKNOWN_DYNAMIC', testReferences: [] };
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
 * CI coverage gate. Fails closed when zero functions/transactions were observed
 * unless `options.allowEmpty` is explicitly set to `true`.
 */
export function computeCoverageCheck(
  scan: ScanReport,
  analysis: TestAnalysisReport,
  options: CheckOptions,
): CheckReport {
  if (
    options.minCoveragePct !== undefined &&
    (!Number.isFinite(options.minCoveragePct) ||
      options.minCoveragePct < 0 ||
      options.minCoveragePct > 100)
  ) {
    throw new RangeError(
      `Invalid minCoveragePct (${String(options.minCoveragePct)}): expected a finite number between 0 and 100.`,
    );
  }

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

  // Uncovered first (descending by observedCalls), then covered (descending).
  rows.sort((a, b) => {
    const aRank = isCovered(a.status) ? 1 : 0;
    const bRank = isCovered(b.status) ? 1 : 0;
    if (aRank !== bRank) return aRank - bRank;
    return b.observedCalls - a.observedCalls || a.functionName.localeCompare(b.functionName);
  });

  const totalObserved = rows.length;
  const coveredRows = rows.filter((r) => isCovered(r.status));
  const coveredCount = coveredRows.length;
  const untestedRows = rows.filter((r) => r.status === 'UNTESTED');
  const unknownDynamicRows = rows.filter((r) => r.status === 'UNKNOWN_DYNAMIC');

  // Never report 100% coverage when zero functions/calls were observed.
  const observedFunctionCoveragePct =
    totalObserved > 0 ? (coveredCount / totalObserved) * 100 : 0;

  const coveredCalls = coveredRows.reduce((sum, r) => sum + r.observedCalls, 0);
  const weightedTrafficCoveragePct = totalCalls > 0 ? (coveredCalls / totalCalls) * 100 : 0;

  const failReasons: string[] = [];

  // Fail closed on empty scans unless explicitly permitted via allowEmpty
  if (totalObserved === 0 && options.failOn !== 'none' && !options.allowEmpty) {
    failReasons.push(
      `No contract function calls were observed (transactionsInspected=${scan.transactionsInspected}); refusing to pass an empty scan (pass --allow-empty to override).`,
    );
  }

  if (options.failOn === 'untested') {
    if (untestedRows.length > 0) {
      failReasons.push(
        `${untestedRows.length} observed function(s) are UNTESTED: ` +
          untestedRows.map((r) => r.functionName).join(', '),
      );
    }
    if (unknownDynamicRows.length > 0) {
      failReasons.push(
        `${unknownDynamicRows.length} observed function(s) could not be statically verified due to dynamic calls (UNKNOWN_DYNAMIC — pass --manifest): ` +
          unknownDynamicRows.map((r) => r.functionName).join(', '),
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
      untestedObservedFunctions: untestedRows.length,
      unknownDynamicFunctions: unknownDynamicRows.length,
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
