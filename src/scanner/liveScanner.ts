import { StrKey } from '@stellar/stellar-sdk';
import type {
  CallKind,
  EvidenceTx,
  NetworkName,
  ObservedEvent,
  ObservedFunction,
  ScanOptions,
  ScanReport,
} from '../types.js';
import { SyzygyRpcClient, type RpcEventResponse } from '../rpc/client.js';
import { extractContractSpec } from '../spec/extractor.js';

type JsonObject = Record<string, unknown>;

export interface RootCall {
  contractId: string;
  functionName: string;
}

interface FunctionAggregate {
  observedCalls: number;
  directCalls: number;
  subCalls: number;
  sampleTxs: EvidenceTx[];
  sampleHashes: Set<string>;
}

interface EventAggregate {
  observedCount: number;
  sampleTxs: EvidenceTx[];
  sampleHashes: Set<string>;
}

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function objectAt(value: unknown, ...path: string[]): JsonObject | undefined {
  let current = asObject(value);
  for (const key of path) current = asObject(current?.[key]);
  return current;
}

export function extractRootCalls(envelopeJson: unknown): RootCall[] {
  const envelope = asObject(envelopeJson);
  const transaction =
    objectAt(envelope, 'tx', 'tx') ??
    objectAt(envelope, 'tx_fee_bump', 'tx', 'inner_tx', 'tx', 'tx') ??
    objectAt(envelope, 'fee_bump', 'tx', 'inner_tx', 'tx', 'tx');
  const operations = transaction?.operations;
  if (!Array.isArray(operations)) return [];

  const calls: RootCall[] = [];
  for (const operation of operations) {
    const invoke = objectAt(operation, 'body', 'invoke_host_function', 'host_function', 'invoke_contract');
    const contractId = invoke?.contract_address;
    const functionName = invoke?.function_name;
    if (typeof contractId === 'string' && typeof functionName === 'string') {
      calls.push({ contractId, functionName });
    }
  }
  return calls;
}

function diagnosticContractId(topic: unknown): string | undefined {
  const bytes = asObject(topic)?.bytes;
  if (typeof bytes !== 'string' || !/^[0-9a-fA-F]{64}$/.test(bytes)) return undefined;
  return StrKey.encodeContract(Uint8Array.from(Buffer.from(bytes, 'hex')));
}

export function extractDiagnosticCalls(diagnosticEventsJson: unknown): RootCall[] {
  if (!Array.isArray(diagnosticEventsJson)) return [];

  const calls: RootCall[] = [];
  for (const diagnosticEvent of diagnosticEventsJson) {
    const topics = objectAt(diagnosticEvent, 'event', 'body', 'v0')?.topics;
    if (!Array.isArray(topics) || topics.length < 3) continue;
    if (asObject(topics[0])?.symbol !== 'fn_call') continue;

    const contractId = diagnosticContractId(topics[1]);
    const functionName = asObject(topics[2])?.symbol;
    if (contractId !== undefined && typeof functionName === 'string') {
      calls.push({ contractId, functionName });
    }
  }
  return calls;
}

function eventTopicKey(event: RpcEventResponse): string {
  if (Array.isArray(event.topicJson)) return JSON.stringify(event.topicJson);
  if (Array.isArray(event.topic)) return event.topic.join('|');
  return '[]';
}

function evidenceTx(
  txHash: string,
  ledger: number,
  callKind: CallKind,
  network: NetworkName,
): EvidenceTx {
  const networkPath = network === 'mainnet' ? 'public' : 'testnet';
  return {
    txHash,
    ledger,
    callKind,
    explorerUrl: `https://stellar.expert/explorer/${networkPath}/tx/${txHash}`,
  };
}

function addSample(
  aggregate: { sampleTxs: EvidenceTx[]; sampleHashes: Set<string> },
  sample: EvidenceTx,
): void {
  if (aggregate.sampleTxs.length >= 5 || aggregate.sampleHashes.has(sample.txHash)) return;
  aggregate.sampleHashes.add(sample.txHash);
  aggregate.sampleTxs.push(sample);
}

