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
// Runtime manifest: write / read / dedup / validation
// ---------------------------------------------------------------------------

describe('RuntimeCoverageRecorder + readRuntimeManifest', () => {
  it('round-trips and deduplicates recorded entries', async () => {
    const manifestPath = join(workDir, 'manifest.json');
    const recorder = new RuntimeCoverageRecorder();
    recorder.record('swap', {
      contractId: 'CABC',
      testFile: 'tests/swap.test.ts',
      testName: 'swaps tokens',
      line: 42,
    });
    // duplicate entry should be deduplicated on read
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
    expect(raw.entries).toHaveLength(3);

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

  it('rejects unsupported schemaVersion, malformed JSON, missing entries, and invalid line', async () => {
    const badSchema = join(workDir, 'bad-schema.json');
    await writeFile(
      badSchema,
      JSON.stringify({ schemaVersion: '2.0.0', generatedAt: 'x', entries: [] }),
      'utf8',
    );
    await expect(readRuntimeManifest(badSchema)).rejects.toThrow(/schemaVersion/);

    const badJson = join(workDir, 'bad1.json');
    await writeFile(badJson, 'not json{', 'utf8');
    await expect(readRuntimeManifest(badJson)).rejects.toThrow(/valid JSON/);

    const missingEntries = join(workDir, 'bad2.json');
    await writeFile(missingEntries, JSON.stringify({ schemaVersion: '1.0.0' }), 'utf8');
    await expect(readRuntimeManifest(missingEntries)).rejects.toThrow(/entries/);

    const badLine = join(workDir, 'bad-line.json');
    await writeFile(
      badLine,
      JSON.stringify({
        schemaVersion: '1.0.0',
        generatedAt: 'x',
        entries: [{ functionName: 'swap', testFile: 'a.test.ts', line: -5 }],
      }),
      'utf8',
    );
    await expect(readRuntimeManifest(badLine)).rejects.toThrow(/invalid "line"/);
  });
});

// ---------------------------------------------------------------------------
// AST scanner (including adversarial false-positive defenses & fail-closed inputs)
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

  it('detects string-literal invoke patterns and call-argument functionName properties', async () => {
    const testsDir = await writeTestFile(
      'invoke.test.ts',
      `
async function run() {
  await client.call('swap', { amount: 1 });
  await invoke('deposit', { amount: 2 });
  await contract.invoke('set_admin', {});
  await submitInvoke({ functionName: 'claim', other: 1 });
}
`,
    );

    const report = await analyzeTests({ testsDir });
    for (const fn of ['swap', 'deposit', 'set_admin', 'claim']) {
      expect(report.coveredByStaticAst[fn], `expected ${fn} to be detected`).toHaveLength(1);
    }
  });

  it('ignores comments, dead if(false)/while(false), it.skip/skipIf/bracket-skip, expect/foo object props, recorder.record(), and tx helpers while allowing client.send()', async () => {
    const testsDir = await writeTestFile(
      'adversarial.test.ts',
      `
// await client.commented_fn();
const cfg = { functionName: 'config_only' };
expect(result).toEqual({ functionName: 'expect_prop_only' });
foo({ functionName: 'arbitrary_prop_only' });
recorder.record('recorded_only', { testFile: 'a.ts', testName: 'x' });
if (false) {
  await client.dead_branch();
}
while (false) {
  await client.while_false_fn();
}
while (0) {
  await client.numeric_while_fn();
}
it.skip('skipped', async () => {
  await client.skipped_fn();
});
it['skip']('bracket skipped', async () => {
  await client.bracket_skipped_fn();
});
it.skipIf(true)('skipIf skipped', async () => {
  await client.skip_if_fn();
});
it.skipIf(1)('numeric skipIf skipped', async () => {
  await client.numeric_skip_if_fn();
});
describe.skip('skipped block', () => {
  it('inner', async () => {
    await client.skipped_inner();
  });
});
await tx.simulate();
await tx['simulate']();
await tx.signAndSend();
obj.hasOwnProperty('x');
await client.send({ to: 'G1', amount: 1n });
`,
    );

    const report = await analyzeTests({ testsDir });
    expect(Object.keys(report.coveredByStaticAst)).toEqual(['send']);
  });

  it('prevents prototype-chain bypass for constructor, hasOwnProperty, and __proto__', async () => {
    const protoScan = makeScanReport({
      observedFunctions: [
        { name: 'constructor', observedCalls: 10, directCalls: 10, subCalls: 0, sampleTxs: [] },
        { name: 'hasOwnProperty', observedCalls: 5, directCalls: 5, subCalls: 0, sampleTxs: [] },
        { name: 'toString', observedCalls: 2, directCalls: 2, subCalls: 0, sampleTxs: [] },
      ],
    });

    // Even with standard plain `{}` maps passed to computeCoverageCheck, prototype keys must remain UNTESTED
    const report = computeCoverageCheck(protoScan, makeAnalysis(), {
      failOn: 'untested-runtime',
    });
    expect(report.ciPassed).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.rows.every((r) => r.status === 'UNTESTED')).toBe(true);

    // Manifest with __proto__ / constructor keys must not throw TypeError or pollute Object.prototype
    const manifestPath = join(workDir, 'proto-manifest.json');
    await writeFile(
      manifestPath,
      JSON.stringify({
        schemaVersion: '1.0.0',
        generatedAt: '2026-12-21T00:00:00.000Z',
        entries: [
          { functionName: '__proto__', testFile: 'a.test.ts', testName: 't1', line: 1 },
          { functionName: 'constructor', testFile: 'a.test.ts', testName: 't2', line: 2 },
        ],
      }),
      'utf8',
    );
    const parsed = await readRuntimeManifest(manifestPath);
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(parsed['constructor']).toHaveLength(1);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('flags dynamic invocations in dynamicCalls and never marks them covered', async () => {
    const testsDir = await writeTestFile(
      'dynamic.test.ts',
      `
async function run(fnName: string) {
  await client[fnName]({ amount: 1 });
  await invoke(fnName, {});
  await submitInvoke({ functionName: fnName });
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

  it('fails closed on missing testsDir or malformed manifestPath', async () => {
    await expect(
      analyzeTests({ testsDir: join(workDir, 'does-not-exist') }),
    ).rejects.toThrow(/Cannot scan tests directory/);

    const badManifest = join(workDir, 'broken.json');
    await writeFile(badManifest, '{invalid', 'utf8');
    await expect(analyzeTests({ manifestPath: badManifest })).rejects.toThrow(/valid JSON/);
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
    expect(report.coveredByStaticAst['swap']).toBeUndefined();
    expect(report.coveredByRuntime['deposit']).toBeUndefined();
    expect(report.coveredByStaticAst['deposit']).toHaveLength(1);
    expect(report.warnings.filter((w) => w.includes('heuristic'))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Coverage diff engine (including P0 empty-scan fail-closed & UNKNOWN_DYNAMIC)
// ---------------------------------------------------------------------------

describe('computeCoverageCheck', () => {
  const scan = makeScanReport();

  it('P0: fails closed on empty/zero-traffic scan unless allowEmpty is true', () => {
    const emptyScan = makeScanReport({
      transactionsInspected: 0,
      eventsInspected: 0,
      observedFunctions: [],
    });

    const failUntested = computeCoverageCheck(emptyScan, makeAnalysis(), { failOn: 'untested' });
    expect(failUntested.ciPassed).toBe(false);
    expect(failUntested.exitCode).toBe(1);
    expect(failUntested.summary.observedFunctionCoveragePct).toBe(0);
    expect(failUntested.summary.weightedTrafficCoveragePct).toBe(0);
    expect(failUntested.failReasons[0]).toMatch(/refusing to pass an empty scan/);

    const failRuntime = computeCoverageCheck(emptyScan, makeAnalysis(), {
      failOn: 'untested-runtime',
    });
    expect(failRuntime.ciPassed).toBe(false);
    expect(failRuntime.exitCode).toBe(1);

    const allowed = computeCoverageCheck(emptyScan, makeAnalysis(), {
      failOn: 'untested',
      allowEmpty: true,
    });
    expect(allowed.ciPassed).toBe(true);
    expect(allowed.exitCode).toBe(0);
  });

  it('rejects NaN or out-of-range minCoveragePct', () => {
    expect(() =>
      computeCoverageCheck(scan, makeAnalysis(), { failOn: 'none', minCoveragePct: Number.NaN }),
    ).toThrow(RangeError);
    expect(() =>
      computeCoverageCheck(scan, makeAnalysis(), { failOn: 'none', minCoveragePct: 120 }),
    ).toThrow(RangeError);
  });

  it('marks everything UNTESTED with exit 1 under failOn: untested and no coverage', () => {
    const report = computeCoverageCheck(scan, makeAnalysis(), { failOn: 'untested' });
    expect(report.ciPassed).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.rows.every((r) => r.status === 'UNTESTED')).toBe(true);
    expect(report.summary.observedFunctionCoveragePct).toBe(0);
    expect(report.summary.weightedTrafficCoveragePct).toBe(0);
  });

  it('marks unmatched functions as UNKNOWN_DYNAMIC when dynamic calls exist and fails gate', () => {
    const analysis = makeAnalysis({
      coveredByStaticAst: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'static-ast' }],
      },
      dynamicCalls: [
        {
          filePath: 'a.ts',
          line: 10,
          expression: 'client[fnName] [element-access-call]: client[fnName]()',
        },
      ],
    });
    const report = computeCoverageCheck(scan, analysis, { failOn: 'untested' });
    expect(report.ciPassed).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.summary.unknownDynamicFunctions).toBe(2);
    expect(report.summary.untestedObservedFunctions).toBe(0);
    const byName = Object.fromEntries(report.rows.map((r) => [r.functionName, r]));
    expect(byName['swap']!.status).toBe('COVERED_STATIC_AST');
    expect(byName['deposit']!.status).toBe('UNKNOWN_DYNAMIC');
    expect(byName['withdraw']!.status).toBe('UNKNOWN_DYNAMIC');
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
    expect(byName['deposit']!.status).toBe('COVERED_STATIC_AST');
    expect(byName['withdraw']!.status).toBe('UNTESTED');
  });

  it('failOn: untested-runtime fails when coverage is only static-AST and passes with runtime proof', () => {
    const astOnly = makeAnalysis({
      coveredByStaticAst: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'static-ast' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'static-ast' }],
        withdraw: [{ filePath: 'a.ts', line: 3, matchType: 'static-ast' }],
      },
    });
    const failed = computeCoverageCheck(scan, astOnly, { failOn: 'untested-runtime' });
    expect(failed.ciPassed).toBe(false);
    expect(failed.exitCode).toBe(1);

    const runtimeFull = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'runtime-manifest' }],
        withdraw: [{ filePath: 'a.ts', line: 3, matchType: 'runtime-manifest' }],
      },
    });
    const passed = computeCoverageCheck(scan, runtimeFull, { failOn: 'untested-runtime' });
    expect(passed.ciPassed).toBe(true);
    expect(passed.exitCode).toBe(0);
  });

  it('enforces minCoveragePct and computes weighted traffic coverage', () => {
    const analysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'runtime-manifest' }],
        withdraw: [{ filePath: 'a.ts', line: 2, matchType: 'runtime-manifest' }],
      },
    });
    const pass = computeCoverageCheck(scan, analysis, { failOn: 'none', minCoveragePct: 60 });
    expect(pass.ciPassed).toBe(true);
    expect(pass.summary.weightedTrafficCoveragePct).toBeCloseTo(85, 5);

    const fail = computeCoverageCheck(scan, analysis, { failOn: 'none', minCoveragePct: 80 });
    expect(fail.ciPassed).toBe(false);
    expect(fail.exitCode).toBe(1);
  });

  it('sorts rows: uncovered first by observedCalls desc, then covered by observedCalls desc', () => {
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
});

// ---------------------------------------------------------------------------
// Formatters (Table + JSON + Complete SARIF 2.1.0)
// ---------------------------------------------------------------------------

describe('formatCheckReport', () => {
  const scan = makeScanReport();

  function makeReport(options: CheckOptions, analysis = makeAnalysis()) {
    return computeCoverageCheck(scan, analysis, options);
  }

  it('emits SARIF 2.1.0 results for UNTESTED, UNKNOWN_DYNAMIC, untested-runtime, and empty-scan failures', () => {
    const untestedSarif = JSON.parse(
      formatCheckReport(makeReport({ failOn: 'untested' }), 'sarif'),
    ) as {
      version: string;
      runs: Array<{
        results: Array<{ ruleId: string; partialFingerprints: Record<string, string> }>;
        properties: { ciPassed: boolean; exitCode: number };
      }>;
    };
    expect(untestedSarif.version).toBe('2.1.0');
    expect(untestedSarif.runs[0]!.results).toHaveLength(3);
    expect(untestedSarif.runs[0]!.properties.ciPassed).toBe(false);
    expect(untestedSarif.runs[0]!.results[0]!.partialFingerprints['primaryLocationLineHash']).toBeTruthy();

    // untested-runtime failure on AST-only coverage must NOT emit 0 SARIF results
    const astOnly = makeAnalysis({
      coveredByStaticAst: {
        swap: [{ filePath: 'a.ts', line: 1, matchType: 'static-ast' }],
        deposit: [{ filePath: 'a.ts', line: 2, matchType: 'static-ast' }],
        withdraw: [{ filePath: 'a.ts', line: 3, matchType: 'static-ast' }],
      },
    });
    const runtimeSarif = JSON.parse(
      formatCheckReport(makeReport({ failOn: 'untested-runtime' }, astOnly), 'sarif'),
    ) as { runs: Array<{ results: Array<{ ruleId: string }> }> };
    expect(runtimeSarif.runs[0]!.results).toHaveLength(3);
    expect(
      runtimeSarif.runs[0]!.results.every((r) => r.ruleId === 'SYZYGY_UNCONFIRMED_RUNTIME_FUNCTION'),
    ).toBe(true);

    // empty-scan failure emits SYZYGY_GATE_FAILURE
    const emptyScan = makeScanReport({ transactionsInspected: 0, observedFunctions: [] });
    const emptyCheck = computeCoverageCheck(emptyScan, makeAnalysis(), { failOn: 'untested' });
    const emptySarif = JSON.parse(formatCheckReport(emptyCheck, 'sarif')) as {
      runs: Array<{ results: Array<{ ruleId: string }> }>;
    };
    expect(emptySarif.runs[0]!.results).toHaveLength(1);
    expect(emptySarif.runs[0]!.results[0]!.ruleId).toBe('SYZYGY_GATE_FAILURE');
  });

  it('does not truncate a 26-character function name at exact column width', () => {
    const exact26 = 'swap_exact_tokens_for_toks'; // length 26
    expect(exact26.length).toBe(26);
    const customScan = makeScanReport({
      spec: {
        ...makeScanReport().spec,
        functions: [{ name: exact26, inputs: [], outputs: [] }],
      },
      observedFunctions: [
        { name: exact26, observedCalls: 5, directCalls: 5, subCalls: 0, sampleTxs: [] },
      ],
    });
    const report = computeCoverageCheck(customScan, makeAnalysis(), { failOn: 'none' });
    const table = stripAnsi(formatCheckReport(report, 'table'));
    expect(table).toContain(exact26);
  });

  it('renders PASS and FAIL banners and pretty JSON round-trip', () => {
    const fullAnalysis = makeAnalysis({
      coveredByRuntime: {
        swap: [{ filePath: 'tests/swap.test.ts', line: 12, matchType: 'runtime-manifest' }],
        deposit: [{ filePath: 'tests/dep.test.ts', line: 4, matchType: 'runtime-manifest' }],
        withdraw: [{ filePath: 'tests/wd.test.ts', line: 7, matchType: 'runtime-manifest' }],
      },
    });
    const passTable = stripAnsi(formatCheckReport(makeReport({ failOn: 'untested' }, fullAnalysis), 'table'));
    expect(passTable).toContain('PASS');
    expect(passTable).toContain('COVERED_RUNTIME');

    const failTable = stripAnsi(formatCheckReport(makeReport({ failOn: 'untested' }), 'table'));
    expect(failTable).toContain('FAIL (exit 1)');

    const json = formatCheckReport(makeReport({ failOn: 'none' }), 'json');
    const parsed = JSON.parse(json) as { schemaVersion: string; rows: unknown[] };
    expect(parsed.schemaVersion).toBe('1.0.0');
    expect(parsed.rows).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: AST scan -> diff -> formatters
// ---------------------------------------------------------------------------

describe('end-to-end: scan -> analyze -> check -> format', () => {
  it('flags live untested function as CRITICAL and runtime manifest turns it into PASS', async () => {
    const testsDir = await writeTestFile(
      'only-swap.test.ts',
      `
import { it } from 'vitest';
it('swaps', async () => {
  await client.swap({ amount: 1 });
});
`,
    );

    const scan = makeScanReport();
    const partialAnalysis = await analyzeTests({ testsDir });
    const failed = computeCoverageCheck(scan, partialAnalysis, { failOn: 'untested' });
    expect(failed.exitCode).toBe(1);
    expect(failed.summary.weightedTrafficCoveragePct).toBeCloseTo(50, 5);

    const manifestPath = join(workDir, 'manifest.json');
    const recorder = new RuntimeCoverageRecorder();
    for (const [i, fn] of ['swap', 'deposit', 'withdraw'].entries()) {
      recorder.record(fn, {
        contractId: scan.contractId,
        testFile: 'tests/all.test.ts',
        testName: `covers ${fn}`,
        line: i + 2,
      });
    }
    await recorder.writeManifest(manifestPath);

    const fullAnalysis = await analyzeTests({
      testsDir,
      manifestPath,
      contractId: scan.contractId,
    });
    const passed = computeCoverageCheck(scan, fullAnalysis, { failOn: 'untested-runtime' });
    expect(passed.ciPassed).toBe(true);
    expect(passed.exitCode).toBe(0);
    expect(passed.summary.weightedTrafficCoveragePct).toBe(100);
  });
});
