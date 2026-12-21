#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import pc from 'picocolors';
import type { FailOnMode, NetworkName, ReportFormat } from './types.js';
import { SyzygyRpcClient } from './rpc/client.js';
import { scanContractTraffic } from './scanner/liveScanner.js';
import { analyzeTests } from './analyzer/astScanner.js';
import { computeCoverageCheck } from './diff/engine.js';
import { formatCheckReport, formatScanReport } from './diff/formatters.js';
import { executeAquariusFullDemoSuite } from './demo/aquariusSuite.js';

const AQUARIUS_MAINNET_ROUTER = 'CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK';
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseNetwork(value: string): NetworkName {
  if (value === 'mainnet' || value === 'testnet') return value;
  throw new Error(`Invalid network "${value}". Expected "mainnet" or "testnet".`);
}

function parseFailOn(value: string): FailOnMode {
  if (value === 'none' || value === 'untested' || value === 'untested-runtime') return value;
  throw new Error(`Invalid --fail-on "${value}". Expected "none", "untested", or "untested-runtime".`);
}

function parseFormat(value: string): ReportFormat {
  if (value === 'table' || value === 'json' || value === 'sarif') return value;
  throw new Error(`Invalid --format "${value}". Expected "table", "json", or "sarif".`);
}

function parsePositiveInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flag} "${value}". Expected a positive integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} "${value}". Expected a positive integer.`);
  }
  return parsed;
}

function parseFloatPercent(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid --min-coverage "${value}". Expected a number between 0 and 100.`);
  }
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    throw new Error(`Invalid --min-coverage "${value}". Expected a number between 0 and 100.`);
  }
  return parsed;
}

function collectTxHashes(value: string, previous: string[]): string[] {
  const parts = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return [...previous, ...parts];
}

async function writeOutputIfRequested(outputPath: string | undefined, content: string): Promise<void> {
  if (!outputPath) return;
  const target = resolve(outputPath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content + '\n', 'utf8');
  console.error(pc.dim(`Report written to ${target}`));
}

const program = new Command();

program
  .name('syzygy')
  .description(
    'Syzygy — Aligning Live Stellar Soroban Mainnet/Testnet Traffic, Deployed WASM Specs, and Local TypeScript Test Suites for CI Coverage Gating',
  )
  .version('0.1.0');

program
  .command('doctor')
  .description('Check Soroban RPC endpoint health, ledger retention window, and latency')
  .option('-n, --network <network>', 'Stellar network (mainnet | testnet)', 'mainnet')
  .option('--rpc <url>', 'Custom Soroban RPC endpoint URL')
  .action(async (opts: { network: string; rpc?: string }) => {
    const network = parseNetwork(opts.network);
    const rpc = new SyzygyRpcClient(network, opts.rpc);
    const health = await rpc.getHealth();

    console.log('');
    console.log(pc.bold(pc.cyan('Syzygy RPC Doctor')));
    console.log(pc.gray('─'.repeat(60)));
    console.log(`  ${pc.bold('Network:')}          ${network}`);
    console.log(`  ${pc.bold('Endpoint:')}         ${health.endpoint}`);
    console.log(`  ${pc.bold('Status:')}           ${pc.green(health.status)}`);
    console.log(`  ${pc.bold('Latest Ledger:')}    #${health.latestLedger}`);
    console.log(`  ${pc.bold('Oldest Ledger:')}    #${health.oldestLedger}`);
    console.log(`  ${pc.bold('Retention Window:')} ${health.ledgerRetentionWindow} ledgers`);
    console.log(`  ${pc.bold('Latency:')}          ${health.latencyMs}ms`);
    console.log('');
  });

