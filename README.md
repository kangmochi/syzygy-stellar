# Syzygy (`syzygy-stellar`)

[![Syzygy CI](https://github.com/kangmochi/syzygy-stellar/actions/workflows/ci.yml/badge.svg)](https://github.com/kangmochi/syzygy-stellar/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict%20ESM-3178C6.svg)](https://www.typescriptlang.org)

> **Aligning Live Stellar Soroban Traffic, Deployed WASM Specs (`contractspecv0`), and Local TypeScript Test Suites for CI Coverage Gating.**

*Pure TypeScript CLI & library (`0` lines of Rust, `0` API keys, `0` Stellar private keys required).*

---

## What Syzygy Does

In astronomy, a **syzygy** is the alignment of three celestial bodies. In Stellar Soroban smart-contract engineering, teams routinely suffer from silent drift across three realities:

1. **Live Production Traffic** — which contract entrypoints (including cross-contract `fn_call` sub-calls and `tx_fee_bump` root invocations) users and aggregators *actually* invoke on Mainnet/Testnet.
2. **Deployed WASM Interface (`contractspecv0`)** — the exact functions and events exported by the currently deployed contract bytecode on-chain.
3. **Local TypeScript Test Suites** — which entrypoints your CI tests actually cover before you ship an upgrade.

A contract can export 78 functions and have green unit tests while **100% of live Mainnet traffic** goes completely untested. **Syzygy** closes that gap deterministically in CI with fail-closed `exitCode 0/1` gating and **SARIF 2.1.0** output for GitHub Code Scanning.

### Who Is This For?
- **Stellar Soroban Smart-Contract & dApp Engineers** maintaining TypeScript SDK integration tests for deployed contracts.
- **DeFi Protocol Security & QA Teams** auditing whether high-traffic Mainnet entrypoints and cross-contract sub-calls have runtime-confirmed test coverage.
- **CI / DevOps Engineers** enforcing fail-closed coverage gates and GitHub Code Scanning SARIF alerts on every pull request.

---

## How to Run

### Prerequisites & Dependencies
- **Node.js `>= 20.0.0`** and **npm**
- Pure TypeScript / Node.js stack (`@stellar/stellar-sdk`, `typescript`, `commander`, `picocolors`, `vitest`) — no Rust toolchain required.

### Environment Variables
- **None required.** Syzygy requires **zero environment variables, zero API keys, and zero Stellar secret/private keys**.
- Public no-key Mainnet Soroban RPC endpoints with automatic failover are built in (`rpc.ankr.com` → `mainnet.sorobanrpc.com` → `soroban-rpc.mainnet.stellar.gateway.fm`), alongside Stellar's public Testnet RPC (`soroban-testnet.stellar.org`).
- To point at your own RPC node, pass `--rpc <url>` on any CLI command (query-string secrets are automatically redacted from output and error logs).

### Setup, Test & Build
```bash
git clone https://github.com/kangmochi/syzygy-stellar.git
cd syzygy-stellar
npm ci
npm run typecheck
npm run build
npm test            # 34 offline Vitest unit & security tests
```

### One-Command Live Mainnet Demo
```bash
npm run demo
```

What `npm run demo` does live against **Aquarius Router** (`CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK`) on **Stellar Mainnet** (typically ~5 seconds on healthy RPC):

1. Connects to a free, no-key Soroban Mainnet RPC with automatic failover.
2. Fetches the live contract instance + WASM code ledger entries and extracts the embedded `contractspecv0` custom section (`78` functions, `9,848` bytes).
3. Inspects live Mainnet events + transactions (`xdrFormat: "json"`, including `diagnosticEventsJson` `fn_call` sub-calls and `tx_fee_bump` envelopes).
4. Checks live traffic against `examples/aquarius-partial-tests` (`--fail-on untested`) → **`FAIL (exit 1)`** (flags live untested traffic as `CRITICAL`).
5. **Executes** 14 local Aquarius test assertions via `RuntimeCoverageRecorder` to generate a fresh runtime manifest at `.syzygy-cache/demo-runtime-manifest.json`, then checks the exact same live traffic with **`--fail-on untested-runtime`** → **`PASS (exit 0)`** (`COVERED_RUNTIME`), asserting both outcomes and propagating a non-zero exit code if either assertion fails.

---

## On-Chain Proof (Stellar Mainnet Contracts & Transaction Hashes)

Judges can verify all contract specs and transactions directly on Stellar Mainnet using either **Stellar Expert** or `node dist/cli.js scan`:

### Verified Mainnet Contracts
| Protocol | Contract ID | Live Verified Output |
| --- | --- | --- |
| **Aquarius Router** | `CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK` | 78 WASM spec functions (`9,848` bytes); live `swap_chained`, `swap_split`, `config_pool_rewards` |
| **Blend v2 Pool** | `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD` | 27 WASM spec functions (`7,484` bytes); live cross-contract `sub_call` traffic on `get_reserve` & `submit` |
| **Soroswap Router** | `CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH` | 20 WASM spec functions (`15,572` bytes); live direct + `sub_call` `swap_exact_tokens_for_tokens` |
| **XLM SAC (Native)** | `CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA` | Gracefully reports `SPEC_UNAVAILABLE` (SACs have no WASM spec) |

### Sample Verified Mainnet Transactions
| Scenario | Contract ID | Transaction Hash (Stellar Expert) |
| --- | --- | --- |
| **Fee-Bump Root + Sub-Call** (`swap_chained_strict_receive`) | `CCPGFQUTSEHDIQODRE3GJDNE64A35HZ32L7LPDN7GXOCIYNBJSMS6V6B` → Aquarius | [`371ae6fab4200a4a5471c079f006e57f56a1862dc0caff41579c5c6291b9cb61`](https://stellar.expert/explorer/public/tx/371ae6fab4200a4a5471c079f006e57f56a1862dc0caff41579c5c6291b9cb61) |
| **Aquarius Direct Swap** (`swap_chained`) | `CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK` | [`dd4d54e41e822d358ec9a6c28b17cec2cc76181ef0bbd4e342c1914721f1aa6e`](https://stellar.expert/explorer/public/tx/dd4d54e41e822d358ec9a6c28b17cec2cc76181ef0bbd4e342c1914721f1aa6e) |
| **Blend v2 Cross-Contract `sub_call`** (`get_reserve` + `submit`) | `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD` | [`8df62894d3f71896c80a5e64d4c4df63c4431c75781094d0f31e70fbdfbe6d00`](https://stellar.expert/explorer/public/tx/8df62894d3f71896c80a5e64d4c4df63c4431c75781094d0f31e70fbdfbe6d00) |
| **Soroswap Direct Swap** (`swap_exact_tokens_for_tokens`) | `CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH` | [`f96f59600750eb113bcd72139a4e9ae5051f1eb930f2ccb383ba5f4632b0b042`](https://stellar.expert/explorer/public/tx/f96f59600750eb113bcd72139a4e9ae5051f1eb930f2ccb383ba5f4632b0b042) |

Try inspecting the exact Mainnet fee-bump transaction directly:
```bash
node dist/cli.js scan CCPGFQUTSEHDIQODRE3GJDNE64A35HZ32L7LPDN7GXOCIYNBJSMS6V6B \
  --network mainnet \
  --tx 371ae6fab4200a4a5471c079f006e57f56a1862dc0caff41579c5c6291b9cb61
```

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

> **Key CI flags on `check`:**
> - `--fail-on <none|untested|untested-runtime>`: Fail closed on untested/dynamic functions or require runtime-manifest proof.
> - `--min-coverage <0-100>`: Minimum observed function coverage percentage required to pass.
> - `--allow-empty`: Override fail-closed empty-scan protection (by default, zero observed calls fails CI with exit code `1` rather than falsely reporting `100%`).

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

## Feature Status & Honest Disclosure

To make judge verification effortless and transparent:

- **100% Live & Production-Verified:**
  - Multi-endpoint Stellar Mainnet & Testnet Soroban RPC client (failover, 429 backoff, redirect blocking, streaming 20 MB response cap, query/error secret redaction).
  - Live on-chain WASM `contractspecv0` extraction from Soroban ledger entries.
  - Live `getEvents`, `getTransaction`, `tx_fee_bump` root-call extraction, `diagnosticEventsJson` `fn_call` sub-call attribution, and pure `--tx` inspection.
  - TypeScript Compiler API AST scanner, `RuntimeCoverageRecorder`, null-prototype safety, fail-closed CI gating (`exitCode 0/1`), and GitHub Actions SARIF 2.1.0 upload.
- **Local Stub Used in `npm run demo` Step 3 (Disclosed Explicitly):**
  - Step 1 & Step 2 of `npm run demo` run against **live Stellar Mainnet data**.
  - Step 3 (`src/demo/aquariusSuite.ts`) executes 14 real assertions against a **deterministic local Aquarius Router stub (`createLocalAquariusStub()`)** rather than submitting live paid transactions to Mainnet, so judges can run `npm run demo` safely with zero keys and zero XLM while still observing `RuntimeCoverageRecorder` dynamically emit a fresh runtime manifest and satisfy `--fail-on untested-runtime`.
- **Known Scope Boundaries:**
  - Event-anchored discovery is explicitly labeled `PARTIAL_EVENT_ANCHORED` because invocations that emit no matching contract event are not returned by Soroban `getEvents`; use `--tx <hash>` for complete inspection of silent transactions (`COMPLETE_FOR_TX_INPUT`).
  - Older Soroban contracts compiled before Soroban SDK v22 `#[contractevent]` return `0` `contractspecv0` event entries; Stellar Asset Contracts (SACs) return `SPEC_UNAVAILABLE` because they do not deploy custom WASM bytecode.

---

## Architecture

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

## License

MIT — see [LICENSE](./LICENSE).
