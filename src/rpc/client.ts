import { xdr } from '@stellar/stellar-sdk';
import type { NetworkName, RpcHealthInfo } from '../types.js';

const MAINNET_ENDPOINTS = [
  'https://rpc.ankr.com/stellar_soroban',
  'https://mainnet.sorobanrpc.com',
  'https://soroban-rpc.mainnet.stellar.gateway.fm',
] as const;

const TESTNET_ENDPOINT = 'https://soroban-testnet.stellar.org';
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_RATE_LIMIT_ATTEMPTS = 4;
export const MAX_RPC_RESPONSE_BYTES = 20 * 1024 * 1024; // 20 MB cap against oversized RPC payloads
const MAX_ERROR_BODY_BYTES = 2_048;
const MAX_ERROR_BODY_CHARS = 200;

export interface RpcHealthResponse {
  status: string;
  latestLedger: number;
  oldestLedger: number;
  ledgerRetentionWindow?: number;
}

export interface RpcEventFilter {
  type?: 'contract' | 'system';
  contractIds?: string[];
  topics?: string[][];
}

export interface GetEventsParams {
  startLedger?: number;
  endLedger?: number;
  filters: RpcEventFilter[];
  cursor?: string;
  pagination?: {
    limit?: number;
    cursor?: string;
  };
  xdrFormat?: 'json' | 'base64';
}

export interface RpcEventResponse {
  id: string;
  type: 'contract' | 'system';
  ledger: number;
  ledgerClosedAt: string;
  transactionIndex: number;
  operationIndex: number;
  txHash: string;
  contractId?: string;
  topicJson?: unknown[];
  valueJson?: unknown;
  topic?: string[];
  value?: string;
}

export interface GetEventsResponse {
  events: RpcEventResponse[];
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
  latestLedgerCloseTime: string;
  oldestLedgerCloseTime: string;
}

export interface GetTransactionJsonResponse {
  status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  txHash: string;
  latestLedger: number;
  oldestLedger: number;
  latestLedgerCloseTime?: string;
  oldestLedgerCloseTime?: string;
  ledger?: number;
  createdAt?: string;
  applicationOrder?: number;
  feeBump?: boolean;
  envelopeJson?: unknown;
  resultJson?: unknown;
  resultMetaJson?: unknown;
  diagnosticEventsJson?: unknown[];
  events?: {
    transactionEventsJson?: unknown[];
    contractEventsJson?: unknown[][];
  };
}

export interface LedgerEntryResult {
  key: xdr.LedgerKey;
  val: xdr.LedgerEntryData;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
}

export interface GetLedgerEntriesResponse {
  entries: LedgerEntryResult[];
  latestLedger: number;
}

interface RawLedgerEntryResult {
  key: string;
  xdr: string;
  lastModifiedLedgerSeq?: number;
  liveUntilLedgerSeq?: number;
}

interface RawGetLedgerEntriesResponse {
  entries?: RawLedgerEntryResult[];
  latestLedger: number;
}

type JsonRpcResponse<T> =
  | { jsonrpc: '2.0'; id: number; result: T }
  | { jsonrpc: '2.0'; id: number; error: { code: number; message?: string; data?: unknown } };

class RpcHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, retryable: boolean, retryAfterMs?: number) {
    super(message);
    this.name = 'RpcHttpError';
    this.status = status;
    this.retryable = retryable;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Redacts query parameters, fragments, and userinfo from an RPC URL
 * before logging, returning in reports, or interpolating into errors.
 */
export function redactRpcUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    const hasQuery = parsed.search.length > 0;
    parsed.search = '';
    parsed.hash = '';
    const base = parsed.toString().replace(/\/$/, '');
    return hasQuery ? `${base}?[REDACTED]` : base;
  } catch {
    return '[INVALID_RPC_URL]';
  }
}

function extractSensitiveTokensFromUrl(rawUrl: string): string[] {
  const tokens = new Set<string>();
  try {
    const parsed = new URL(rawUrl);
    if (parsed.search.length > 1) {
      tokens.add(parsed.search.slice(1));
      for (const [, value] of parsed.searchParams.entries()) {
        if (value.length >= 4) tokens.add(value);
      }
    }
    if (parsed.hash.length > 1) {
      tokens.add(parsed.hash);
      tokens.add(parsed.hash.slice(1));
    }
    if (parsed.password.length > 0) tokens.add(parsed.password);
    if (parsed.username.length > 0) tokens.add(parsed.username);
  } catch {
    // ignore unparseable URL
  }
  // Longest first so composite tokens (e.g. secret#fragment) are scrubbed cleanly
  return [...tokens].sort((a, b) => b.length - a.length);
}

