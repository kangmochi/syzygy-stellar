import { createHash } from 'node:crypto';
import pc from 'picocolors';
import type {
  CheckReport,
  CoveragePriority,
  ReportFormat,
  ScanReport,
  TestMatchStatus,
} from '../types.js';

function statusColorize(status: TestMatchStatus): (s: string) => string {
  switch (status) {
    case 'COVERED_RUNTIME':
      return pc.green;
    case 'COVERED_STATIC_AST':
      return pc.yellow;
    case 'UNTESTED':
      return pc.red;
    case 'UNKNOWN_DYNAMIC':
      return pc.magenta;
  }
}

function priorityColorize(priority: CoveragePriority): (s: string) => string {
  switch (priority) {
    case 'CRITICAL':
      return (s) => pc.bgRed(pc.white(pc.bold(s)));
    case 'HIGH':
      return pc.red;
    case 'MEDIUM':
      return pc.yellow;
    case 'LOW':
      return pc.green;
    case 'IDLE':
      return pc.gray;
  }
}

function padEnd(s: string, len: number): string {
  if (s.length > len) return s.slice(0, Math.max(0, len - 1)) + '…';
  return s + ' '.repeat(len - s.length);
}

function padStart(s: string, len: number): string {
  if (s.length > len) return s.slice(0, len);
  return ' '.repeat(len - s.length) + s;
}

/** Visible length of a string that may contain ANSI escape codes. */
function visibleLength(s: string): number {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '').length;
}

