import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import ts from 'typescript';
import type {
  AnalyzeOptions,
  TestAnalysisReport,
  TestReference,
} from '../types.js';
import { readRuntimeManifest } from './runtimeManifest.js';

const SCANNABLE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.git']);

const NON_CONTRACT_METHODS = new Set([
  // Vitest / Jest matchers
  'toBe', 'toEqual', 'toStrictEqual', 'toContain', 'toContainEqual',
  'toHaveLength', 'toMatchObject', 'toMatchSnapshot', 'toMatchInlineSnapshot',
  'toThrow', 'toThrowError', 'toBeDefined', 'toBeUndefined', 'toBeNull',
  'toBeTruthy', 'toBeFalsy', 'toHaveProperty', 'toMatch', 'toBeGreaterThan',
  'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toBeCloseTo',
  'toHaveBeenCalled', 'toHaveBeenCalledWith', 'toHaveBeenCalledTimes',
  'toHaveReturned', 'toHaveReturnedWith', 'toHaveLastReturnedWith',
  'toHaveNthReturnedWith', 'toHaveBeenNthCalledWith', 'toSatisfy',
  'resolves', 'rejects', 'not',
  // Chai-style
  'equal', 'eql', 'deep', 'include', 'contain', 'match', 'throw', 'eq',
  // Console
  'log', 'warn', 'error', 'info', 'debug', 'trace', 'table', 'dir', 'assert',
  // Stellar / Soroban SDK & Syzygy helpers (never contract entrypoints)
  'simulate', 'signAndSend', 'signAuthEntries', 'sign', 'send', 'assemble',
  'toXDR', 'toXdr', 'fromXDR', 'fromXdr', 'built', 'result',
  'needsNonInvokerSigningBy', 'toScVal', 'toScAddress', 'addOperation',
  'writeManifest', 'record',
  // Array.prototype
  'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'find', 'findIndex',
  'findLast', 'some', 'every', 'push', 'pop', 'shift', 'unshift', 'slice',
  'splice', 'concat', 'join', 'indexOf', 'lastIndexOf', 'includes', 'flat',
  'flatMap', 'sort', 'reverse', 'keys', 'values', 'entries', 'at', 'fill',
  // Array statics
  'from', 'of', 'isArray',
  // Object statics
  'assign', 'freeze', 'create', 'defineProperty', 'defineProperties',
  'getOwnPropertyNames', 'getOwnPropertyDescriptor', 'hasOwn',
  // Promise
  'then', 'catch', 'finally', 'all', 'allSettled', 'race', 'any', 'resolve', 'reject',
  // String.prototype
  'split', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'trim',
  'trimStart', 'trimEnd', 'startsWith', 'endsWith', 'charAt', 'charCodeAt',
  'substring', 'substr', 'padStart', 'padEnd', 'repeat', 'localeCompare',
  'toString', 'valueOf',
  // Number / Math / JSON
  'toFixed', 'toPrecision', 'parseInt', 'parseFloat', 'parse', 'stringify',
  'now', 'random', 'floor', 'ceil', 'round', 'abs', 'max', 'min', 'pow',
  // Timers
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  // Mock utilities
  'mock', 'mockImplementation', 'mockReturnValue', 'mockResolvedValue',
  'mockRejectedValue', 'mockClear', 'mockReset', 'spyOn', 'fn',
  'resetModules', 'clearAllMocks', 'resetAllMocks', 'restoreAllMocks',
  // Misc common
  'has', 'get', 'set', 'delete', 'add', 'readFile', 'writeFile',
]);

const TEST_FRAMEWORK_RECEIVERS = new Set([
  'expect', 'describe', 'it', 'test', 'beforeAll', 'beforeEach',
  'afterAll', 'afterEach', 'vi', 'jest', 'assert', 'should', 'chai',
  'console', 'Math', 'JSON', 'Object', 'Array', 'Promise', 'Date', 'Buffer',
  'process', 'xdr', 'StrKey', 'Address', 'Keypair', 'TransactionBuilder',
  'recorder',
]);

const SKIPPED_TEST_CALLS = new Set(['xit', 'xtest', 'xdescribe']);
const SKIPPABLE_TEST_ROOTS = new Set(['it', 'test', 'describe']);

const INVOKE_CALLEE_NAMES = new Set([
  'invoke', 'call', 'callFunction', 'callContract', 'invokeContract',
  'invokeFunction',
]);

const FUNCTION_NAME_PROPERTY_KEYS = new Set([
  'functionName', 'methodName', 'method', 'function', 'fxName', 'entrypoint',
]);