program
  .command('scan <contractId>')
  .description('Scan live Soroban contract traffic and extract deployed WASM contractspecv0')
  .option('-n, --network <network>', 'Stellar network (mainnet | testnet)', 'mainnet')
  .option('--rpc <url>', 'Custom Soroban RPC endpoint URL')
  .option('-w, --window <ledgers>', 'Ledger lookback window', '10000')
  .option('--max-events <n>', 'Maximum contract events to inspect', '200')
  .option('--max-txs <n>', 'Maximum transactions to inspect', '40')
  .option('--tx <hash>', 'Inspect specific transaction hash(es) (repeatable or comma-separated)', collectTxHashes, [])
  .option('--no-sub-calls', 'Disable diagnostic fn_call sub-contract call counting')
  .option('-f, --format <format>', 'Output format (table | json)', 'table')
  .option('-o, --output <path>', 'Write output report to file')
  .action(
    async (
      contractId: string,
      opts: {
        network: string;
        rpc?: string;
        window: string;
        maxEvents: string;
        maxTxs: string;
        tx: string[];
        subCalls: boolean;
        format: string;
        output?: string;
      },
    ) => {
      const network = parseNetwork(opts.network);
      if (opts.format !== 'table' && opts.format !== 'json') {
        throw new Error(`Invalid scan --format "${opts.format}". Expected "table" or "json".`);
      }

      const scan = await scanContractTraffic({
        contractId,
        network,
        ...(opts.rpc ? { rpcUrl: opts.rpc } : {}),
        windowLedgers: parsePositiveInt(opts.window, '--window') ?? 10_000,
        maxEvents: parsePositiveInt(opts.maxEvents, '--max-events') ?? 200,
        maxTransactions: parsePositiveInt(opts.maxTxs, '--max-txs') ?? 40,
        ...(opts.tx.length > 0 ? { txHashes: opts.tx } : {}),
        includeSubCalls: opts.subCalls,
      });

      const rendered = formatScanReport(scan, opts.format);
      console.log(rendered);
      await writeOutputIfRequested(opts.output, rendered);
    },
  );

program
  .command('check <contractId>')
  .description('Compare live Soroban contract traffic against local TypeScript tests and enforce CI gates')
  .option('-n, --network <network>', 'Stellar network (mainnet | testnet)', 'mainnet')
  .option('--rpc <url>', 'Custom Soroban RPC endpoint URL')
  .option('-t, --tests <dir>', 'Path to local TypeScript test suite directory')
  .option('-m, --manifest <path>', 'Path to runtime coverage manifest JSON')
  .option('-w, --window <ledgers>', 'Ledger lookback window', '10000')
  .option('--max-events <n>', 'Maximum contract events to inspect', '200')
  .option('--max-txs <n>', 'Maximum transactions to inspect', '40')
  .option('--tx <hash>', 'Inspect specific transaction hash(es) (repeatable or comma-separated)', collectTxHashes, [])
  .option('--no-sub-calls', 'Disable diagnostic fn_call sub-contract call counting')
  .option('--fail-on <mode>', 'CI failure mode (none | untested | untested-runtime)', 'untested')
  .option('--min-coverage <pct>', 'Minimum observed function coverage percentage (0-100)')
  .option('--allow-empty', 'Allow CI gate to pass when zero contract calls are observed', false)
  .option('-f, --format <format>', 'Output format (table | json | sarif)', 'table')
  .option('-o, --output <path>', 'Write output report to file')
  .action(
    async (
      contractId: string,
      opts: {
        network: string;
        rpc?: string;
        tests?: string;
        manifest?: string;
        window: string;
        maxEvents: string;
        maxTxs: string;
        tx: string[];
        subCalls: boolean;
        failOn: string;
        minCoverage?: string;
        allowEmpty: boolean;
        format: string;
        output?: string;
      },
    ) => {
      const network = parseNetwork(opts.network);
      const failOn = parseFailOn(opts.failOn);
      const format = parseFormat(opts.format);
      const minCoveragePct = parseFloatPercent(opts.minCoverage);

      const scan = await scanContractTraffic({
        contractId,
        network,
        ...(opts.rpc ? { rpcUrl: opts.rpc } : {}),
        windowLedgers: parsePositiveInt(opts.window, '--window') ?? 10_000,
        maxEvents: parsePositiveInt(opts.maxEvents, '--max-events') ?? 200,
        maxTransactions: parsePositiveInt(opts.maxTxs, '--max-txs') ?? 40,
        ...(opts.tx.length > 0 ? { txHashes: opts.tx } : {}),
        includeSubCalls: opts.subCalls,
      });

      const analysis = await analyzeTests({
        contractId,
        ...(opts.tests ? { testsDir: opts.tests } : {}),
        ...(opts.manifest ? { manifestPath: opts.manifest } : {}),
      });

      const check = computeCoverageCheck(scan, analysis, {
        failOn,
        allowEmpty: opts.allowEmpty,
        ...(minCoveragePct !== undefined ? { minCoveragePct } : {}),
      });

      const rendered = formatCheckReport(check, format);
      console.log(rendered);
      await writeOutputIfRequested(opts.output, rendered);
      process.exitCode = check.exitCode;
    },
  );