function sanitizeRpcErrorText(rawText: string, endpoint: string, maxChars = MAX_ERROR_BODY_CHARS): string {
  let sanitized = rawText;

  // Scrub any full URLs containing query strings or fragments
  sanitized = sanitized.replace(/https?:\/\/[^\s'"]+[?#][^\s'"]+/g, (match) => redactRpcUrl(match));

  // Scrub any reflected query-param values, fragments, or credentials from the endpoint URL
  for (const token of extractSensitiveTokensFromUrl(endpoint)) {
    if (token.length > 0) {
      sanitized = sanitized.split(token).join('[REDACTED]');
    }
  }

  sanitized = sanitized.replace(/[\r\n]+/g, ' ').trim();
  if (sanitized.length > maxChars) {
    return `${sanitized.slice(0, maxChars)}…`;
  }
  return sanitized;
}

/**
 * Streams a Response body with an enforced cumulative byte cap so chunked
 * or missing-Content-Length payloads cannot exhaust memory.
 */
async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  options: { truncateOnExceed: boolean; safeEndpoint: string },
): Promise<string> {
  const body = response.body;
  if (!body) {
    const text = await response.text();
    const byteLen = Buffer.byteLength(text, 'utf8');
    if (byteLen > maxBytes) {
      if (options.truncateOnExceed) {
        return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
      }
      throw new RpcHttpError(
        `RPC response from ${options.safeEndpoint} exceeded maximum size (${maxBytes} bytes)`,
        0,
        false,
      );
    }
    return text;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;

      if (totalBytes + value.byteLength > maxBytes) {
        if (options.truncateOnExceed) {
          const remaining = maxBytes - totalBytes;
          if (remaining > 0) chunks.push(value.subarray(0, remaining));
          await reader.cancel().catch(() => undefined);
          break;
        }
        await reader.cancel().catch(() => undefined);
        throw new RpcHttpError(
          `RPC response from ${options.safeEndpoint} exceeded maximum size (${maxBytes} bytes)`,
          0,
          false,
        );
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString('utf8');
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - Date.now());
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SyzygyRpcClient {
  private readonly endpoints: string[];
  private activeIndex = 0;
  private requestId = 1;

  constructor(network: NetworkName, rpcUrl?: string) {
    if (rpcUrl !== undefined) {
      const parsed = new URL(rpcUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new TypeError('Soroban RPC URL must use http or https');
      }
      if (parsed.username.length > 0 || parsed.password.length > 0) {
        throw new TypeError('Soroban RPC URL must not contain credentials');
      }
    }
    this.endpoints = rpcUrl ? [rpcUrl] : network === 'mainnet' ? [...MAINNET_ENDPOINTS] : [TESTNET_ENDPOINT];
  }

  /** Returns the active RPC endpoint with query/fragment secrets redacted. */
  getActiveEndpoint(): string {
    const raw = this.endpoints[this.activeIndex] ?? this.endpoints[0] ?? TESTNET_ENDPOINT;
    return redactRpcUrl(raw);
  }

  async getHealth(): Promise<RpcHealthInfo> {
    const startedAt = performance.now();
    const health = await this.request<RpcHealthResponse>('getHealth', {});
    return {
      endpoint: this.getActiveEndpoint(),
      status: health.status,
      latestLedger: health.latestLedger,
      oldestLedger: health.oldestLedger,
      ledgerRetentionWindow:
        health.ledgerRetentionWindow ?? Math.max(0, health.latestLedger - health.oldestLedger + 1),
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  async getEvents(params: GetEventsParams): Promise<GetEventsResponse> {
    const cursor = params.pagination?.cursor ?? params.cursor;
    const limit = params.pagination?.limit;
    const wire: Record<string, unknown> = {
      filters: params.filters,
      xdrFormat: params.xdrFormat ?? 'json',
    };

    const pagination: Record<string, unknown> = {};
    if (cursor !== undefined) {
      pagination.cursor = cursor;
    } else {
      if (params.startLedger !== undefined) wire.startLedger = params.startLedger;
      if (params.endLedger !== undefined) wire.endLedger = params.endLedger;
    }
    if (limit !== undefined) pagination.limit = limit;
    if (Object.keys(pagination).length > 0) {
      wire.pagination = pagination;
    }

    return this.request<GetEventsResponse>('getEvents', wire);
  }

  async getTransactionJson(txHash: string): Promise<GetTransactionJsonResponse> {
    return this.request<GetTransactionJsonResponse>('getTransaction', {
      hash: txHash,
      xdrFormat: 'json',
    });
  }

  async getLedgerEntries(keys: string[]): Promise<GetLedgerEntriesResponse> {
    if (keys.length === 0) throw new TypeError('getLedgerEntries requires at least one ledger key');

    const raw = await this.request<RawGetLedgerEntriesResponse>('getLedgerEntries', {
      keys,
      xdrFormat: 'base64',
    });

    return {
      latestLedger: raw.latestLedger,
      entries: (raw.entries ?? []).map((entry) => {
        const parsed: LedgerEntryResult = {
          key: xdr.LedgerKey.fromXdr(entry.key, 'base64'),
          val: xdr.LedgerEntryData.fromXdr(entry.xdr, 'base64'),
        };
        if (entry.lastModifiedLedgerSeq !== undefined) parsed.lastModifiedLedgerSeq = entry.lastModifiedLedgerSeq;
        if (entry.liveUntilLedgerSeq !== undefined) parsed.liveUntilLedgerSeq = entry.liveUntilLedgerSeq;
        return parsed;
      }),
    };
  }

  private async request<T>(method: string, params: unknown): Promise<T> {
    const startIndex = this.activeIndex;
    let lastError: unknown;

    for (let offset = 0; offset < this.endpoints.length; offset += 1) {
      const endpointIndex = (startIndex + offset) % this.endpoints.length;
      const endpoint = this.endpoints[endpointIndex];
      if (endpoint === undefined) continue;

      for (let attempt = 1; attempt <= MAX_RATE_LIMIT_ATTEMPTS; attempt += 1) {
        try {
          const result = await this.post<T>(endpoint, method, params);
          this.activeIndex = endpointIndex;
          return result;
        } catch (error) {
          lastError = error;
          if (error instanceof RpcHttpError && !error.retryable) throw error;
          if (error instanceof RpcHttpError && error.status === 429 && attempt < MAX_RATE_LIMIT_ATTEMPTS) {
            const backoffMs = Math.min(250 * 2 ** (attempt - 1), 4_000);
            const retryAfterMs = error.retryAfterMs === undefined ? 0 : Math.min(error.retryAfterMs, 30_000);
            await sleep(Math.max(backoffMs, retryAfterMs));
            continue;
          }
          break;
        }
      }
    }

    throw new Error(`All Soroban RPC endpoints failed for ${method}: ${errorMessage(lastError)}`, {
      cause: lastError,
    });
  }

  private async post<T>(endpoint: string, method: string, params: unknown): Promise<T> {
    const id = this.requestId++;
    const safeEndpoint = redactRpcUrl(endpoint);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'error',
        signal: controller.signal,
      });

      if (!response.ok) {
        const rawBody = await readResponseTextWithLimit(response, MAX_ERROR_BODY_BYTES, {
          truncateOnExceed: true,
          safeEndpoint,
        }).catch(() => '');
        const safeBody = sanitizeRpcErrorText(rawBody, endpoint);
        throw new RpcHttpError(
          `HTTP ${response.status} from ${safeEndpoint}${safeBody ? `: ${safeBody}` : ''}`,
          response.status,
          response.status === 429 || response.status >= 500,
          parseRetryAfter(response.headers.get('retry-after')),
        );
      }

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader !== null) {
        const declaredBytes = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_RPC_RESPONSE_BYTES) {
          await response.body?.cancel().catch(() => undefined);
          throw new RpcHttpError(
            `RPC response from ${safeEndpoint} exceeded maximum size (${MAX_RPC_RESPONSE_BYTES} bytes)`,
            0,
            false,
          );
        }
      }

      const rawText = await readResponseTextWithLimit(response, MAX_RPC_RESPONSE_BYTES, {
        truncateOnExceed: false,
        safeEndpoint,
      });

      const payload = JSON.parse(rawText) as JsonRpcResponse<T>;
      if (payload.jsonrpc !== '2.0' || payload.id !== id) {
        throw new RpcHttpError(`Invalid JSON-RPC response from ${safeEndpoint}`, 0, true);
      }
      if ('error' in payload) {
        const safeRpcMessage = sanitizeRpcErrorText(
          payload.error.message ?? 'unknown error',
          endpoint,
        );
        throw new RpcHttpError(
          `JSON-RPC error ${payload.error.code}: ${safeRpcMessage}`,
          0,
          true,
        );
      }
      return payload.result;
    } catch (error) {
      if (error instanceof RpcHttpError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new RpcHttpError(`Request to ${safeEndpoint} timed out after ${REQUEST_TIMEOUT_MS}ms`, 0, true);
      }
      const safeErr = sanitizeRpcErrorText(errorMessage(error), endpoint);
      throw new RpcHttpError(`Request to ${safeEndpoint} failed: ${safeErr}`, 0, true);
    } finally {
      clearTimeout(timeout);
    }
  }
}
