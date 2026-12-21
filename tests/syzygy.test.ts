import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RuntimeCoverageRecorder,
  readRuntimeManifest,
} from '../src/analyzer/runtimeManifest.js';
import { analyzeTests } from '../src/analyzer/astScanner.js';
import { computeCoverageCheck } from '../src/diff/engine.js';
import { formatCheckReport } from '../src/diff/formatters.js';
import type {
  CheckOptions,
  ScanReport,
  TestAnalysisReport,
} from '../src/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'syzygy-test-'));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function writeTestFile(name: string, content: string): Promise<string> {
  const dir = join(workDir, 'tests');
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, content, 'utf8');
  return dir;
}

function makeScanReport(overrides: Partial<ScanReport> = {}): ScanReport {
  const contractId = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSCW';
  return {
    schemaVersion: '1.0.0',
    tool: 'syzygy',
    generatedAt: '2026-12-21T00:00:00.000Z',
    network: 'testnet',
    contractId,
    rpcEndpointUsed: 'https://soroban-testnet.stellar.org',
    rpcHealth: {
      endpoint: 'https://soroban-testnet.stellar.org',
      status: 'healthy',
      latestLedger: 100_000,
      oldestLedger: 90_000,
      ledgerRetentionWindow: 10_001,
      latencyMs: 42,
    },
    window: {
      startLedger: 90_000,
      endLedger: 100_000,
      ledgersScanned: 10_001,
    },
    discoveryMethod: 'event-anchored',
    coverageStatus: 'PARTIAL_EVENT_ANCHORED',
    diagnosticEventsAvailable: true,
    spec: {
      contractId,
      network: 'testnet',
      status: 'LOADED',
      specBytes: 1024,
      functions: [
        { name: 'swap', inputs: [], outputs: [] },
        { name: 'deposit', inputs: [], outputs: [] },
        { name: 'withdraw', inputs: [], outputs: [] },
      ],
      events: [{ name: 'swap_event', prefixTopics: ['swap'], params: [] }],
    },
    transactionsInspected: 20,
    eventsInspected: 40,
    observedFunctions: [
      {
        name: 'swap',
        observedCalls: 100,
        directCalls: 80,
        subCalls: 20,
        sampleTxs: [
          {
            txHash: 'tx-swap-1',
            ledger: 99_999,
            callKind: 'direct',
            explorerUrl: 'https://stellar.expert/explorer/testnet/tx/tx-swap-1',
          },
        ],
      },
      {
        name: 'deposit',
        observedCalls: 30,
        directCalls: 30,
        subCalls: 0,
        sampleTxs: [
          {
            txHash: 'tx-deposit-1',
            ledger: 99_998,
            callKind: 'direct',
            explorerUrl: 'https://stellar.expert/explorer/testnet/tx/tx-deposit-1',
          },
        ],
      },
      {
        name: 'withdraw',
        observedCalls: 70,
        directCalls: 50,
        subCalls: 20,
        sampleTxs: [
          {
            txHash: 'tx-withdraw-1',
            ledger: 99_997,
            callKind: 'direct',
            explorerUrl: 'https://stellar.expert/explorer/testnet/tx/tx-withdraw-1',
          },
        ],
      },
    ],
    unobservedSpecFunctions: [],
    observedEvents: [],
    warnings: [],
    ...overrides,
  };
}

function makeAnalysis(overrides: Partial<TestAnalysisReport> = {}): TestAnalysisReport {
  return {
    filesScanned: 0,
    coveredByRuntime: {},
    coveredByStaticAst: {},
    dynamicCalls: [],
    warnings: [],
    ...overrides,
  };
}

