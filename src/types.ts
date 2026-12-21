/**
 * Syzygy — Shared TypeScript Contract between Module A (RPC/Spec/Scanner) and Module B (Analyzer/Diff/Reporters).
 * DO NOT break these interfaces without coordinating with the Mandor.
 */

export type NetworkName = 'mainnet' | 'testnet';

export interface RpcEndpointConfig {
  url: string;
  label: string;
}

export interface RpcHealthInfo {
  endpoint: string;
  status: string;
  latestLedger: number;
  oldestLedger: number;
  ledgerRetentionWindow: number;
  latencyMs: number;
}

export interface SpecFunction {
  name: string;
  inputs: Array<{ name: string; type: string }>;
  outputs: string[];
  doc?: string;
}

export interface SpecEvent {
  name: string;
  prefixTopics: string[];
  params: Array<{ name: string; type: string }>;
}

export type SpecStatus = 'LOADED' | 'SPEC_UNAVAILABLE';

export interface ContractSpecReport {
  contractId: string;
  network: NetworkName;
  status: SpecStatus;
  wasmHash?: string;
  specBytes?: number;
  functions: SpecFunction[];
  events: SpecEvent[];
  reason?: string;
}

export type CallKind = 'direct' | 'sub_call';

export interface EvidenceTx {
  txHash: string;
  ledger: number;
  callKind: CallKind;
  explorerUrl: string;
}

export interface ObservedFunction {
  name: string;
  observedCalls: number;
  directCalls: number;
  subCalls: number;
  sampleTxs: EvidenceTx[];
}

export interface ObservedEvent {
  topicKey: string;
  observedCount: number;
  sampleTxs: EvidenceTx[];
}

export type DiscoveryMethod = 'event-anchored' | 'tx-list' | 'hybrid';

export type ScanCoverageStatus =
  | 'PARTIAL_EVENT_ANCHORED'
  | 'COMPLETE_FOR_TX_INPUT';

export interface ScanOptions {
  contractId: string;
  network: NetworkName;
  rpcUrl?: string;
  windowLedgers?: number;
  maxEvents?: number;
  maxTransactions?: number;
  txHashes?: string[];
  includeSubCalls?: boolean;
}

export interface ScanReport {
  schemaVersion: '1.0.0';
  tool: 'syzygy';
  generatedAt: string;
  network: NetworkName;
  contractId: string;
  rpcEndpointUsed: string;
  rpcHealth: RpcHealthInfo;
  window: {
    startLedger: number;
    endLedger: number;
    ledgersScanned: number;
  };
  discoveryMethod: DiscoveryMethod;
  coverageStatus: ScanCoverageStatus;
  diagnosticEventsAvailable: boolean;
  spec: ContractSpecReport;
  transactionsInspected: number;
  eventsInspected: number;
  observedFunctions: ObservedFunction[];
  unobservedSpecFunctions: string[];
  observedEvents: ObservedEvent[];
  warnings: string[];
}

export type TestMatchStatus =
  | 'COVERED_RUNTIME'
  | 'COVERED_STATIC_AST'
  | 'UNTESTED'
  | 'UNKNOWN_DYNAMIC';

export interface TestReference {
  filePath: string;
  line: number;
  matchType: 'runtime-manifest' | 'static-ast';
  snippet?: string;
}

export interface RuntimeManifestEntry {
  contractId?: string;
  functionName: string;
  testFile: string;
  testName?: string;
  line?: number;
}

export interface RuntimeManifest {
  schemaVersion: '1.0.0';
  generatedAt: string;
  entries: RuntimeManifestEntry[];
}

export interface AnalyzeOptions {
  testsDir?: string;
  manifestPath?: string;
  contractId?: string;
}

export interface TestAnalysisReport {
  testsDir?: string;
  manifestPath?: string;
  filesScanned: number;
  coveredByRuntime: Record<string, TestReference[]>;
  coveredByStaticAst: Record<string, TestReference[]>;
  dynamicCalls: Array<{
    filePath: string;
    line: number;
    expression: string;
  }>;
  warnings: string[];
}

export type CoveragePriority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'IDLE';

export interface FunctionCoverageRow {
  functionName: string;
  inSpec: boolean;
  observedCalls: number;
  directCalls: number;
  subCalls: number;
  trafficSharePct: number;
  status: TestMatchStatus;
  priority: CoveragePriority;
  testReferences: TestReference[];
  sampleTxs: EvidenceTx[];
}

export type FailOnMode = 'none' | 'untested' | 'untested-runtime';

export interface CheckOptions {
  failOn: FailOnMode;
  minCoveragePct?: number;
  allowEmpty?: boolean;
}

export interface CheckSummary {
  totalSpecFunctions: number;
  totalObservedFunctions: number;
  coveredObservedFunctions: number;
  untestedObservedFunctions: number;
  unknownDynamicFunctions: number;
  unobservedSpecFunctions: number;
  observedFunctionCoveragePct: number;
  weightedTrafficCoveragePct: number;
}

export interface CheckReport {
  schemaVersion: '1.0.0';
  tool: 'syzygy';
  generatedAt: string;
  network: NetworkName;
  contractId: string;
  rpcEndpointUsed: string;
  discoveryMethod: DiscoveryMethod;
  coverageStatus: ScanCoverageStatus;
  diagnosticEventsAvailable: boolean;
  summary: CheckSummary;
  rows: FunctionCoverageRow[];
  unobservedSpecFunctions: string[];
  dynamicCallWarnings: TestAnalysisReport['dynamicCalls'];
  warnings: string[];
  ciPassed: boolean;
  exitCode: 0 | 1;
  failReasons: string[];
}

export type ReportFormat = 'table' | 'json' | 'sarif';
