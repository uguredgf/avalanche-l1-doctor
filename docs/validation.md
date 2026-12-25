# Validation and technical limitations

Test date: 2026-12-25. Node 22.20.0, pnpm 11.5.0. `pnpm test` passed 18/18; `pnpm build` succeeded (non-blocking bundle size warning).

## Local reference-contract tests

The reference Solidity contract is compiled with solc 0.8.25 and executed in an isolated EthereumJS EVM harness with a deterministic mocked Warp precompile. Tests compare three canonical replacement orders, integer rounding and window boundaries, duplicate identifiers, invalidated registrations, minimum total weight, and a valid delayed EVM registration acknowledgement. Core and mocked data transport tests cover malformed weights, uninitialized manager, missing or divergent per-validator data, chain mismatch, stale state, pending updates/removals, and first failed step stopping downstream operations.

## Public read-only Fuji probe

Observed P-Chain height 312366 on 25 December 2026. Values are a dated observation, not current availability or health.

| L1 | Observed validators | Observed churn | Live result |
| --- | --- | --- | --- |
| LifeAItestnetv | 2 x 100 | 20%, new window limit 40 | UNKNOWN; model-only full replacement blocked |
| zChain | 1 x 404 | 20%, new window limit 80 | UNKNOWN; model-only full replacement blocked |
| lifeaitest | 2 x 100 | 20%, new window limit 40 | UNKNOWN; model-only full replacement blocked |
| beQ | 5 x 100 | Manager RPC unavailable | UNKNOWN, no model-only verdict |

Actual implementation bytecode/proxy versions were not attested. ABI-compatible read responses are not treated as proof of exact execution semantics. Public node sync/peer telemetry is unavailable from these queries. Calls were read-only; the probe sent no network transaction.

## Browser smoke checks

Guided sample shows two blocked and one rule-fitting order. Changing candidate weight from 100 to 110 hides stale results until another comparison and produces three blocked orders. The advanced workspace is reachable, Fuji read-only results are conditional, missing-data sample is UNKNOWN, step details and export controls are accessible. Mobile viewport checked without horizontal overflow, no live console errors observed. This is not a formal accessibility or security audit.