// eslint-disable-next-line no-control-regex
const STRIP_ANSI = /\x1b\[[0-9;]*m/g;
function stripAnsi(s: string): string {
  return s.replace(STRIP_ANSI, '');
}

// ---------------------------------------------------------------------------
// Runtime manifest: write / read round-trip
// ---------------------------------------------------------------------------

describe('RuntimeCoverageRecorder + readRuntimeManifest', () => {
  it('round-trips recorded entries through writeManifest/readRuntimeManifest', async () => {
    const manifestPath = join(workDir, 'manifest.json');
    const recorder = new RuntimeCoverageRecorder();
    recorder.record('swap', {
      contractId: 'CABC',
      testFile: 'tests/swap.test.ts',
      testName: 'swaps tokens',
      line: 42,
    });
    recorder.record('deposit', {
      contractId: 'CABC',
      testFile: 'tests/deposit.test.ts',
      testName: 'deposits tokens',
    });
    await recorder.writeManifest(manifestPath);

    const raw = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      schemaVersion: string;
      generatedAt: string;
      entries: unknown[];
    };
    expect(raw.schemaVersion).toBe('1.0.0');
    expect(typeof raw.generatedAt).toBe('string');
    expect(raw.entries).toHaveLength(2);

    const map = await readRuntimeManifest(manifestPath);
    expect(Object.keys(map).sort()).toEqual(['deposit', 'swap']);
    expect(map['swap']).toHaveLength(1);
    expect(map['swap']![0]).toMatchObject({
      filePath: 'tests/swap.test.ts',
      line: 42,
      matchType: 'runtime-manifest',
      snippet: 'swaps tokens',
    });
    expect(map['deposit']![0]!.line).toBe(1);
  });

  it('filters entries by contractId when provided', async () => {
    const manifestPath = join(workDir, 'manifest.json');
    const recorder = new RuntimeCoverageRecorder();
    recorder.record('swap', { contractId: 'C-ONE', testFile: 'a.test.ts', testName: 't1' });
    recorder.record('swap', { contractId: 'C-TWO', testFile: 'b.test.ts', testName: 't2' });
    recorder.record('deposit', { testFile: 'c.test.ts', testName: 't3' });
    await recorder.writeManifest(manifestPath);

    const filtered = await readRuntimeManifest(manifestPath, 'C-ONE');
    expect(filtered['swap']).toHaveLength(1);
    expect(filtered['swap']![0]!.filePath).toBe('a.test.ts');
    expect(filtered['deposit']).toHaveLength(1);

    const unfiltered = await readRuntimeManifest(manifestPath);
    expect(unfiltered['swap']).toHaveLength(2);
  });

  it('rejects an unsupported schemaVersion', async () => {
    const manifestPath = join(workDir, 'bad.json');
    await writeFile(
      manifestPath,
      JSON.stringify({ schemaVersion: '2.0.0', generatedAt: 'x', entries: [] }),
      'utf8',
    );
    await expect(readRuntimeManifest(manifestPath)).rejects.toThrow(/schemaVersion/);
  });

  it('rejects malformed JSON and missing entries array', async () => {
    const bad1 = join(workDir, 'bad1.json');
    await writeFile(bad1, 'not json{', 'utf8');
    await expect(readRuntimeManifest(bad1)).rejects.toThrow(/valid JSON/);

    const bad2 = join(workDir, 'bad2.json');
    await writeFile(bad2, JSON.stringify({ schemaVersion: '1.0.0' }), 'utf8');
    await expect(readRuntimeManifest(bad2)).rejects.toThrow(/entries/);
  });
});

// ---------------------------------------------------------------------------
// AST scanner
// ---------------------------------------------------------------------------