function recordFunctionCall(
  functions: Map<string, FunctionAggregate>,
  functionName: string,
  kind: CallKind,
  sample: EvidenceTx,
): void {
  let aggregate = functions.get(functionName);
  if (aggregate === undefined) {
    aggregate = {
      observedCalls: 0,
      directCalls: 0,
      subCalls: 0,
      sampleTxs: [],
      sampleHashes: new Set<string>(),
    };
    functions.set(functionName, aggregate);
  }
  aggregate.observedCalls += 1;
  if (kind === 'direct') aggregate.directCalls += 1;
  else aggregate.subCalls += 1;
  addSample(aggregate, sample);
}

function normalizeTxHashes(txHashes: string[] | undefined): string[] {
  const unique = new Set<string>();
  for (const txHash of txHashes ?? []) {
    const normalized = txHash.trim().toLowerCase();
    if (normalized.length > 0) unique.add(normalized);
  }
  return [...unique];
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(1, Math.floor(value)) : fallback;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index] as T, index);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker()),
  );
  return results;
}

export async function scanContractTraffic(
  options: ScanOptions,
  rpcClient?: SyzygyRpcClient,
): Promise<ScanReport> {
  if (!StrKey.isValidContract(options.contractId)) {
    throw new TypeError(`Invalid Stellar contract ID: ${options.contractId}`);
  }

  const rpc = rpcClient ?? new SyzygyRpcClient(options.network, options.rpcUrl);
  const health = await rpc.getHealth();
  const endLedger = health.latestLedger;
  const requestedWindow = Number.isFinite(options.windowLedgers)
    ? Math.max(0, Math.floor(options.windowLedgers ?? 10_000))
    : 10_000;
  const startLedger = Math.min(endLedger, Math.max(health.oldestLedger, endLedger - requestedWindow));
  const maxEvents = positiveInteger(options.maxEvents, 200);
  const maxTransactions = positiveInteger(options.maxTransactions, 40);
  const includeSubCalls = options.includeSubCalls !== false;
  const warnings: string[] = [];

  if (startLedger > health.latestLedger - requestedWindow) {
    warnings.push('Requested ledger window exceeds RPC retention; scan started at the oldest available ledger.');
  }

  const suppliedTxHashes = normalizeTxHashes(options.txHashes);
  const suppliedTxHashSet = new Set(suppliedTxHashes);
  const eventTxHashes = new Set<string>();
  const seenEventIds = new Set<string>();
  const observedEvents = new Map<string, EventAggregate>();
  let eventsInspected = 0;
  let eventDiscoveryTruncated = false;

  // When explicit --tx hashes are supplied, operate in pure tx-list mode (do not dilute with getEvents)
  if (suppliedTxHashes.length === 0) {
    let cursor: string | undefined;
    const eventPageLimit = 100;

    try {
      do {
        const page = await rpc.getEvents({
          ...(cursor === undefined
            ? { startLedger, endLedger: endLedger + 1 }
            : { cursor }),
          filters: [{ type: 'contract', contractIds: [options.contractId] }],
          pagination: { limit: eventPageLimit },
          xdrFormat: 'json',
        });

        for (const event of page.events) {
          if (typeof event.id === 'string' && event.id.length > 0) {
            if (seenEventIds.has(event.id)) continue;
            seenEventIds.add(event.id);
          }
          if (eventsInspected >= maxEvents) {
            eventDiscoveryTruncated = true;
            break;
          }
          eventsInspected += 1;
          if (typeof event.txHash === 'string' && event.txHash.length > 0) {
            eventTxHashes.add(event.txHash.toLowerCase());
          }
          if (event.contractId === options.contractId) {
            const topicKey = eventTopicKey(event);
            let aggregate = observedEvents.get(topicKey);
            if (aggregate === undefined) {
              aggregate = { observedCount: 0, sampleTxs: [], sampleHashes: new Set<string>() };
              observedEvents.set(topicKey, aggregate);
            }
            aggregate.observedCount += 1;
            addSample(aggregate, evidenceTx(event.txHash, event.ledger, 'direct', options.network));
          }
        }

        const nextCursor = page.cursor;
        if (eventTxHashes.size >= maxTransactions) {
          eventDiscoveryTruncated = true;
          break;
        }
        if (eventsInspected >= maxEvents) {
          eventDiscoveryTruncated ||= page.events.length >= eventPageLimit && nextCursor.length > 0;
          break;
        }
        if (page.events.length < eventPageLimit || nextCursor.length === 0 || nextCursor === cursor) break;
        cursor = nextCursor;
      } while (true);
    } catch (error) {
      warnings.push(
        `Event discovery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (eventDiscoveryTruncated) {
    warnings.push(
      `Event discovery reached maxEvents=${maxEvents} or maxTransactions=${maxTransactions}; additional events may exist.`,
    );
  }

  const finalTxHashes = (
    suppliedTxHashes.length > 0 ? suppliedTxHashes : [...eventTxHashes]
  ).slice(0, maxTransactions);

  if (suppliedTxHashes.length > maxTransactions) {
    warnings.push(
      `Supplied transaction list exceeded maxTransactions=${maxTransactions}; extra hashes were not inspected.`,
    );
  }

  const hasEventTransactions = finalTxHashes.some((txHash) => eventTxHashes.has(txHash));
  const hasSuppliedTransactions = suppliedTxHashes.length > 0;
  const discoveryMethod: ScanReport['discoveryMethod'] =
    hasEventTransactions && hasSuppliedTransactions
      ? 'hybrid'
      : hasSuppliedTransactions
        ? 'tx-list'
        : 'event-anchored';

  const functions = new Map<string, FunctionAggregate>();
  const inspectedTxHashes = new Set<string>();
  const txCallKinds = new Map<string, CallKind>();
  let diagnosticEventsAvailable = false;
  let transactionsInspected = 0;
  let failedTransactions = 0;

  await mapWithConcurrency(finalTxHashes, 5, async (txHash) => {
    try {
      const transaction = await rpc.getTransactionJson(txHash);
      if (transaction.status === 'NOT_FOUND') {
        warnings.push(`Transaction ${txHash} was not found on ${options.network}.`);
        return;
      }

      transactionsInspected += 1;
      inspectedTxHashes.add(txHash);
      if (transaction.status === 'FAILED') failedTransactions += 1;
      if (Array.isArray(transaction.diagnosticEventsJson)) diagnosticEventsAvailable = true;

      const resolvedHash = (transaction.txHash || txHash).toLowerCase();
      const resolvedLedger = transaction.ledger ?? 0;
      const directSample = evidenceTx(resolvedHash, resolvedLedger, 'direct', options.network);
      const subSample = evidenceTx(resolvedHash, resolvedLedger, 'sub_call', options.network);

      const rootCalls = extractRootCalls(transaction.envelopeJson);
      const directCalls = rootCalls.filter((call) => call.contractId === options.contractId);

      for (const call of directCalls) {
        recordFunctionCall(functions, call.functionName, 'direct', directSample);
        txCallKinds.set(resolvedHash, 'direct');
      }

      if (includeSubCalls) {
        const diagnosticCalls = extractDiagnosticCalls(transaction.diagnosticEventsJson);
        const remainingRootCounts = new Map<string, number>();
        for (const root of rootCalls) {
          const key = `${root.contractId}:${root.functionName}`;
          remainingRootCounts.set(key, (remainingRootCounts.get(key) ?? 0) + 1);
        }

        for (const call of diagnosticCalls) {
          const key = `${call.contractId}:${call.functionName}`;
          const rootCount = remainingRootCounts.get(key) ?? 0;
          if (rootCount > 0) {
            remainingRootCounts.set(key, rootCount - 1);
            continue;
          }
          if (call.contractId === options.contractId) {
            recordFunctionCall(functions, call.functionName, 'sub_call', subSample);
            if (!txCallKinds.has(resolvedHash)) {
              txCallKinds.set(resolvedHash, 'sub_call');
            }
          }
        }
      }
    } catch (error) {
      warnings.push(
        `Failed to inspect transaction ${txHash}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  // Align observedEvents sample callKind with actual tx inspection results
  for (const aggregate of observedEvents.values()) {
    for (const sample of aggregate.sampleTxs) {
      const resolvedKind = txCallKinds.get(sample.txHash.toLowerCase());
      if (resolvedKind !== undefined) {
        sample.callKind = resolvedKind;
      }
    }
  }

  const spec = await extractContractSpec(rpc, options.contractId, options.network);
  if (spec.status === 'SPEC_UNAVAILABLE') {
    warnings.push(`Contract spec unavailable: ${spec.reason ?? 'unknown reason'}`);
  }

  const allSuppliedInspected =
    suppliedTxHashes.length > 0 &&
    suppliedTxHashes.length <= maxTransactions &&
    suppliedTxHashes.every((txHash) => inspectedTxHashes.has(txHash));
  const coverageStatus: ScanReport['coverageStatus'] =
    discoveryMethod === 'tx-list' && allSuppliedInspected
      ? 'COMPLETE_FOR_TX_INPUT'
      : 'PARTIAL_EVENT_ANCHORED';

  if (suppliedTxHashes.some((txHash) => !inspectedTxHashes.has(txHash))) {
    warnings.push(
      'One or more supplied transaction hashes were not found or could not be inspected; tx-input coverage is incomplete.',
    );
  }
  if (failedTransactions > 0) {
    warnings.push(
      `${failedTransactions} failed transaction(s) were inspected; call counts represent attempts, not successful completion.`,
    );
  }

  const observedFunctions: ObservedFunction[] = [...functions.entries()]
    .map(([name, aggregate]) => ({
      name,
      observedCalls: aggregate.observedCalls,
      directCalls: aggregate.directCalls,
      subCalls: aggregate.subCalls,
      sampleTxs: aggregate.sampleTxs,
    }))
    .sort((left, right) => right.observedCalls - left.observedCalls || left.name.localeCompare(right.name));

  const observedEventList: ObservedEvent[] = [...observedEvents.entries()]
    .map(([topicKey, aggregate]) => ({
      topicKey,
      observedCount: aggregate.observedCount,
      sampleTxs: aggregate.sampleTxs,
    }))
    .sort((left, right) => right.observedCount - left.observedCount || left.topicKey.localeCompare(right.topicKey));

  if (discoveryMethod === 'event-anchored') {
    warnings.push(
      'Event-anchored discovery is partial: invocations that emit no matching event are not discovered.',
    );
  }
  if (!diagnosticEventsAvailable) {
    warnings.push('RPC did not return diagnostic events; sub-contract calls could not be counted.');
  } else if (!includeSubCalls) {
    warnings.push('Sub-contract call scanning was disabled by request.');
  }

  return {
    schemaVersion: '1.0.0',
    tool: 'syzygy',
    generatedAt: new Date().toISOString(),
    network: options.network,
    contractId: options.contractId,
    rpcEndpointUsed: rpc.getActiveEndpoint(),
    rpcHealth: health,
    window: {
      startLedger,
      endLedger,
      ledgersScanned: Math.max(0, endLedger - startLedger + 1),
    },
    discoveryMethod,
    coverageStatus,
    diagnosticEventsAvailable,
    spec,
    transactionsInspected,
    eventsInspected,
    observedFunctions,
    unobservedSpecFunctions: spec.functions
      .map((fn) => fn.name)
      .filter((name) => !functions.has(name)),
    observedEvents: observedEventList,
    warnings,
  };
}