program
  .command('demo')
  .description('Run a live Stellar Mainnet showcase against Aquarius Router (partial FAIL vs live-recorded runtime PASS)')
  .option('-n, --network <network>', 'Stellar network (mainnet | testnet)', 'mainnet')
  .option('--rpc <url>', 'Custom Soroban RPC endpoint URL')
  .option('--contract <contractId>', 'Target contract ID', AQUARIUS_MAINNET_ROUTER)
  .option('--max-txs <n>', 'Maximum live transactions to inspect', '15')
  .action(
    async (opts: { network: string; rpc?: string; contract: string; maxTxs: string }) => {
      const network = parseNetwork(opts.network);
      const maxTransactions = parsePositiveInt(opts.maxTxs, '--max-txs') ?? 15;
      const partialDir = resolve(PACKAGE_ROOT, 'examples', 'aquarius-partial-tests');
      const fullDir = resolve(PACKAGE_ROOT, 'examples', 'aquarius-full-tests');
      const runtimeManifestPath = resolve(
        PACKAGE_ROOT,
        '.syzygy-cache',
        'demo-runtime-manifest.json',
      );

      console.log('');
      console.log(pc.bold(pc.cyan('════════════════════════════════════════════════════════════════════════')));
      console.log(pc.bold(pc.cyan('  SYZYGY LIVE DEMO — Stellar Soroban Mainnet Traffic × Spec × TS Tests  ')));
      console.log(pc.bold(pc.cyan('════════════════════════════════════════════════════════════════════════')));
      console.log('');
      console.log(
        pc.dim(`Step 1/3: Scanning live ${network} traffic & WASM contractspecv0 for ${opts.contract}...`),
      );

      const scan = await scanContractTraffic({
        contractId: opts.contract,
        network,
        ...(opts.rpc ? { rpcUrl: opts.rpc } : {}),
        windowLedgers: 5_000,
        maxEvents: 100,
        maxTransactions,
        includeSubCalls: true,
      });

      console.log(
        pc.green(
          `  ✓ Connected to ${scan.rpcEndpointUsed} (latest #${scan.rpcHealth.latestLedger}, ${scan.rpcHealth.latencyMs}ms)`,
        ),
      );
      console.log(
        pc.green(
          `  ✓ Extracted WASM spec: ${scan.spec.functions.length} functions, ${scan.spec.events.length} events (${scan.spec.specBytes ?? 0} bytes)`,
        ),
      );
      console.log(
        pc.green(
          `  ✓ Inspected ${scan.transactionsInspected} live tx(s) & ${scan.eventsInspected} event(s) → ${scan.observedFunctions.length} observed function(s)`,
        ),
      );

      console.log('');
      console.log(pc.bold(pc.yellow('Step 2/3: Checking against examples/aquarius-partial-tests (expects CI FAIL)')));
      const partialAnalysis = await analyzeTests({
        testsDir: partialDir,
        contractId: opts.contract,
      });
      const partialCheck = computeCoverageCheck(scan, partialAnalysis, { failOn: 'untested' });
      console.log(formatCheckReport(partialCheck, 'table'));

      console.log(
        pc.bold(
          pc.green(
            'Step 3/3: Executing Aquarius full test suite via RuntimeCoverageRecorder & enforcing --fail-on untested-runtime (expects CI PASS)',
          ),
        ),
      );
      const suiteResult = await executeAquariusFullDemoSuite(opts.contract, runtimeManifestPath);
      console.log(
        pc.green(
          `  ✓ Executed ${suiteResult.testsPassed} test cases and generated fresh runtime manifest at ${suiteResult.manifestPath}`,
        ),
      );

      const fullAnalysis = await analyzeTests({
        testsDir: fullDir,
        manifestPath: suiteResult.manifestPath,
        contractId: opts.contract,
      });
      const fullCheck = computeCoverageCheck(scan, fullAnalysis, {
        failOn: 'untested-runtime',
      });
      console.log(formatCheckReport(fullCheck, 'table'));

      const partialExpectedFail = partialCheck.exitCode === 1;
      const fullExpectedPass = fullCheck.exitCode === 0;
      if (!partialExpectedFail || !fullExpectedPass) {
        console.error(
          pc.red(
            `Demo assertion mismatch: partialCheck.exitCode=${partialCheck.exitCode} (expected 1), fullCheck.exitCode=${fullCheck.exitCode} (expected 0).`,
          ),
        );
        process.exitCode = 1;
      } else {
        console.log(
          pc.bold(
            pc.green(
              'Demo verified: partial suite blocked CI (exit 1) and live-recorded runtime suite passed --fail-on untested-runtime (exit 0).',
            ),
          ),
        );
      }
    },
  );

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(pc.red(`Syzygy error: ${err instanceof Error ? err.message : String(err)}`));
  process.exitCode = 1;
});
