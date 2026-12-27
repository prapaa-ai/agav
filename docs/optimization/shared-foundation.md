# Shared engineering backlog

[Mode contract](README.md) · [Evaluation protocol](evaluation.md)

**Current milestone note:** F04 and comparative benchmarking are deferred and not required for the Lean manual test milestone; see [Lean manual testing](lean-manual-testing.md). The F04 specification below is retained unchanged as the future protocol, and it still gates any comparative trial or savings claim.

These tickets apply to **both** modes. They describe proposed work, not implemented features. P0 blocks comparative trials, P1 blocks wider rollout, P2 improves diagnosis. Estimates are rough engineering days including review and automated coverage: S = 1–2, M = 3–5, L = 6–10. Impact describes what the work enables, not measured savings.

## P0 — Make the comparison trustworthy

| ID | User outcome and work | Depends on | Size / impact | Acceptance criteria |
| --- | --- | --- | --- | --- |
| F01 | As a user, select the same mode in interactive and headless runs. Implement `/optimize`, direct Lean/Beast switching, status, reset, persistent indicator, optional save and `--optimize` per the mode contract. | None | M / high | Test precedence, keyboard cancellation, save failure, no inference and headless output. Unset preserves old requests. Invalid values fail before network access. A workspace cannot raise spend. |
| F02 | As a user, keep my constraints when work is delegated. Resolve policy before planning and propagate it through all execution entry points. | F01 | M / high | A trace through planner, child, skill, summary and final response shows one policy version per turn. A mid-turn change affects only the next turn and its new children. Never reset budgets or interrupt running agents. Explicit pins and permission denials survive delegation. |
| F03 | As an operator, see the real cost of a task. Add a per-attempt ledger and provider-specific usage normalization. | None | L / high | Split usage events reconcile once. Child usage is not added again through the parent. Retries and failed summaries remain visible. Missing prices never become zero. No raw content in telemetry. |
| F04 (deferred) | **Deferred for the current Lean manual test milestone (not required).** As a maintainer, compare policies fairly. Extend Harbor/ATIF reporting with paired task outcomes, elapsed time, pricing provenance and missing-data checks. | F03 | M / high | A known fixture with a pass, failure, timeout and missing price produces the documented denominators and an incomplete cost verdict. Baseline runs are reproducible from a manifest. |
| F05 | As a user, know whether a change was actually checked. Associate checks with task requirements, file state and command purpose. | None | L / high | `pwd` after an edit is not verification. A later relevant edit invalidates an earlier pass. Missing runners are blocked, not passed. Contradictory results remain visible until resolved. No extra command is run against user instructions. |
| F06 | As a user, keep permissions and limits across parallel work. Share reservations for steps, spend and time; settle on completion, cancellation or error. | F02, F03 | L / high | Two children racing for the last allowance cannot both spend it. Planning, summarization and retries count. If a hard limit cannot be bounded, do not dispatch; explain why. No mode bypasses existing approvals. |

## P1 — Give both policies reliable context

| ID | User outcome and work | Depends on | Size / impact | Acceptance criteria |
| --- | --- | --- | --- | --- |
| F07 | As a user, avoid overflow even with large MCP catalogs. Estimate system text, schemas, messages, media, output reserve and provider overhead. | F03 | M / high | Message-only estimates cannot approve an oversized fixture. Compare estimates with reported usage by provider. Never double-count cached input. Unknown windows use a documented conservative fallback. |
| F08 | As a user, recover omitted evidence without replaying everything. Track tool call ID, source version, range, truncation, artifact lifetime and retrieval options. | None | M / high | Distinguish a complete read from a capped search. A changed file or expired log is never presented as the original. Preserve failures and actionable diagnostics. Do not widen file access or retention. |
| F09 | As a user, retain a coherent conversation after optimization. Build a replay-safe working view rather than rewriting the only transcript. | F07, F08 | L / high | Preserve paired tool IDs, current instructions and active signed thinking. Recorded exports remain intact. With recording disabled, do not enable persistence. Unsupported transformations leave history untouched. Test selective evidence recovery on Lean → Beast and deferred safe trimming on Beast → Lean. |
| F10 | As a maintainer, measure whether a smaller request actually costs less. Log prefix-change reasons and compare cold and warm runs. | F03, F09 | M / medium | Reports separate cache reads, writes and ordinary input. A smaller request that increases total cost is flagged, not recorded as a saving. |
| F11 | As an operator, disable a regressing policy safely. Version policies and support independent rollback of each optimization. | F02, F04, F05, F06 | M / high | Disabling a policy restores baseline behavior on the next turn without corrupting an active tool exchange. Existing sessions remain readable. Verify both flags disabled and one disabled independently. |

## P2 — Explain results

**F12 — Per-task explanation** (M, medium; depends on F03, F05, F10). As a user, inspect session metrics via `/optimize status` and routing decisions via `/subagents status`. Show call counts by purpose, priced and unpriced usage, checks performed, missing evidence, fallbacks and stop reason. Acceptance: totals reconcile with the ledger, explanations contain no private prompt text, and machine-readable stdout stays compatible.

## First review checklist

- Confirm names, trusted configuration scope and rollout behavior before implementing F01.
- Capture baseline fixtures for F03–F05 before changing provider request shape.
- Require a concrete failure example, a baseline comparison and a rollback path for every later mode-specific optimization.