type DynamicCallEntry = TestAnalysisReport['dynamicCalls'][number];

interface ScanAccumulator {
  staticCalls: Map<string, TestReference[]>;
  dynamicCalls: DynamicCallEntry[];
}

async function collectTestFiles(dir: string): Promise<string[]> {
  const dirStat = await stat(dir);
  if (!dirStat.isDirectory()) {
    return SCANNABLE_EXTENSIONS.has(extname(dir)) ? [dir] : [];
  }

  const results: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      results.push(...(await collectTestFiles(full)));
    } else if (entry.isFile() && SCANNABLE_EXTENSIONS.has(extname(entry.name))) {
      results.push(full);
    }
  }
  return results.sort();
}

function getLine(sourceFile: ts.SourceFile, node: ts.Node): number {
  const { line } = ts.getLineAndCharacterOfPosition(sourceFile, node.getStart(sourceFile));
  return line + 1;
}

function getSnippet(sourceFile: ts.SourceFile, node: ts.Node, maxLen = 120): string {
  const text = node.getText(sourceFile).replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? text.slice(0, maxLen - 1) + '…' : text;
}

function isStringLiteralLike(node: ts.Node): node is ts.StringLiteralLike {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
}

function isSkippedTestCall(node: ts.CallExpression): boolean {
  const expr = node.expression;
  if (ts.isIdentifier(expr) && SKIPPED_TEST_CALLS.has(expr.text)) return true;
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    if (
      (prop === 'skip' || prop === 'todo') &&
      ts.isIdentifier(expr.expression) &&
      SKIPPABLE_TEST_ROOTS.has(expr.expression.text)
    ) {
      return true;
    }
  }
  return false;
}

function isInsideCallOrNewArgument(node: ts.PropertyAssignment): boolean {
  const parentObj = node.parent;
  if (!ts.isObjectLiteralExpression(parentObj)) return false;
  const container = parentObj.parent;
  return ts.isCallExpression(container) || ts.isNewExpression(container);
}

function addStaticCall(
  acc: ScanAccumulator,
  functionName: string,
  filePath: string,
  line: number,
  snippet: string,
): void {
  const ref: TestReference = { filePath, line, matchType: 'static-ast', snippet };
  const existing = acc.staticCalls.get(functionName);
  if (existing) {
    existing.push(ref);
  } else {
    acc.staticCalls.set(functionName, [ref]);
  }
}

function addDynamicCall(
  acc: ScanAccumulator,
  filePath: string,
  line: number,
  callee: string,
  reason: string,
  snippet: string,
): void {
  acc.dynamicCalls.push({
    filePath,
    line,
    expression: `${callee} [${reason}]: ${snippet}`,
  });
}

function handleCallExpression(
  node: ts.CallExpression,
  sourceFile: ts.SourceFile,
  filePath: string,
  acc: ScanAccumulator,
): void {
  const expr = node.expression;
  const line = getLine(sourceFile, node);
  const snippet = getSnippet(sourceFile, node);

  if (ts.isElementAccessExpression(expr)) {
    const arg = expr.argumentExpression;
    if (isStringLiteralLike(arg)) {
      if (!NON_CONTRACT_METHODS.has(arg.text)) {
        addStaticCall(acc, arg.text, filePath, line, snippet);
      }
      return;
    }
    addDynamicCall(acc, filePath, line, expr.getText(sourceFile), 'element-access-call', snippet);
    return;
  }

  if (ts.isPropertyAccessExpression(expr)) {
    const methodName = expr.name.text;
    const receiver = expr.expression;
    if (ts.isIdentifier(receiver) && TEST_FRAMEWORK_RECEIVERS.has(receiver.text)) return;

    if (INVOKE_CALLEE_NAMES.has(methodName)) {
      const firstArg = node.arguments[0];
      if (firstArg !== undefined && isStringLiteralLike(firstArg)) {
        addStaticCall(acc, firstArg.text, filePath, line, snippet);
      } else if (firstArg !== undefined && !ts.isObjectLiteralExpression(firstArg)) {
        addDynamicCall(acc, filePath, line, expr.getText(sourceFile), 'dynamic-first-arg', snippet);
      }
      return;
    }

    if (NON_CONTRACT_METHODS.has(methodName)) return;

    addStaticCall(acc, methodName, filePath, line, snippet);
    return;
  }

  if (ts.isIdentifier(expr) && INVOKE_CALLEE_NAMES.has(expr.text)) {
    const firstArg = node.arguments[0];
    if (firstArg !== undefined && isStringLiteralLike(firstArg)) {
      addStaticCall(acc, firstArg.text, filePath, line, snippet);
    } else if (firstArg !== undefined && !ts.isObjectLiteralExpression(firstArg)) {
      addDynamicCall(acc, filePath, line, expr.text, 'dynamic-first-arg', snippet);
    }
  }
}

