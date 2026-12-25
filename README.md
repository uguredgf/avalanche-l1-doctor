# Avalanche L1 Doctor

**Plan validator replacements before changing an Avalanche L1.**

L1 Doctor is a read-only simulator for comparing multi-step validator replacement plans across churn windows. It helps operators understand why a proposed order fits the modeled contract rules, is blocked, or requires additional evidence. It never connects a wallet, signs a transaction, or changes a network.

**Live demo: [l1doctor.dev](https://l1doctor.dev/)**

## What it solves

A validator replacement is more than two independent operations. Adding or removing weight changes the next period's churn budget, and P-Chain acknowledgements may arrive separately from EVM contract calls. L1 Doctor models these dependencies so an operator can compare entire sequences before executing anything.

## Try it locally

Requirements: Node.js 22 and pnpm 11 (tested with Node 22.20.0 and pnpm 11.5.0).

```bash
pnpm install --frozen-lockfile
pnpm dev
```

Open [http://localhost:5173](http://localhost:5173). The guided screen starts with deterministic example data. Choose a network, select the validator and candidate weight, and compare replacement orders. Open **Advanced workspace** for a custom scenario, full per-step model, raw values, and Markdown/JSON reports.

```bash
pnpm test        # 18 unit / local Solidity EVM tests
pnpm build       # typecheck + Vite production bundle
pnpm probe:fuji  # optional: public read-only Fuji RPC checks
```

### Example: five validators, each with weight 100

The modeled churn limit is 20% and the initial maximum change weight is 100.

| Replacement sequence | Modeled outcome | Reason |
| --- | --- | --- |
| Add, then remove in the same window | Blocked | 200 cumulative change exceeds 100 allowed. |
| Remove, wait, then add | Blocked | Removing first lowers the next base to 400; 100 exceeds the new limit of 80. |
| Add, acknowledge, wait, then remove and acknowledge | Fits modeled rules | The next base becomes 600; removing 100 fits the limit of 120. |

Even the third sequence requires actual P-Chain acknowledgements and node health checks. A modeled PASS does **not** establish network safety or permission to execute.

## Current capabilities

- Exact bigint-based churn arithmetic, boundary/rounding handling, lifecycle and pending weight checks.
- Guided replacement comparison with an advanced multi-step scenario editor.
- Read-only P-Chain and Data API data, pinned-block EVM calls, per-validator identity/weight reconciliation, freshness and missing-data checks.
- Conditional model output for compatible but unattested live ValidatorManager implementations. Missing or contradictory evidence is UNKNOWN; the tool does not recommend a live plan on unverified implementation data.
- Markdown/JSON report export; no telemetry secrets, signing, private keys, or transactions.

## Verification

The MVP passed **18/18 local tests** (11 core/data cases and seven in-memory Solidity contract cross-checks), TypeScript type checking, and a Vite production build on 25 December 2026. It was also tested in desktop and mobile browser layouts.

Four public Fuji L1s were probed read-only: LifeAItestnetv, zChain and lifeaitest returned reconciled validator weights and compatible read ABI; the tested full replacements were model-only blocked. beQ returned P-Chain data but had no public manager RPC, so no model-only result was shown. All live verdicts remained UNKNOWN because exact deployed implementation or required evidence was not attested. See [validation notes](docs/validation.md).

## Project structure

```
src/core/       Deterministic simulation and reports
src/live/       Read-only network adapters
src/ui/         Guided and advanced operator workspace
contracts/     Upstream Solidity reference and local test doubles
tests/         Vitest and in-memory EVM cross-checks
scripts/       Read-only Fuji verification
```

## Limitations and next steps

This is an early-stage developer tool, not an audited production safety system. Exact deployed bytecode/proxy attestation, independently verified peer/sync telemetry, and real operator feedback remain future work. Public RPC reads are not atomically synchronized across chains. Sample PASS means the modeled reference rules pass under assumptions; it is not a consensus liveness guarantee.

Planned next milestones: deployment attestation, more detailed staged migrations and operator-facing validation, public documentation and usability feedback from Avalanche L1 operators. No adoption, grant funding, or partnership is claimed.

## References

- [Avalanche L1 ValidatorManager registration flow](https://build.avax.network/docs/avalanche-l1s/validator-manager/registration-flow)
- [Avalanche P-Chain JSON-RPC](https://build.avax.network/docs/rpcs/p-chain)
- [Avalanche Data API L1 validators](https://build.avax.network/docs/api-reference/data-api/primary-network/listL1Validators)
- [Upstream ICM contracts, pinned reference](https://github.com/ava-labs/icm-contracts/tree/0b68b03c906d17850712b49aa20f2dc18ed55568)
- [AvalancheGo issue #2846](https://github.com/ava-labs/avalanchego/issues/2846)

Original L1 Doctor code is licensed under [MIT](LICENSE); vendored Ava Labs contracts are excluded from that grant and remain under their separate license. See [third-party notices](THIRD_PARTY_NOTICES.md) for the separate Ava Labs license applicable to the vendored reference contracts.

Independent community project, not affiliated with or endorsed by Ava Labs or Team1.
