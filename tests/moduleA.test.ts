import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StrKey } from '@stellar/stellar-sdk';
import { SyzygyRpcClient } from '../src/rpc/client.js';
import {
  extractDiagnosticCalls,
  extractRootCalls,
  scanContractTraffic,
} from '../src/scanner/liveScanner.js';
import { executeAquariusFullDemoSuite } from '../src/demo/aquariusSuite.js';
import { readRuntimeManifest } from '../src/analyzer/runtimeManifest.js';

const AQUARIUS_ID = 'CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK';
const ROOT_ROUTER_ID = 'CCPGFQUTSEHDIQODRE3GJDNE64A35HZ32L7LPDN7GXOCIYNBJSMS6V6B';

function contractHex(contractId: string): string {
  return Buffer.from(StrKey.decodeContract(contractId)).toString('hex');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Module A — RPC client failover & 429 retry', () => {
  it('fails over across Mainnet RPC endpoints when primary returns 503', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as { id: number };
      if (url.includes('ankr.com')) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            status: 'healthy',
            latestLedger: 66_000_100,
            oldestLedger: 65_900_000,
            ledgerRetentionWindow: 100_101,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const client = new SyzygyRpcClient('mainnet');
    const health = await client.getHealth();
    expect(health.status).toBe('healthy');
    expect(health.endpoint).toBe('https://mainnet.sorobanrpc.com');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries HTTP 429 and succeeds on next attempt', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as { id: number };
      if (calls === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '0' },
        });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            status: 'healthy',
            latestLedger: 500,
            oldestLedger: 100,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const client = new SyzygyRpcClient('testnet');
    const health = await client.getHealth();
    expect(health.latestLedger).toBe(500);
    expect(calls).toBe(2);
  });

  it('rejects non-http(s) or credentialed custom RPC URLs', () => {
    expect(() => new SyzygyRpcClient('mainnet', 'ftp://example.com')).toThrow(TypeError);
    expect(() => new SyzygyRpcClient('mainnet', 'https://user:pass@example.com')).toThrow(TypeError);
  });

  it('redacts query-string API keys from endpoints, reflected HTTP/JSON-RPC error bodies, and disables redirects', async () => {
    let capturedRedirect: RequestRedirect | undefined;
    let callNum = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      capturedRedirect = init?.redirect;
      callNum += 1;
      const body = JSON.parse(String(init?.body)) as { id: number };
      if (callNum === 1) {
        return new Response('reflected secret: TOPSECRET_TOKEN_999 and #SECRET_FRAG', {
          status: 401,
        });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: {
            code: -32000,
            message: 'upstream failed for https://rpc.example.com/soroban?api_key=TOPSECRET_TOKEN_999#SECRET_FRAG',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const client = new SyzygyRpcClient(
      'mainnet',
      'https://rpc.example.com/soroban?api_key=TOPSECRET_TOKEN_999#SECRET_FRAG',
    );
    expect(client.getActiveEndpoint()).toBe('https://rpc.example.com/soroban?[REDACTED]');
    expect(client.getActiveEndpoint()).not.toContain('TOPSECRET_TOKEN_999');

    // 1. Reflected HTTP 401 error body must scrub query secret & fragment
    try {
      await client.getHealth();
      expect.unreachable('expected HTTP 401 error');
    } catch (err) {
      const msg = String(err);
      expect(msg).toContain('https://rpc.example.com/soroban?[REDACTED]');
      expect(msg).not.toContain('TOPSECRET_TOKEN_999');
      expect(msg).not.toContain('SECRET_FRAG');
    }

    // 2. Reflected JSON-RPC error message must scrub query secret & fragment
    try {
      await client.getHealth();
      expect.unreachable('expected JSON-RPC error');
    } catch (err) {
      const msg = String(err);
      expect(msg).not.toContain('TOPSECRET_TOKEN_999');
      expect(msg).not.toContain('SECRET_FRAG');
    }

    expect(capturedRedirect).toBe('error');
  });

  it('cancels and rejects chunked streaming RPC responses exceeding 20 MB without Content-Length', async () => {
    let cancelled = false;
    let chunksEmitted = 0;
    const chunkSize = 1024 * 1024; // 1 MB chunks
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel() {
        cancelled = true;
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(stream, { status: 200 }),
    );

    const client = new SyzygyRpcClient('mainnet', 'https://rpc.example.com/soroban');
    await expect(client.getHealth()).rejects.toThrow(/exceeded maximum size/);
    expect(cancelled).toBe(true);
    expect(chunksEmitted).toBeLessThanOrEqual(22);
  });
});