function padEndVisible(s: string, len: number): string {
  const vis = visibleLength(s);
  if (vis > len) {
    // eslint-disable-next-line no-control-regex
    const plain = s.replace(/\x1b\[[0-9;]*m/g, '');
    return plain.slice(0, Math.max(0, len - 1)) + '…';
  }
  return s + ' '.repeat(len - vis);
}

function fingerprintFor(parts: string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

export function formatScanReport(report: ScanReport, format: 'table' | 'json'): string {
  if (format === 'json') {
    return JSON.stringify(report, null, 2);
  }

  const lines: string[] = [];
  lines.push('');
  lines.push(pc.bold(pc.cyan('Syzygy Live Traffic & Spec Scan')));
  lines.push(pc.gray('─'.repeat(72)));
  lines.push(`  ${pc.bold('Contract ID:')}       ${report.contractId}`);
  lines.push(`  ${pc.bold('Network:')}           ${report.network}`);
  lines.push(
    `  ${pc.bold('RPC Endpoint:')}      ${report.rpcEndpointUsed} (${report.rpcHealth.latencyMs}ms, latest #${report.rpcHealth.latestLedger})`,
  );
  lines.push(
    `  ${pc.bold('Ledger Window:')}     #${report.window.startLedger} → #${report.window.endLedger} (${report.window.ledgersScanned} ledgers)`,
  );
  lines.push(`  ${pc.bold('Discovery Method:')}  ${report.discoveryMethod}`);
  lines.push(`  ${pc.bold('Coverage Status:')}   ${pc.yellow(report.coverageStatus)}`);
  lines.push(
    `  ${pc.bold('Deployed Spec:')}     ${report.spec.status} (${report.spec.functions.length} functions, ${report.spec.events.length} events${report.spec.specBytes !== undefined ? `, ${report.spec.specBytes} bytes` : ''})`,
  );
  lines.push(
    `  ${pc.bold('Inspected:')}         ${report.transactionsInspected} tx(s), ${report.eventsInspected} event(s), diagnostic=${report.diagnosticEventsAvailable ? pc.green('available') : pc.gray('unavailable')}`,
  );
  lines.push('');

  if (report.observedFunctions.length > 0) {
    const colWidths = [26, 7, 8, 8, 30] as const;
    const headers = ['Function', 'Calls', 'Direct', 'Sub', 'Sample Tx'];

    lines.push(
      '  ' + headers.map((h, i) => pc.bold(padEnd(h, colWidths[i]!))).join(pc.gray(' │ ')),
    );
    lines.push('  ' + colWidths.map((w) => pc.gray('─'.repeat(w))).join(pc.gray('─┼─')));

    for (const fn of report.observedFunctions) {
      const sample = fn.sampleTxs[0];
      const sampleText = sample ? `${sample.txHash.slice(0, 12)}… (#${sample.ledger})` : '—';
      const cells = [
        padEnd(fn.name, colWidths[0]),
        padStart(String(fn.observedCalls), colWidths[1]),
        padStart(String(fn.directCalls), colWidths[2]),
        padStart(String(fn.subCalls), colWidths[3]),
        padEnd(sampleText, colWidths[4]),
      ];
      lines.push('  ' + cells.join(pc.gray(' │ ')));
    }
    lines.push('');
  } else {
    lines.push(`  ${pc.yellow('No contract function calls observed in the scanned window.')}`);
    lines.push('');
  }

  if (report.unobservedSpecFunctions.length > 0) {
    const preview = report.unobservedSpecFunctions.slice(0, 10).join(', ');
    const more =
      report.unobservedSpecFunctions.length > 10
        ? ` (+${report.unobservedSpecFunctions.length - 10} more)`
        : '';
    lines.push(
      `  ${pc.bold('Unobserved Spec Functions')} (${report.unobservedSpecFunctions.length}): ${pc.gray(preview + more)}`,
    );
    lines.push('');
  }

  if (report.warnings.length > 0) {
    lines.push(pc.bold(pc.yellow('  Warnings:')));
    for (const w of report.warnings) {
      lines.push(`    ${pc.yellow('⚠')} ${w}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function formatTable(report: CheckReport): string {
  const lines: string[] = [];
  const { summary } = report;
  const totalObservedCalls = report.rows.reduce((sum, r) => sum + r.observedCalls, 0);

  lines.push('');
  lines.push(pc.bold(pc.cyan('Syzygy Coverage Check')));
  lines.push(pc.gray('─'.repeat(72)));
  lines.push(`  ${pc.bold('Contract ID:')}       ${report.contractId}`);
  lines.push(`  ${pc.bold('Network:')}           ${report.network}`);
  lines.push(`  ${pc.bold('Discovery Method:')}  ${report.discoveryMethod}`);
  lines.push(`  ${pc.bold('Coverage Status:')}   ${report.coverageStatus}`);
  lines.push(`  ${pc.bold('RPC Endpoint:')}      ${report.rpcEndpointUsed}`);
  lines.push(
    `  ${pc.bold('Diagnostic Events:')} ${report.diagnosticEventsAvailable ? pc.green('available') : pc.gray('unavailable')}`,
  );
  lines.push('');

  lines.push(pc.bold('  Summary'));
  lines.push(`    Spec Functions:            ${summary.totalSpecFunctions} (${summary.unobservedSpecFunctions} unobserved)`);
  lines.push(`    Observed Functions:        ${summary.totalObservedFunctions}`);
  lines.push(`    Covered:                   ${pc.green(String(summary.coveredObservedFunctions))}`);
  lines.push(
    `    Untested:                  ${
      summary.untestedObservedFunctions > 0
        ? pc.red(String(summary.untestedObservedFunctions))
        : '0'
    }`,
  );
  if (summary.unknownDynamicFunctions > 0) {
    lines.push(
      `    Unknown Dynamic:           ${pc.magenta(String(summary.unknownDynamicFunctions))}`,
    );
  }
  lines.push(`    Function Coverage:         ${summary.observedFunctionCoveragePct.toFixed(1)}%`);
  lines.push(
    `    Weighted Traffic Coverage: ${summary.weightedTrafficCoveragePct.toFixed(1)}%`,
  );
  lines.push(`    Total Observed Calls:      ${totalObservedCalls}`);
  if (report.dynamicCallWarnings.length > 0) {
    lines.push(
      `    Dynamic Calls (unverified):${pc.yellow(` ${report.dynamicCallWarnings.length}`)}`,
    );
  }
  lines.push('');

  if (report.rows.length > 0) {
    const colWidths = [26, 7, 8, 19, 10, 34] as const;
    const headers = ['Function', 'Calls', 'Share', 'Status', 'Priority', 'Evidence'];

    lines.push(
      '  ' +
        headers.map((h, i) => pc.bold(padEnd(h, colWidths[i]!))).join(pc.gray(' │ ')),
    );
    lines.push(
      '  ' + colWidths.map((w) => pc.gray('─'.repeat(w))).join(pc.gray('─┼─')),
    );

    for (const row of report.rows) {
      const fnLabel = row.inSpec ? row.functionName : `${row.functionName} [non-spec]`;
      const evidence =
        row.testReferences.length > 0
          ? row.testReferences
              .slice(0, 2)
              .map((r) => `${r.filePath}:${r.line}`)
              .join(', ') +
            (row.testReferences.length > 2 ? ` +${row.testReferences.length - 2}` : '')
          : row.sampleTxs[0] !== undefined
            ? `tx:${row.sampleTxs[0].txHash.slice(0, 12)}… (#${row.sampleTxs[0].ledger})`
            : pc.gray('—');

      const cells = [
        padEnd(fnLabel, colWidths[0]),
        padStart(String(row.observedCalls), colWidths[1]),
        padStart(`${row.trafficSharePct.toFixed(1)}%`, colWidths[2]),
        padEndVisible(statusColorize(row.status)(row.status), colWidths[3]),
        padEndVisible(priorityColorize(row.priority)(row.priority), colWidths[4]),
        padEndVisible(evidence, colWidths[5]),
      ];
      lines.push('  ' + cells.join(pc.gray(' │ ')));
    }
    lines.push('');
  }

  if (report.unobservedSpecFunctions.length > 0) {
    lines.push(pc.bold('  Spec functions with zero observed traffic:'));
    for (const fn of report.unobservedSpecFunctions.slice(0, 12)) {
      lines.push(`    ${pc.gray('·')} ${fn}`);
    }
    if (report.unobservedSpecFunctions.length > 12) {
      lines.push(`    ${pc.gray(`· … +${report.unobservedSpecFunctions.length - 12} more`)}`);
    }
    lines.push('');
  }

  if (report.dynamicCallWarnings.length > 0) {
    lines.push(pc.bold(pc.yellow('  Dynamic Call Warnings:')));
    for (const d of report.dynamicCallWarnings) {
      lines.push(
        `    ${pc.yellow('⚠')} ${d.filePath}:${d.line} — ${d.expression}`,
      );
    }
    lines.push('');
  }

  if (report.warnings.length > 0) {
    lines.push(pc.bold(pc.yellow('  Warnings:')));
    for (const w of report.warnings) {
      lines.push(`    ${pc.yellow('⚠')} ${w}`);
    }
    lines.push('');
  }

  if (report.failReasons.length > 0) {
    lines.push(pc.bold(pc.red('  Failure Reasons:')));
    for (const r of report.failReasons) {
      lines.push(`    ${pc.red('✗')} ${r}`);
    }
    lines.push('');
  }

  if (report.ciPassed) {
    lines.push(pc.bgGreen(pc.black(pc.bold('  PASS  '))) + pc.green(' All coverage gates passed.'));
  } else {
    lines.push(
      pc.bgRed(pc.white(pc.bold('  FAIL (exit 1)  '))) + pc.red(' Coverage gates failed.'),
    );
  }
  lines.push('');

  return lines.join('\n');
}

interface SarifResult {
  ruleId: string;
  level: 'error' | 'warning' | 'note';
  message: { text: string };
  locations: unknown[];
  partialFingerprints: Record<string, string>;
  properties: Record<string, unknown>;
}

function formatSarif(report: CheckReport): string {
  const runtimeGateFailed = report.failReasons.some((r) =>
    r.includes('lack runtime-confirmed coverage'),
  );
  const results: SarifResult[] = [];

  for (const row of report.rows) {
    if (row.status === 'UNTESTED') {
      results.push({
        ruleId: 'SYZYGY_UNTESTED_FUNCTION',
        level: row.priority === 'CRITICAL' || row.priority === 'HIGH' ? 'error' : 'warning',
        message: {
          text:
            `Function "${row.functionName}" has ${row.observedCalls} observed call(s) ` +
            `(${row.trafficSharePct.toFixed(1)}% traffic share) but no test coverage. ` +
            `Priority: ${row.priority}.`,
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: {
                uri: `soroban/${report.network}/${report.contractId}/${row.functionName}`,
              },
            },
            logicalLocations: [{ name: row.functionName, kind: 'function' }],
          },
        ],
        partialFingerprints: {
          primaryLocationLineHash: fingerprintFor([
            'SYZYGY_UNTESTED_FUNCTION',
            report.network,
            report.contractId,
            row.functionName,
          ]),
        },
        properties: {
          contractId: report.contractId,
          network: report.network,
          observedCalls: row.observedCalls,
          directCalls: row.directCalls,
          subCalls: row.subCalls,
          trafficSharePct: row.trafficSharePct,
          priority: row.priority,
          status: row.status,
          inSpec: row.inSpec,
          sampleTxs: row.sampleTxs,
        },
      });
    } else if (row.status === 'UNKNOWN_DYNAMIC') {
      results.push({
        ruleId: 'SYZYGY_UNKNOWN_DYNAMIC_FUNCTION',
        level: row.priority === 'CRITICAL' || row.priority === 'HIGH' ? 'error' : 'warning',
        message: {
          text:
            `Function "${row.functionName}" (${row.observedCalls} call(s), ${row.trafficSharePct.toFixed(1)}% share) ` +
            `could not be statically verified because dynamic call expressions were detected. Pass --manifest for runtime proof.`,
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: {
                uri: `soroban/${report.network}/${report.contractId}/${row.functionName}`,
              },
            },
            logicalLocations: [{ name: row.functionName, kind: 'function' }],
          },
        ],
        partialFingerprints: {
          primaryLocationLineHash: fingerprintFor([
            'SYZYGY_UNKNOWN_DYNAMIC_FUNCTION',
            report.network,
            report.contractId,
            row.functionName,
          ]),
        },
        properties: {
          contractId: report.contractId,
          network: report.network,
          observedCalls: row.observedCalls,
          trafficSharePct: row.trafficSharePct,
          priority: row.priority,
          status: row.status,
          dynamicCallWarnings: report.dynamicCallWarnings,
        },
      });
    } else if (row.status === 'COVERED_STATIC_AST' && runtimeGateFailed) {
      const firstRef = row.testReferences[0];
      results.push({
        ruleId: 'SYZYGY_UNCONFIRMED_RUNTIME_FUNCTION',
        level: 'error',
        message: {
          text:
            `Function "${row.functionName}" (${row.observedCalls} call(s), ${row.trafficSharePct.toFixed(1)}% share) ` +
            `only has heuristic static AST coverage and lacks runtime-confirmed proof required by --fail-on untested-runtime.`,
        },
        locations: [
          {
            physicalLocation: {
              artifactLocation: {
                uri:
                  firstRef?.filePath ??
                  `soroban/${report.network}/${report.contractId}/${row.functionName}`,
              },
              ...(firstRef !== undefined ? { region: { startLine: firstRef.line } } : {}),
            },
            logicalLocations: [{ name: row.functionName, kind: 'function' }],
          },
        ],
        partialFingerprints: {
          primaryLocationLineHash: fingerprintFor([
            'SYZYGY_UNCONFIRMED_RUNTIME_FUNCTION',
            report.network,
            report.contractId,
            row.functionName,
          ]),
        },
        properties: {
          contractId: report.contractId,
          network: report.network,
          observedCalls: row.observedCalls,
          trafficSharePct: row.trafficSharePct,
          status: row.status,
        },
      });
    }
  }

  // Guarantee SARIF never emits zero results when the CI gate failed (e.g. empty scan or minCoveragePct)
  if (!report.ciPassed && results.length === 0) {
    results.push({
      ruleId: 'SYZYGY_GATE_FAILURE',
      level: 'error',
      message: {
        text: report.failReasons.join(' | '),
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri: `soroban/${report.network}/${report.contractId}`,
            },
          },
        },
      ],
      partialFingerprints: {
        primaryLocationLineHash: fingerprintFor([
          'SYZYGY_GATE_FAILURE',
          report.network,
          report.contractId,
          ...report.failReasons,
        ]),
      },
      properties: {
        contractId: report.contractId,
        network: report.network,
        failReasons: report.failReasons,
      },
    });
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'syzygy',
            version: '0.1.0',
            informationUri: 'https://github.com/kangmochi/syzygy-stellar',
            rules: [
              {
                id: 'SYZYGY_UNTESTED_FUNCTION',
                name: 'UntestedObservedFunction',
                shortDescription: {
                  text: 'Observed contract function has no test coverage',
                },
                fullDescription: {
                  text:
                    'A function observed in live Soroban network traffic has no ' +
                    'corresponding coverage in the local TypeScript test suite.',
                },
                helpUri: 'https://github.com/kangmochi/syzygy-stellar#cli-usage',
                defaultConfiguration: { level: 'warning' },
              },
              {
                id: 'SYZYGY_UNKNOWN_DYNAMIC_FUNCTION',
                name: 'UnknownDynamicObservedFunction',
                shortDescription: {
                  text: 'Observed contract function could not be statically verified due to dynamic calls',
                },
                fullDescription: {
                  text:
                    'Dynamic invocation expressions prevented static verification; supply a runtime manifest via RuntimeCoverageRecorder.',
                },
                helpUri: 'https://github.com/kangmochi/syzygy-stellar#runtime-coverage-recorder-for-exact-ci-proof',
                defaultConfiguration: { level: 'warning' },
              },
              {
                id: 'SYZYGY_UNCONFIRMED_RUNTIME_FUNCTION',
                name: 'UnconfirmedRuntimeCoverage',
                shortDescription: {
                  text: 'Observed contract function lacks runtime-confirmed coverage proof',
                },
                fullDescription: {
                  text:
                    'Only heuristic static AST references were found, but --fail-on untested-runtime requires a runtime coverage manifest.',
                },
                helpUri: 'https://github.com/kangmochi/syzygy-stellar#runtime-coverage-recorder-for-exact-ci-proof',
                defaultConfiguration: { level: 'error' },
              },
              {
                id: 'SYZYGY_GATE_FAILURE',
                name: 'CoverageGateFailure',
                shortDescription: {
                  text: 'Syzygy CI coverage gate failed',
                },
                fullDescription: {
                  text:
                    'A Syzygy CI gate policy (such as empty-scan protection or minimum coverage threshold) failed.',
                },
                helpUri: 'https://github.com/kangmochi/syzygy-stellar#cli-usage',
                defaultConfiguration: { level: 'error' },
              },
            ],
          },
        },
        results,
        properties: {
          ciPassed: report.ciPassed,
          exitCode: report.exitCode,
          summary: report.summary,
          failReasons: report.failReasons,
        },
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

/**
 * Renders a CheckReport in the requested format.
 */
export function formatCheckReport(report: CheckReport, format: ReportFormat): string {
  switch (format) {
    case 'table':
      return formatTable(report);
    case 'json':
      return JSON.stringify(report, null, 2);
    case 'sarif':
      return formatSarif(report);
    default: {
      const exhaustive: never = format;
      throw new Error(`Unknown report format: ${String(exhaustive)}`);
    }
  }
}
