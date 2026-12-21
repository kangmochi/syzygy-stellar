# Syzygy (`syzygy-stellar`)

[![Syzygy CI](https://github.com/kangmochi/syzygy-stellar/actions/workflows/ci.yml/badge.svg)](https://github.com/kangmochi/syzygy-stellar/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict%20ESM-3178C6.svg)](https://www.typescriptlang.org)

> **Aligning Live Stellar Soroban Traffic, Deployed WASM Specs (`contractspecv0`), and Local TypeScript Test Suites for CI Coverage Gating.**

*Pure TypeScript CLI & library (`0` lines of Rust, `0` API keys required).*

---

## Why Syzygy?

In astronomy, a **syzygy** is the alignment of three celestial bodies. In Stellar Soroban smart-contract engineering, teams routinely suffer from drift across three realities:

1. **Live Production Traffic** — which contract entrypoints (including cross-contract `fn_call` sub-calls and `tx_fee_bump` root invocations) users and aggregators *actually* invoke on Mainnet/Testnet.
2. **Deployed WASM Interface (`contractspecv0`)** — the exact functions and events exported by the currently deployed contract bytecode on-chain.
3. **Local TypeScript Test Suites** — which entrypoints your CI tests actually cover before you ship an upgrade.

A contract can have 78 exported functions and "passing" unit tests while **100% of live Mainnet traffic** (`swap_chained`) goes completely untested. **Syzygy** closes that gap deterministically in CI with fail-closed `exitCode 0/1` gating and **SARIF 2.1.0** output.

---

## Quick Judge Demo (Live Stellar Mainnet, Zero API Keys)

```bash
git clone https://github.com/kangmochi/syzygy-stellar.git
cd syzygy-stellar
npm ci
npm test
npm run build
npm run demo
```

What `npm run demo` does live against **Aquarius Router** (`CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK`) on **Stellar Mainnet** (typically completes in ~5 seconds on healthy RPC):

1. Connects to a free, no-key Soroban Mainnet RPC with automatic failover (`rpc.ankr.com` → `mainnet.sorobanrpc.com` → `soroban-rpc.mainnet.stellar.gateway.fm`).
2. Fetches the contract instance + WASM code ledger entries and extracts the embedded `contractspecv0` custom section (`78` functions, `9,848` bytes).
3. Inspects live Mainnet events + transactions (`xdrFormat: "json"`, including `diagnosticEventsJson` `fn_call` sub-calls and `tx_fee_bump` envelopes).
4. Checks live traffic against `examples/aquarius-partial-tests` (`--fail-on untested`) → **`FAIL (exit 1)`** (flags live untested traffic as `CRITICAL`).
5. **Executes** 14 local Aquarius test assertions via `RuntimeCoverageRecorder` to generate a fresh runtime manifest at `.syzygy-cache/demo-runtime-manifest.json`, then checks the exact same live traffic with **`--fail-on untested-runtime`** → **`PASS (exit 0)`** (`COVERED_RUNTIME`), asserting both outcomes and propagating a non-zero exit code if either assertion fails.

---

## CLI Usage (Directly After `npm run build`)

```bash
# 1. Check Soroban RPC health, ledger retention window, and latency
node dist/cli.js doctor --network mainnet

# 2. Scan live traffic & deployed WASM spec for any Soroban contract
node dist/cli.js scan CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK --network mainnet

# 3. Gate CI against local TypeScript tests (AST + optional Runtime Manifest)
node dist/cli.js check CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK \
  --network mainnet \
  --tests ./examples/aquarius-partial-tests \
  --fail-on untested

# 4. Require runtime-confirmed coverage proof & export SARIF 2.1.0
node dist/cli.js check CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK \
  --network mainnet \
  --tests ./examples/aquarius-full-tests \
  --manifest ./.syzygy-cache/demo-runtime-manifest.json \
  --fail-on untested-runtime \
  --min-coverage 80 \
  --format sarif \
  --output syzygy.sarif

# 5. Inspect specific "silent" transactions that emit no contract events (pure tx-list mode)
node dist/cli.js scan <CONTRACT_ID> --network mainnet --tx <TX_HASH_1>,<TX_HASH_2>
```

> **Note:** Key CI options on `check`:
> - `--fail-on <none|untested|untested-runtime>`: Fail closed on untested/dynamic functions or require runtime-manifest proof.
> - `--min-coverage <0-100>`: Minimum observed function coverage percentage required to pass.
> - `--allow-empty`: Override fail-closed empty-scan protection (by default, zero observed calls fails CI with exit code 1 rather than falsely reporting 100%).

### Verified Mainnet Targets You Can Try Immediately

| Protocol | Contract ID | Notes |
| --- | --- | --- |
| **Aquarius Router** | `CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK` | Default `npm run demo` target (78 spec functions, active swap traffic) |
| **Blend v2 Pool** | `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD` | Lending pool (27 spec functions; heavy cross-contract `sub_call` traffic) |
| **Soroswap Router** | `CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH` | AMM router (20 spec functions; direct + `sub_call` swap traffic) |

---

## Runtime Coverage Recorder (for Exact CI Proof)

Static AST scanning (`typescript` Compiler API) works out of the box with zero test changes, ignores comments, dead branches (`if (false)` / `while (0)`), skipped tests (`it.skip` / `it.skipIf(true)` / `describe.skip`), and transaction helpers (`tx.simulate()` / `tx.signAndSend()`), and flags dynamic calls (`client[fnName]()`, `invoke(variable)`) as `UNKNOWN_DYNAMIC` instead of guessing.

For strict runtime-confirmed gating (`--fail-on untested-runtime`), record executed calls inside your Vitest/Jest suite:

```ts
import { RuntimeCoverageRecorder } from 'syzygy-stellar';

const recorder = new RuntimeCoverageRecorder();

// Inside your test
await routerClient.swap_chained({ swaps_chain, in_amount });
recorder.record('swap_chained', {
  contractId: 'CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK',
  testFile: 'tests/router.test.ts',
  testName: 'executes multi-hop chained swap',
});

// In afterAll / globalTeardown
await recorder.writeManifest('.syzygy/runtime-manifest.json');
```

---

## Architecture & Scope

```text
src/
├── types.ts                     # Shared strict TypeScript contract
├── rpc/client.ts                # Multi-endpoint Soroban JSON-RPC client (failover, 429 backoff, secret redaction, 20 MB stream cap)
├── spec/extractor.ts            # Ledger-entry WASM fetch + contractspecv0 parser + in-memory cache
├── scanner/liveScanner.ts       # Event-anchored + pure --tx scanner with tx_fee_bump & fn_call sub-calls
├── analyzer/
│   ├── runtimeManifest.ts       # RuntimeCoverageRecorder + schema-validated, deduplicated manifest reader
│   └── astScanner.ts            # TypeScript Compiler API AST scanner (flags UNKNOWN_DYNAMIC, fail-closed inputs)
├── diff/
│   ├── engine.ts                # Fail-closed coverage diff, weighted traffic share, priority ranking, CI exit 0/1
│   └── formatters.ts            # ANSI-aligned table, JSON, and SARIF 2.1.0 reporters
├── demo/aquariusSuite.ts        # Executable local demo test suite emitting live RuntimeCoverageRecorder proof
└── cli.ts                       # Commander CLI: doctor | scan | check | demo
```

**Scope & Guarantees:**
- **Fail-closed CI gates:** Empty scans (`0` observed functions), malformed manifests, and nonexistent `--tests` directories fail closed instead of silently passing with 100%.
- **Explicit discovery scope:** Event-anchored scans report `coverageStatus: "PARTIAL_EVENT_ANCHORED"` because invocations that emit no matching contract event are not returned by `getEvents`. Pure `--tx <hash>` mode skips `getEvents` and reports `COMPLETE_FOR_TX_INPUT` only when every supplied transaction is found and inspected.
- **Explicit static analysis:** Dynamic invocations never pass silently; unmatched functions in suites containing dynamic calls are marked `UNKNOWN_DYNAMIC` and surfaced in both table and SARIF output.
- **Live on-chain data:** Every function count, WASM spec byte size, call breakdown (`direct` vs `sub_call`), and transaction evidence link comes directly from live Stellar Soroban RPC.

---

## Development & Testing

```bash
npm run typecheck   # Strict TypeScript check (NodeNext + ESM)
npm run build       # Compile dist/
npm test            # 34 offline Vitest unit & security tests (Module A RPC/Scanner + Module B Analyzer/Diff/SARIF)
npm run demo        # Live Stellar Mainnet demo (dynamic RuntimeCoverageRecorder + partial FAIL / full PASS)
```

## License

MIT — see [LICENSE](./LICENSE).
