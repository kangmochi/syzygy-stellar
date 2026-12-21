import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  RuntimeManifest,
  RuntimeManifestEntry,
  TestReference,
} from '../types.js';

const SUPPORTED_SCHEMA_VERSION = '1.0.0';
const MAX_MANIFEST_BYTES = 10 * 1024 * 1024; // 10 MB cap

export interface RecordCallOptions {
  contractId?: string;
  testFile: string;
  testName: string;
  line?: number;
}

/**
 * Tiny helper that devs call inside Vitest tests to record which contract
 * functions each test actually exercised at runtime. The recorded entries are
 * written to a JSON manifest that `syzygy check` consumes for runtime-confirmed
 * CI gating.
 */
export class RuntimeCoverageRecorder {
  private readonly entries: RuntimeManifestEntry[] = [];

  record(functionName: string, options: RecordCallOptions): void {
    if (!functionName || typeof functionName !== 'string') {
      throw new Error('RuntimeCoverageRecorder.record: functionName must be a non-empty string.');
    }
    if (!options.testFile || typeof options.testFile !== 'string') {
      throw new Error('RuntimeCoverageRecorder.record: testFile must be a non-empty string.');
    }
    if (!options.testName || typeof options.testName !== 'string') {
      throw new Error('RuntimeCoverageRecorder.record: testName must be a non-empty string.');
    }
    if (
      options.line !== undefined &&
      (!Number.isInteger(options.line) || options.line < 1)
    ) {
      throw new Error('RuntimeCoverageRecorder.record: line must be a positive integer.');
    }

    const entry: RuntimeManifestEntry = {
      functionName,
      testFile: options.testFile,
      testName: options.testName,
    };
    if (options.contractId !== undefined) entry.contractId = options.contractId;
    if (options.line !== undefined) entry.line = options.line;

    this.entries.push(entry);
  }

  get size(): number {
    return this.entries.length;
  }

  async writeManifest(path: string): Promise<void> {
    const manifest: RuntimeManifest = {
      schemaVersion: SUPPORTED_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      entries: [...this.entries],
    };
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
}

/**
 * Reads and validates a runtime coverage manifest, returning a null-prototype
 * deduplicated map of function name -> test references (safe against
 * `__proto__` / `constructor` / `hasOwnProperty` keys).
 */
export async function readRuntimeManifest(
  manifestPath: string,
  contractId?: string,
): Promise<Record<string, TestReference[]>> {
  let raw: string;
  try {
    const info = await stat(manifestPath);
    if (info.size > MAX_MANIFEST_BYTES) {
      throw new Error(`Manifest exceeds maximum allowed size (${MAX_MANIFEST_BYTES} bytes).`);
    }
    raw = await readFile(manifestPath, 'utf8');
  } catch (err) {
    throw new Error(
      `Cannot read runtime manifest at ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Runtime manifest at ${manifestPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Runtime manifest at ${manifestPath} must be a JSON object.`);
  }

  const manifest = parsed as Partial<RuntimeManifest>;

  if (manifest.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported runtime manifest schemaVersion ${JSON.stringify(manifest.schemaVersion)} ` +
        `(expected ${JSON.stringify(SUPPORTED_SCHEMA_VERSION)}).`,
    );
  }

  if (!Array.isArray(manifest.entries)) {
    throw new Error(`Runtime manifest at ${manifestPath} must contain an "entries" array.`);
  }

  const result: Record<string, TestReference[]> = Object.create(null) as Record<
    string,
    TestReference[]
  >;

  for (const [index, entry] of manifest.entries.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`Runtime manifest entry #${index} must be an object.`);
    }
    const e = entry as Partial<RuntimeManifestEntry>;
    if (typeof e.functionName !== 'string' || e.functionName.trim().length === 0) {
      throw new Error(`Runtime manifest entry #${index} is missing a valid "functionName".`);
    }
    if (typeof e.testFile !== 'string' || e.testFile.trim().length === 0) {
      throw new Error(`Runtime manifest entry #${index} (${e.functionName}) is missing a valid "testFile".`);
    }
    if (
      e.line !== undefined &&
      (typeof e.line !== 'number' || !Number.isInteger(e.line) || e.line < 1)
    ) {
      throw new Error(
        `Runtime manifest entry #${index} (${e.functionName}) has an invalid "line": expected a positive integer.`,
      );
    }

    if (
      contractId !== undefined &&
      typeof e.contractId === 'string' &&
      e.contractId.length > 0 &&
      e.contractId !== contractId
    ) {
      continue;
    }

    const ref: TestReference = {
      filePath: e.testFile,
      line: e.line ?? 1,
      matchType: 'runtime-manifest',
    };
    const snippet = typeof e.testName === 'string' ? e.testName : undefined;
    if (snippet !== undefined) ref.snippet = snippet;

    let list = Object.hasOwn(result, e.functionName) ? result[e.functionName] : undefined;
    if (list === undefined) {
      list = [];
      result[e.functionName] = list;
    }
    const duplicate = list.some(
      (existing) =>
        existing.filePath === ref.filePath &&
        existing.line === ref.line &&
        existing.snippet === ref.snippet,
    );
    if (!duplicate) {
      list.push(ref);
    }
  }

  return result;
}