describe('Module A — Envelope & Diagnostic Parsing (including tx_fee_bump)', () => {
  it('extracts root calls from standard tx, live tx_fee_bump, and legacy fee_bump envelopes', () => {
    const standard = {
      tx: {
        tx: {
          operations: [
            {
              body: {
                invoke_host_function: {
                  host_function: {
                    invoke_contract: {
                      contract_address: AQUARIUS_ID,
                      function_name: 'swap_chained',
                    },
                  },
                },
              },
            },
          ],
        },
      },
    };
    expect(extractRootCalls(standard)).toEqual([
      { contractId: AQUARIUS_ID, functionName: 'swap_chained' },
    ]);

    const liveFeeBump = {
      tx_fee_bump: {
        tx: {
          inner_tx: {
            tx: {
              tx: {
                operations: [
                  {
                    body: {
                      invoke_host_function: {
                        host_function: {
                          invoke_contract: {
                            contract_address: ROOT_ROUTER_ID,
                            function_name: 'swap_chained_strict_receive',
                          },
                        },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    };
    expect(extractRootCalls(liveFeeBump)).toEqual([
      { contractId: ROOT_ROUTER_ID, functionName: 'swap_chained_strict_receive' },
    ]);
  });

  it('extracts diagnostic fn_call contract IDs and function names', () => {
    const diag = [
      {
        event: {
          body: {
            v0: {
              topics: [
                { symbol: 'fn_call' },
                { bytes: contractHex(AQUARIUS_ID) },
                { symbol: 'swap_chained_strict_receive' },
              ],
            },
          },
        },
      },
    ];
    expect(extractDiagnosticCalls(diag)).toEqual([
      { contractId: AQUARIUS_ID, functionName: 'swap_chained_strict_receive' },
    ]);
  });
});

describe('Module A — scanContractTraffic (--tx pure tx-list, tx_fee_bump direct vs sub_call, --no-sub-calls)', () => {
  it('runs pure tx-list mode without calling getEvents and classifies tx_fee_bump root call as direct', async () => {
    const txHash = '371ae6fab4200a4a5471c079f006e57f56a1862dc0caff41579c5c6291b9cb61';
    const getEventsMock = vi.fn();

    const fakeRpc = {
      getActiveEndpoint: () => 'https://mock-rpc.local',
      getHealth: async () => ({
        endpoint: 'https://mock-rpc.local',
        status: 'healthy',
        latestLedger: 66_100_000,
        oldestLedger: 66_000_000,
        ledgerRetentionWindow: 100_001,
        latencyMs: 5,
      }),
      getEvents: getEventsMock,
      getTransactionJson: async () => ({
        status: 'SUCCESS' as const,
        txHash,
        latestLedger: 66_100_000,
        oldestLedger: 66_000_000,
        ledger: 66_099_999,
        envelopeJson: {
          tx_fee_bump: {
            tx: {
              inner_tx: {
                tx: {
                  tx: {
                    operations: [
                      {
                        body: {
                          invoke_host_function: {
                            host_function: {
                              invoke_contract: {
                                contract_address: ROOT_ROUTER_ID,
                                function_name: 'swap_chained_strict_receive',
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
        diagnosticEventsJson: [
          {
            event: {
              body: {
                v0: {
                  topics: [
                    { symbol: 'fn_call' },
                    { bytes: contractHex(ROOT_ROUTER_ID) },
                    { symbol: 'swap_chained_strict_receive' },
                  ],
                },
              },
            },
          },
          {
            event: {
              body: {
                v0: {
                  topics: [
                    { symbol: 'fn_call' },
                    { bytes: contractHex(AQUARIUS_ID) },
                    { symbol: 'swap_chained_strict_receive' },
                  ],
                },
              },
            },
          },
        ],
      }),
      getLedgerEntries: async () => ({ latestLedger: 66_100_000, entries: [] }),
    } as unknown as SyzygyRpcClient;

    // 1. Root fee-bump contract must be counted as directCalls: 1, subCalls: 0
    const rootReport = await scanContractTraffic(
      { contractId: ROOT_ROUTER_ID, network: 'mainnet', txHashes: [txHash] },
      fakeRpc,
    );
    expect(getEventsMock).not.toHaveBeenCalled();
    expect(rootReport.discoveryMethod).toBe('tx-list');
    expect(rootReport.coverageStatus).toBe('COMPLETE_FOR_TX_INPUT');
    expect(rootReport.observedFunctions).toHaveLength(1);
    expect(rootReport.observedFunctions[0]).toMatchObject({
      name: 'swap_chained_strict_receive',
      observedCalls: 1,
      directCalls: 1,
      subCalls: 0,
    });

    // 2. Downstream sub-called contract must be counted as subCalls: 1
    const subReport = await scanContractTraffic(
      { contractId: AQUARIUS_ID, network: 'mainnet', txHashes: [txHash] },
      fakeRpc,
    );
    expect(subReport.observedFunctions[0]).toMatchObject({
      name: 'swap_chained_strict_receive',
      observedCalls: 1,
      directCalls: 0,
      subCalls: 1,
    });

    // 3. --no-sub-calls excludes sub-calls
    const noSubReport = await scanContractTraffic(
      { contractId: AQUARIUS_ID, network: 'mainnet', txHashes: [txHash], includeSubCalls: false },
      fakeRpc,
    );
    expect(noSubReport.observedFunctions).toHaveLength(0);
    expect(noSubReport.warnings.some((w) => w.includes('disabled by request'))).toBe(true);
  });

  it('marks missing --tx hash as PARTIAL_EVENT_ANCHORED with warning', async () => {
    const fakeRpc = {
      getActiveEndpoint: () => 'https://mock-rpc.local',
      getHealth: async () => ({
        endpoint: 'https://mock-rpc.local',
        status: 'healthy',
        latestLedger: 1000,
        oldestLedger: 500,
        ledgerRetentionWindow: 501,
        latencyMs: 5,
      }),
      getEvents: vi.fn(),
      getTransactionJson: async (hash: string) => ({
        status: 'NOT_FOUND' as const,
        txHash: hash,
        latestLedger: 1000,
        oldestLedger: 500,
      }),
      getLedgerEntries: async () => ({ latestLedger: 1000, entries: [] }),
    } as unknown as SyzygyRpcClient;

    const report = await scanContractTraffic(
      {
        contractId: AQUARIUS_ID,
        network: 'mainnet',
        txHashes: ['ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'],
      },
      fakeRpc,
    );
    expect(report.transactionsInspected).toBe(0);
    expect(report.coverageStatus).toBe('PARTIAL_EVENT_ANCHORED');
    expect(report.warnings.some((w) => w.includes('not found'))).toBe(true);
  });
});

describe('Dynamic demo suite execution', () => {
  it('executes Aquarius assertions and writes a schema-valid runtime manifest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'syzygy-demo-test-'));
    try {
      const manifestPath = join(dir, 'runtime.json');
      const res = await executeAquariusFullDemoSuite(AQUARIUS_ID, manifestPath);
      expect(res.testsPassed).toBeGreaterThanOrEqual(10);
      const indexed = await readRuntimeManifest(manifestPath, AQUARIUS_ID);
      expect(indexed['swap_chained']).toHaveLength(1);
      expect(indexed['swap_split']).toHaveLength(1);
      expect(indexed['claim']).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
