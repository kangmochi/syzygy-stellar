# Syzygy (`syzygy-stellar`)

> **Aligning Live Stellar Soroban Traffic, Deployed WASM Specs (`contractspecv0`), and Local TypeScript Test Suites for CI Coverage Gating.**

*Pure TypeScript CLI & library (`0` lines of Rust, `0` API keys required).*

---

## Why Syzygy?

In astronomy, a **syzygy** is the alignment of three celestial bodies. In Stellar Soroban smart-contract engineering, teams routinely suffer from drift across three realities:

1. **Live Production Traffic** — which contract entrypoints (including cross-contract `fn_call` sub-calls) users and aggregators *actually* invoke on Mainnet/Testnet.
2. **Deployed WASM Interface (`contractspecv0`)** — the exact functions and events exported by the currently deployed contract bytecode on-chain.
3. **Local TypeScript Test Suites** — which entrypoints your CI tests actually cover before you ship an upgrade.

A contract can have 78 exported functions and "passing" unit tests while **100% of live Mainnet traffic** (`swap_chained`) goes completely untested. **Syzygy** closes that gap deterministically in CI with `exitCode 0/1` and GitHub Code Scanning **SARIF 2.1.0** output.

---

## 30-Second Judge Demo (Live Stellar Mainnet, Zero API Keys)

```bash
npm install
npm test
npm run build
npm run demo
```

What `npm run demo` does live against **Aquarius Router** (`CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK`) on **Stellar Mainnet**:

1. Connects to a free, no-key Soroban Mainnet RPC with automatic failover (`rpc.ankr.com` → `mainnet.sorobanrpc.com` → `soroban-rpc.mainnet.stellar.gateway.fm`).
2. Fetches the contract instance + WASM code ledger entries and extracts the embedded `contractspecv0` custom section (`78` functions, `9,848` bytes).
3. Inspects live Mainnet events + transactions (`xdrFormat: "json"`, including `diagnosticEventsJson` `fn_call` sub-calls).
4. Checks live traffic against `examples/aquarius-partial-tests` → **`FAIL (exit 1)`** (`swap_chained` flagged `UNTESTED` / `CRITICAL`).
5. Checks the exact same live traffic against `examples/aquarius-full-tests` + runtime manifest → **`PASS (exit 0)`** (`COVERED_RUNTIME`).

---

## CLI Usage

```bash
# 1. Check Soroban RPC health, ledger retention window, and latency
npx syzygy doctor --network mainnet

# 2. Scan live traffic & deployed WASM spec for any Soroban contract
npx syzygy scan CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK --network mainnet

# 3. Gate CI against local TypeScript tests (AST + optional Runtime Manifest)
npx syzygy check CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK \
  --network mainnet \
  --tests ./examples/aquarius-partial-tests \
  --fail-on untested

# 4. Require runtime-confirmed coverage proof & export SARIF 2.1.0 for GitHub Code Scanning
npx syzygy check CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK \
  --network mainnet \
  --tests ./examples/aquarius-full-tests \
  --manifest ./examples/aquarius-full-tests/syzygy-manifest.json \
  --fail-on untested-runtime \
  --format sarif \
  --output syzygy.sarif

# 5. Inspect specific "silent" transactions that emit no contract events
npx syzygy scan <CONTRACT_ID> --network mainnet --tx <TX_HASH_1>,<TX_HASH_2>
```

### Verified Mainnet Targets You Can Try Immediately

| Protocol | Contract ID | Notes |
| --- | --- | --- |
| **Aquarius Router** | `CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK` | Default `npm run demo` target (78 spec functions, active `swap_chained` traffic) |
| **Blend v2 Pool** | `CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD` | Lending pool with WASM `contractspecv0` |
| **Soroswap Router** | `CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH` | AMM router with WASM `contractspecv0` |

---

## Runtime Coverage Recorder (for Exact CI Proof)

Static AST scanning (`typescript` Compiler API) works out of the box with zero test changes, and honestly flags dynamic calls (`client[fnName]()`, `invoke(variable)`) as unverified instead of guessing.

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

## Architecture & Honesty Guardrails

```text
src/
├── types.ts                     # Shared strict TypeScript contract
├── rpc/client.ts                # Multi-endpoint Soroban JSON-RPC client (failover + 429 backoff)
├── spec/extractor.ts            # Ledger-entry WASM fetch + contractspecv0 parser + in-memory cache
├── scanner/liveScanner.ts       # Event-anchored + --tx scanner with diagnostic fn_call sub-calls
├── analyzer/
│   ├── runtimeManifest.ts       # RuntimeCoverageRecorder + schema-validated manifest reader
│   └── astScanner.ts            # TypeScript Compiler API AST scanner (flags dynamic calls)
├── diff/
│   ├── engine.ts                # Weighted traffic coverage, priority ranking, CI gate (exit 0/1)
│   └── formatters.ts            # ANSI-aligned table, JSON, and SARIF 2.1.0 reporters
└── cli.ts                       # Commander CLI: doctor | scan | check | demo
```

**Design Guardrails:**
- **Honest discovery scope:** Event-anchored scans explicitly report `coverageStatus: "PARTIAL_EVENT_ANCHORED"` because invocations that emit no matching contract event are not returned by `getEvents`. Use `--tx <hash>` for complete inspection of silent transactions (`COMPLETE_FOR_TX_INPUT`).
- **Honest static analysis:** Dynamic invocations are never falsely marked covered; they are surfaced in `dynamicCallWarnings` with a prompt to use `--manifest`.
- **Zero mock data, zero AI/LLM hallucinations:** Every function count, spec byte size, and evidence transaction hash comes straight from live Stellar Soroban RPC and local AST/manifest parsing.

---

## Development & Testing

```bash
npm run typecheck   # Strict TypeScript check (NodeNext + ESM)
npm run build       # Compile dist/
npm test            # 30 offline Vitest unit & end-to-end tests
npm run demo        # Live Stellar Mainnet demo
```

## License

MIT