function handlePropertyAssignment(
  node: ts.PropertyAssignment,
  sourceFile: ts.SourceFile,
  filePath: string,
  acc: ScanAccumulator,
): void {
  // Only treat `{ functionName: '...' }` as an invocation when passed to a call or constructor
  if (!isInsideCallOrNewArgument(node)) return;

  const name = node.name;
  let keyText: string | undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
    keyText = name.text;
  }
  if (keyText === undefined || !FUNCTION_NAME_PROPERTY_KEYS.has(keyText)) return;

  const init = node.initializer;
  const line = getLine(sourceFile, node);
  const snippet = getSnippet(sourceFile, node);

  if (isStringLiteralLike(init)) {
    addStaticCall(acc, init.text, filePath, line, snippet);
  } else {
    addDynamicCall(acc, filePath, line, keyText, 'dynamic-property-value', snippet);
  }
}

function visitNode(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  filePath: string,
  acc: ScanAccumulator,
): void {
  // Skip unreachable dead branches (`if (false) { ... }`)
  if (ts.isIfStatement(node) && node.expression.kind === ts.SyntaxKind.FalseKeyword) {
    if (node.elseStatement !== undefined) {
      visitNode(node.elseStatement, sourceFile, filePath, acc);
    }
    return;
  }

  // Skip disabled tests (`it.skip`, `test.skip`, `describe.skip`, `xit`, `xtest`, `xdescribe`)
  if (ts.isCallExpression(node) && isSkippedTestCall(node)) {
    return;
  }

  if (ts.isCallExpression(node)) {
    handleCallExpression(node, sourceFile, filePath, acc);
  } else if (ts.isPropertyAssignment(node)) {
    handlePropertyAssignment(node, sourceFile, filePath, acc);
  }
  ts.forEachChild(node, (child) => visitNode(child, sourceFile, filePath, acc));
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  const ext = extname(filePath);
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Statically scans a test directory for contract function invocations and
 * merges the result with an optional runtime manifest.
 * Fails closed if an explicitly supplied `--manifest` is malformed/unreadable
 * or if an explicitly supplied `--tests` path does not exist.
 */
export async function analyzeTests(options: AnalyzeOptions): Promise<TestAnalysisReport> {
  const warnings: string[] = [];
  const coveredByRuntime: Record<string, TestReference[]> = {};
  const coveredByStaticAst: Record<string, TestReference[]> = {};
  const dynamicCalls: DynamicCallEntry[] = [];
  let filesScanned = 0;

  if (options.manifestPath !== undefined) {
    const runtimeMap = await readRuntimeManifest(options.manifestPath, options.contractId);
    for (const [fn, refs] of Object.entries(runtimeMap)) {
      coveredByRuntime[fn] = refs;
    }
  } else {
    warnings.push(
      'Static AST analysis is heuristic; pass --manifest for runtime-confirmed CI gating.',
    );
  }

  if (options.testsDir !== undefined) {
    let files: string[];
    try {
      files = await collectTestFiles(options.testsDir);
    } catch (err) {
      throw new Error(
        `Cannot scan tests directory at ${options.testsDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (files.length === 0) {
      warnings.push(`No TypeScript/JavaScript test files found in ${options.testsDir}.`);
    }

    for (const filePath of files) {
      const content = await readFile(filePath, 'utf8');
      const sourceFile = ts.createSourceFile(
        filePath,
        content,
        ts.ScriptTarget.Latest,
        true,
        scriptKindFor(filePath),
      );

      const acc: ScanAccumulator = { staticCalls: new Map(), dynamicCalls: [] };
      visitNode(sourceFile, sourceFile, filePath, acc);
      filesScanned++;

      for (const [fn, refs] of acc.staticCalls) {
        if (coveredByRuntime[fn] !== undefined) continue;
        const existing = coveredByStaticAst[fn];
        if (existing) {
          existing.push(...refs);
        } else {
          coveredByStaticAst[fn] = refs;
        }
      }

      dynamicCalls.push(...acc.dynamicCalls);
    }
  }

  const report: TestAnalysisReport = {
    filesScanned,
    coveredByRuntime,
    coveredByStaticAst,
    dynamicCalls,
    warnings,
  };
  if (options.testsDir !== undefined) report.testsDir = options.testsDir;
  if (options.manifestPath !== undefined) report.manifestPath = options.manifestPath;
  return report;
}