describe('analyzeTests (AST scanner)', () => {
  it('detects plain method calls like client.swap(...)', async () => {
    const testsDir = await writeTestFile(
      'basic.test.ts',
      `
import { describe, it, expect } from 'vitest';

describe('contract', () => {
  it('swaps', async () => {
    const client = getClient();
    await client.swap({ from: 'A', to: 'B', amount: 10 });
    expect(true).toBe(true);
  });

  it('deposits', async () => {
    await contract.deposit(100);
  });
});
`,
    );

    const report = await analyzeTests({ testsDir });
    expect(report.filesScanned).toBe(1);
    expect(report.coveredByStaticAst['swap']).toHaveLength(1);
    expect(report.coveredByStaticAst['deposit']).toHaveLength(1);
    expect(report.coveredByStaticAst['swap']![0]).toMatchObject({
      matchType: 'static-ast',
      line: 7,
    });
    expect(report.coveredByStaticAst['toBe']).toBeUndefined();
    expect(report.coveredByStaticAst['expect']).toBeUndefined();
  });

  it('detects string-literal invoke patterns', async () => {
    const testsDir = await writeTestFile(
      'invoke.test.ts',
      `
async function run() {
  await client.call('swap', { amount: 1 });
  await invoke('deposit', { amount: 2 });
  recordTestCall('withdraw');
  const args = { functionName: 'claim', other: 1 };
  await contract.invoke('set_admin', {});
}
`,
    );

    const report = await analyzeTests({ testsDir });
    for (const fn of ['swap', 'deposit', 'withdraw', 'claim', 'set_admin']) {
      expect(report.coveredByStaticAst[fn], `expected ${fn} to be detected`).toHaveLength(1);
    }
  });

  it('ignores calls inside comments', async () => {
    const testsDir = await writeTestFile(
      'comments.test.ts',
      `
// await client.swap({ amount: 1 });
/* await client.deposit(100); */
/**
 * client.withdraw(50)
 */
const x = 1; // client.claim()
`,
    );

    const report = await analyzeTests({ testsDir });
    expect(report.coveredByStaticAst['swap']).toBeUndefined();
    expect(report.coveredByStaticAst['deposit']).toBeUndefined();
    expect(report.coveredByStaticAst['withdraw']).toBeUndefined();
    expect(report.coveredByStaticAst['claim']).toBeUndefined();
    expect(Object.keys(report.coveredByStaticAst)).toHaveLength(0);
  });

  it('flags dynamic invocations in dynamicCalls and never marks them covered', async () => {
    const testsDir = await writeTestFile(
      'dynamic.test.ts',
      `
async function run(fnName: string) {
  await client[fnName]({ amount: 1 });
  await invoke(fnName, {});
  const args = { functionName: fnName };
  await client.swap({ amount: 2 });
}
`,
    );

    const report = await analyzeTests({ testsDir });
    expect(report.coveredByStaticAst['swap']).toHaveLength(1);
    expect(report.dynamicCalls).toHaveLength(3);
    expect(report.dynamicCalls.some((d) => d.expression.includes('element-access-call'))).toBe(true);
    expect(report.dynamicCalls.some((d) => d.expression.includes('dynamic-first-arg'))).toBe(true);
    expect(report.dynamicCalls.some((d) => d.expression.includes('dynamic-property-value'))).toBe(true);
    expect(report.coveredByStaticAst['fnName']).toBeUndefined();
  });

  it('recursively scans subdirectories and ignores node_modules/dist', async () => {
    const root = join(workDir, 'tests');
    await mkdir(join(root, 'unit', 'deep'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
    await mkdir(join(root, 'dist'), { recursive: true });

    await writeFile(join(root, 'a.test.ts'), 'await client.swap({});', 'utf8');
    await writeFile(join(root, 'unit', 'b.test.ts'), 'await client.deposit({});', 'utf8');
    await writeFile(join(root, 'unit', 'deep', 'c.test.mts'), 'await client.withdraw({});', 'utf8');
    await writeFile(join(root, 'node_modules', 'pkg', 'x.js'), 'await client.nope({});', 'utf8');
    await writeFile(join(root, 'dist', 'y.js'), 'await client.nope2({});', 'utf8');
    await writeFile(join(root, 'README.md'), 'await client.nope3({});', 'utf8');

    const report = await analyzeTests({ testsDir: root });
    expect(report.filesScanned).toBe(3);
    expect(report.coveredByStaticAst['swap']).toHaveLength(1);
    expect(report.coveredByStaticAst['deposit']).toHaveLength(1);
    expect(report.coveredByStaticAst['withdraw']).toHaveLength(1);
    expect(report.coveredByStaticAst['nope']).toBeUndefined();
    expect(report.coveredByStaticAst['nope2']).toBeUndefined();
    expect(report.coveredByStaticAst['nope3']).toBeUndefined();
  });

  it('warns when no runtime manifest is provided', async () => {
    const testsDir = await writeTestFile('a.test.ts', 'await client.swap({});');
    const report = await analyzeTests({ testsDir });
    expect(
      report.warnings.some((w) =>
        w.includes('Static AST analysis is heuristic; pass --manifest for runtime-confirmed CI gating.'),
      ),
    ).toBe(true);
  });

  it('merges runtime manifest with precedence over AST results', async () => {
    const testsDir = await writeTestFile(
      'a.test.ts',
      `
await client.swap({});
await client.deposit({});
`,
    );

    const manifestPath = join(workDir, 'manifest.json');
    const recorder = new RuntimeCoverageRecorder();
    recorder.record('swap', {
      contractId: 'CABC',
      testFile: 'tests/a.test.ts',
      testName: 'runtime swap test',
      line: 99,
    });
    await recorder.writeManifest(manifestPath);

    const report = await analyzeTests({ testsDir, manifestPath, contractId: 'CABC' });

    expect(report.coveredByRuntime['swap']).toHaveLength(1);
    expect(report.coveredByRuntime['swap']![0]!.line).toBe(99);
    expect(report.coveredByRuntime['swap']![0]!.matchType).toBe('runtime-manifest');
    expect(report.coveredByStaticAst['swap']).toBeUndefined();
    expect(report.coveredByRuntime['deposit']).toBeUndefined();
    expect(report.coveredByStaticAst['deposit']).toHaveLength(1);
    expect(report.warnings.filter((w) => w.includes('heuristic'))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Coverage diff engine
// ---------------------------------------------------------------------------

describe('computeCoverageCheck', () => {
  const scan = makeScanReport();

  it('marks everything UNTESTED with exit 1 under failOn: untested and no coverage', () => {
    const report = computeCoverageCheck(scan, makeAnalysis(), { failOn: 'untested' });
    expect(report.ciPassed).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.failReasons.length).toBeGreaterThan(0);
    expect(report.rows.every((r) => r.status === 'UNTESTED')).toBe(true);
    expect(report.summary.observedFunctionCoveragePct).toBe(0);
    expect(report.summary.weightedTrafficCoveragePct).toBe(0);
  });

  it('passes with exit 0 when failOn: none and no minimum is set', () => {
    const report = computeCoverageCheck(scan, makeAnalysis(), { failOn: 'none' });
    expect(report.ciPassed).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.failReasons).toHaveLength(0);
  });

  it('resolves COVERED_RUNTIME over COVERED_STATIC_AST over UNTESTED', () => {
    const analysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.test.ts', line: 1, matchType: 'runtime-manifest' }],
      },
      coveredByStaticAst: {
        swap: [{ filePath: 'a.test.ts', line: 5, matchType: 'static-ast' }],
        deposit: [{ filePath: 'b.test.ts', line: 3, matchType: 'static-ast' }],
      },
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'none' });
    const byName = Object.fromEntries(report.rows.map((r) => [r.functionName, r]));
    expect(byName['swap']!.status).toBe('COVERED_RUNTIME');
    expect(byName['swap']!.testReferences[0]!.matchType).toBe('runtime-manifest');
    expect(byName['deposit']!.status).toBe('COVERED_STATIC_AST');
    expect(byName['withdraw']!.status).toBe('UNTESTED');
  });

  it('failOn: untested passes when all functions have any coverage', () => {
    const analysis = makeAnalysis({
      coveredByStaticAst: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'static-ast' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'static-ast' }],
        withdraw: [{ filePath: 'a.ts', line: 3, matchType: 'static-ast' }],
      },
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'untested' });
    expect(report.ciPassed).toBe(true);
    expect(report.exitCode).toBe(0);
  });

  it('failOn: untested-runtime fails when coverage is only static-AST', () => {
    const analysis = makeAnalysis({
      coveredByStaticAst: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'static-ast' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'static-ast' }],
        withdraw: [{ filePath: 'a.ts', line: 3, matchType: 'static-ast' }],
      },
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'untested-runtime' });
    expect(report.ciPassed).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.failReasons[0]).toMatch(/lack runtime-confirmed coverage/);
  });

  it('failOn: untested-runtime passes only with full runtime coverage', () => {
    const analysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'runtime-manifest' }],
        withdraw: [{ filePath: 'a.ts', line: 3, matchType: 'runtime-manifest' }],
      },
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'untested-runtime' });
    expect(report.ciPassed).toBe(true);
    expect(report.exitCode).toBe(0);
  });

  it('enforces minCoveragePct against observed function coverage', () => {
    const analysis = makeAnalysis({
      coveredByStaticAst: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'static-ast' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'static-ast' }],
      },
    });

    const pass = computeCoverageCheck(scan, analysis, { failOn: 'none', minCoveragePct: 60 });
    expect(pass.ciPassed).toBe(true);

    const fail = computeCoverageCheck(scan, analysis, { failOn: 'none', minCoveragePct: 80 });
    expect(fail.ciPassed).toBe(false);
    expect(fail.exitCode).toBe(1);
    expect(fail.failReasons.some((r) => r.includes('below the required 80%'))).toBe(true);
  });

  it('computes weighted traffic coverage from observedCalls shares', () => {
    const analysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
      },
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'none' });
    expect(report.summary.totalObservedFunctions).toBe(3);
    expect(report.summary.weightedTrafficCoveragePct).toBeCloseTo(50, 5);
    expect(report.summary.observedFunctionCoveragePct).toBeCloseTo(100 / 3, 1);

    const analysis2 = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
        withdraw: [{ filePath: 'a.ts', line: 2, matchType: 'runtime-manifest' }],
      },
    });
    const report2 = computeCoverageCheck(scan, analysis2, { failOn: 'none' });
    expect(report2.summary.weightedTrafficCoveragePct).toBeCloseTo(85, 5);
  });

  it('assigns priorities by traffic share for untested functions', () => {
    const report = computeCoverageCheck(scan, makeAnalysis(), { failOn: 'none' });
    const byName = Object.fromEntries(report.rows.map((r) => [r.functionName, r]));
    expect(byName['swap']!.priority).toBe('CRITICAL');
    expect(byName['withdraw']!.priority).toBe('CRITICAL');
    expect(byName['deposit']!.priority).toBe('HIGH');

    const lowTrafficScan = makeScanReport({
      observedFunctions: [
        { name: 'dominant', observedCalls: 94, directCalls: 94, subCalls: 0, sampleTxs: [] },
        { name: 'f1', observedCalls: 5, directCalls: 5, subCalls: 0, sampleTxs: [] },
        { name: 'f2', observedCalls: 1, directCalls: 1, subCalls: 0, sampleTxs: [] },
      ],
    });
    const report2 = computeCoverageCheck(lowTrafficScan, makeAnalysis(), { failOn: 'none' });
    const byName2 = Object.fromEntries(report2.rows.map((r) => [r.functionName, r]));
    expect(byName2['f1']!.priority).toBe('MEDIUM');
    expect(byName2['f2']!.priority).toBe('MEDIUM');

    const analysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
      },
    });
    const report3 = computeCoverageCheck(scan, analysis, { failOn: 'none' });
    expect(report3.rows.find((r) => r.functionName === 'swap')!.priority).toBe('LOW');
  });

  it('sorts rows: untested first by observedCalls desc, then covered by observedCalls desc', () => {
    const analysis = makeAnalysis({
      coveredByRuntime: {
        deposit: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
      },
      coveredByStaticAst: {
        swap: [{ filePath: 'a.ts', line: 2, matchType: 'static-ast' }],
      },
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'none' });
    expect(report.rows.map((r) => r.functionName)).toEqual(['withdraw', 'swap', 'deposit']);
  });

  it('surfaces dynamic calls as warnings and preserves them in dynamicCallWarnings', () => {
    const analysis = makeAnalysis({
      dynamicCalls: [
        {
          filePath: 'a.ts',
          line: 10,
          expression: 'client[fnName] [element-access-call]: client[fnName]()',
        },
      ],
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'none' });
    expect(report.dynamicCallWarnings).toHaveLength(1);
    expect(report.dynamicCallWarnings[0]!.filePath).toBe('a.ts');
    expect(report.dynamicCallWarnings[0]!.line).toBe(10);
    expect(report.warnings.some((w) => w.includes('dynamic call expression'))).toBe(true);
  });

  it('propagates scan metadata into the report', () => {
    const report = computeCoverageCheck(scan, makeAnalysis(), { failOn: 'none' });
    expect(report.schemaVersion).toBe('1.0.0');
    expect(report.tool).toBe('syzygy');
    expect(report.network).toBe('testnet');
    expect(report.contractId).toBe(scan.contractId);
    expect(report.rpcEndpointUsed).toBe(scan.rpcEndpointUsed);
    expect(report.discoveryMethod).toBe('event-anchored');
    expect(report.coverageStatus).toBe('PARTIAL_EVENT_ANCHORED');
    expect(report.diagnosticEventsAvailable).toBe(true);
    expect(typeof report.generatedAt).toBe('string');
  });
});

// ---------------------------------------------------------------------------
// Formatters
// ---------------------------------------------------------------------------

describe('formatCheckReport', () => {
  const scan = makeScanReport();

  function makeReport(options: CheckOptions, analysis = makeAnalysis()) {
    return computeCoverageCheck(scan, analysis, options);
  }

  it('produces valid SARIF 2.1.0 with one result per UNTESTED function', () => {
    const report = makeReport({ failOn: 'untested' });
    const sarif = JSON.parse(formatCheckReport(report, 'sarif')) as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: { driver: { name: string; rules: Array<{ id: string }> } };
        results: Array<{ ruleId: string; level: string; message: { text: string } }>;
      }>;
    };

    expect(sarif.version).toBe('2.1.0');
    expect(sarif.$schema).toContain('sarif-2.1.0');
    expect(sarif.runs).toHaveLength(1);
    expect(sarif.runs[0]!.tool.driver.name).toBe('syzygy');
    expect(sarif.runs[0]!.tool.driver.rules[0]!.id).toBe('SYZYGY_UNTESTED_FUNCTION');
    expect(sarif.runs[0]!.results).toHaveLength(3);
    for (const result of sarif.runs[0]!.results) {
      expect(result.ruleId).toBe('SYZYGY_UNTESTED_FUNCTION');
      expect(['error', 'warning']).toContain(result.level);
      expect(result.message.text).toMatch(/no test coverage/);
    }
    const levels = sarif.runs[0]!.results.map((r) => r.level).sort();
    expect(levels).toEqual(['error', 'error', 'error']);
  });

  it('SARIF results are empty when everything is covered', () => {
    const analysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'runtime-manifest' }],
        withdraw: [{ filePath: 'a.ts', line: 3, matchType: 'runtime-manifest' }],
      },
    });
    const report = makeReport({ failOn: 'none' }, analysis);
    const sarif = JSON.parse(formatCheckReport(report, 'sarif')) as {
      runs: Array<{ results: unknown[] }>;
    };
    expect(sarif.runs[0]!.results).toHaveLength(0);
  });

  it('renders a table with header, metrics, rows and PASS banner', () => {
    const analysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'tests/swap.test.ts', line: 12, matchType: 'runtime-manifest' }],
        deposit: [{ filePath: 'tests/dep.test.ts', line: 4, matchType: 'runtime-manifest' }],
        withdraw: [{ filePath: 'tests/wd.test.ts', line: 7, matchType: 'runtime-manifest' }],
      },
    });
    const report = makeReport({ failOn: 'untested' }, analysis);
    const table = stripAnsi(formatCheckReport(report, 'table'));

    expect(table).toContain('Syzygy Coverage Check');
    expect(table).toContain('Contract ID:');
    expect(table).toContain(scan.contractId);
    expect(table).toContain('Network:');
    expect(table).toContain('testnet');
    expect(table).toContain('Discovery Method:');
    expect(table).toContain('Coverage Status:');
    expect(table).toContain('Observed Functions:');
    expect(table).toContain('Weighted Traffic Coverage:');
    expect(table).toContain('100.0%');
    expect(table).toContain('Function');
    expect(table).toContain('Status');
    expect(table).toContain('Priority');
    expect(table).toContain('Evidence');
    expect(table).toContain('swap');
    expect(table).toContain('COVERED_RUNTIME');
    expect(table).toContain('tests/swap.test.ts:12');
    expect(table).toContain('PASS');
    expect(table).not.toContain('FAIL');
  });

  it('renders a FAIL banner with failure reasons when gates fail', () => {
    const report = makeReport({ failOn: 'untested' });
    const table = stripAnsi(formatCheckReport(report, 'table'));
    expect(table).toContain('FAIL (exit 1)');
    expect(table).toContain('Failure Reasons:');
    expect(table).toContain('UNTESTED');
    expect(table).toContain('CRITICAL');
  });

  it('renders pretty-printed JSON round-trip', () => {
    const report = makeReport({ failOn: 'none' });
    const json = formatCheckReport(report, 'json');
    const parsed = JSON.parse(json) as typeof report;
    expect(parsed.schemaVersion).toBe('1.0.0');
    expect(parsed.tool).toBe('syzygy');
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.exitCode).toBe(0);
    expect(json.split('\n').length).toBeGreaterThan(10);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: AST scan -> diff -> formatters
// ---------------------------------------------------------------------------

describe('end-to-end: scan -> analyze -> check -> format', () => {
  it('flags a live function with no test as CRITICAL and fails the gate', async () => {
    const testsDir = await writeTestFile(
      'only-swap.test.ts',
      `
import { it } from 'vitest';
it('swaps', async () => {
  await client.swap({ amount: 1 });
});
`,
    );

    const analysis = await analyzeTests({ testsDir });
    const scan = makeScanReport();
    const report = computeCoverageCheck(scan, analysis, { failOn: 'untested' });

    expect(report.exitCode).toBe(1);
    const byName = Object.fromEntries(report.rows.map((r) => [r.functionName, r]));
    expect(byName['swap']!.status).toBe('COVERED_STATIC_AST');
    expect(byName['deposit']!.status).toBe('UNTESTED');
    expect(byName['withdraw']!.status).toBe('UNTESTED');
    expect(byName['withdraw']!.priority).toBe('CRITICAL');

    expect(report.summary.weightedTrafficCoveragePct).toBeCloseTo(50, 5);

    const sarif = JSON.parse(formatCheckReport(report, 'sarif')) as {
      runs: Array<{ results: Array<{ message: { text: string } }> }>;
    };
    expect(sarif.runs[0]!.results).toHaveLength(2);
  });

  it('runtime manifest turns the same suite into a passing runtime gate', async () => {
    const testsDir = await writeTestFile(
      'all.test.ts',
      `
await client.swap({});
await client.deposit({});
await client.withdraw({});
`,
    );

    const scan0 = makeScanReport();
    const manifestPath = join(workDir, 'manifest.json');
    const recorder = new RuntimeCoverageRecorder();
    for (const [i, fn] of ['swap', 'deposit', 'withdraw'].entries()) {
      recorder.record(fn, {
        contractId: scan0.contractId,
        testFile: 'tests/all.test.ts',
        testName: `covers ${fn}`,
        line: i + 2,
      });
    }
    await recorder.writeManifest(manifestPath);

    const analysis = await analyzeTests({
      testsDir,
      manifestPath,
      contractId: scan0.contractId,
    });
    const report = computeCoverageCheck(scan0, analysis, { failOn: 'untested-runtime' });

    expect(report.ciPassed).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.summary.weightedTrafficCoveragePct).toBe(100);
    expect(report.rows.every((r) => r.status === 'COVERED_RUNTIME')).toBe(true);
  });
});
