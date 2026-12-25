# Lean Mode backlog

[Mode contract](README.md) · [Shared foundation](shared-foundation.md) · [Evaluation protocol](evaluation.md)

**Proposal, not current behavior.** With `--cost-efficient`, minimize the total spend needed to deliver one externally verified success. Count failed attempts, retries, planning, delegation, summaries and verification. A smaller prompt or cheaper model is useful only if the whole task benefits.

## Where the current loop spends tokens

At `7abc378f`, `source/agent/loop.ts:930–954` retains the parsed arguments of a tool call and `:1310–1323` appends its result. The next request uses the retained messages and registered schemas (`:768–787`). A successful file replacement can consequently leave the original read, both edit strings and a second read in the next request.

`source/agent/conversation.ts:557–617` generally waits for context pressure before shortening text results. It protects eight recent messages, not eight calls, and retains the start of older eligible results. That can lose a diagnostic at the end of a build log. Active thinking can prohibit rewriting even on forced compaction. The tickets below address these costs without treating a provider's maximum window as a spending target.

## Decision rules

1. Honor instructions, approvals, model and effort pins, data boundaries and hard limits first. Preserve enough budget to check the result and report honestly. Never spend the verification reserve on optional exploration.
2. Prefer avoiding unnecessary work over compressing its output. Retrieve enough evidence to decide the next action. Expand when a result is incomplete, stale or contradictory.
3. Compare the next few requests **with and without** a proposed change. Include cache reads and writes, uncached input, generated output, retrieval, fallback and any summarizer call. Use a conservative one-request horizon when remaining work is unknown. Unknown prices are not zero.
4. Preserve the original tool execution and any recorded transcript. Optimize only the provider-facing view at a safe boundary. Never execute a write again to reconstruct missing context.
5. If evidence is insufficient, recover it or escalate within policy. If neither is possible, report exactly what remains unverified.

## Engineering tickets

**Current milestone:** F04 and comparative benchmarking are deferred and not required for the Lean manual test milestone. C08, C13 and C16 have scoped manual-test implementations described in [Lean manual testing](lean-manual-testing.md); the F04 dependency and the "Compare…" acceptance clauses below stay as the future protocol and are not claimed as met.

Each item is independently switchable. All require the policy and accounting contracts in F02–F03; dependencies below are additional. F04–F06 gate comparative trials and F11 gates rollout. P0 = first controlled pilot, P1 = expand after pilot evidence, P2 = conditional investment. S = 1–2, M = 3–5, L = 6–10 engineering days including review and coverage. Impact is a hypothesis, not a savings estimate.

### P0 — Avoid unnecessary work and protect the result

| ID | User outcome and proposed change | Depends on | Size / impact | Acceptance criteria and signal |
| --- | --- | --- | --- | --- |
| C01 | As a user, finish with enough budget to verify. Allocate a soft exploration allowance and reserve capacity for relevant checks and a final answer. | F05, F06, F07 | M / high | A parallel child cannot consume the reserve. Stop optional calls first. If required work cannot fit a hard limit, surface the shortfall before dispatch. Track incomplete tasks and spend by phase. |
| C02 | As a developer, locate the right code without loading the repository. Start with symbols or file matches, then bounded ranges covering function bodies, callers and relevant constraints. | F08 | M / high | A match outside a capped first page triggers a narrower search before any absence claim. A docstring alone cannot justify a behavior claim. Compare bytes read and correct symbol localization. |
| C03 | As a user, avoid paying twice for the same evidence. Coalesce identical concurrent local text reads and reuse complete, unchanged ranges within a turn. | F08 | M / high | Recheck authorization and content identity. Key by workspace, resolved file, version, range and options. Overlapping requests fetch missing spans. External edits, symlink changes, uncertain freshness or partial results force a fresh read. Preserve one response per tool ID. Measure avoided reads and stale hits; stale hits must be zero. |
| C04 | As a developer, get the useful part of a command result. Prefer structured check outcomes and relevant diagnostics over routine progress output. | F05, F08 | M / high | A known successful test run retains suite, counts, skips and warnings. A failure retains the relevant stack and exit status. Never reduce arbitrary successful commands such as `git diff` to an exit code. Compare returned tokens and diagnostic recovery. |
| C05 | As a user, avoid extra planning calls on narrow work. Route explicit lookups directly to evidence gathering; reuse an applicable plan rather than regenerating it. | C01 | S / medium | Explicit planning requests and opt-outs win. Do not reuse plans from unrelated goals. Compare planning calls and success on matched simple and multi-step tasks. |
| C06 | As a user, recover when a cheap path fails. Use observable signals: missing evidence, unsupported tool format, repeated equivalent failure or a failed relevant check. | C01, F05, F08 | M / high | First restore missing evidence or adjust the approach. Permit one bounded escalation per unresolved cause, then stop or request clarification. No retry of a denied action or uncertain mutation. Track recovery rate, additional spend and duplicate side effects. |

### P1 — Reduce repeated context cost

| ID | User outcome and proposed change | Depends on | Size / impact | Acceptance criteria and signal |
| --- | --- | --- | --- | --- |
| C07 | As a user, pay for a useful working set rather than a full window. Set a soft request target from task type, actual remaining allowance, measured token error and provider limits. | C01, F07, F09 | M / high | Include system text, tools, media and response reserve. Grow the target for unresolved dependencies within hard limits. Never drop governing instructions or open failures to reach it. Track estimate error and overflows. |
| C08 | As a user, preserve discounted prefixes. Batch eligible changes only when predicted savings exceed rewrite, cache refill and recovery costs. | C07, F10 | M / high | With no material new candidates, a second pass leaves messages byte-identical. Keep a cheap warm prefix when rewriting costs more. Measure realized spend separately for cold and warm runs. |
| C09 | As a developer, avoid resending obsolete write arguments. For completed successful file edits, consider replacing a whole historical exchange with a factual record of path, revision, operation, affected ranges and outcome. | C08, F08, F09 | L / high | Retain failed, pending, disputed and rollback-relevant payloads. Never invent schema arguments or alter signed replay. If a provider requires exact history, skip the rewrite. Compare replayed argument tokens, provider rejections and edit correctness. |
| C10 | As a developer, retain current code and meaningful history. Retire superseded reads and redundant outputs only when a newer version covers the needed evidence. | C08, F08, F09 | M / high | A partial reread cannot supersede an entire file. Keep old and new evidence for comparisons. Preserve diagnostics and indicate when an original artifact is unavailable. Measure stale references and reread costs. |
| C11 | As a user, avoid repeated prompt boilerplate. Compact optional catalogs and repeated environment descriptions at construction time using stable ordering and explicit current-state markers. | C08, F10 | M / medium | Preserve policy, project instructions, user constraints and active plan semantics. A branch change is visible immediately. Do not rewrite old snapshots each turn. Compare prefix hit rate and instruction adherence. |
| C12 | As a user, bound the combined result of a parallel batch. Allocate preview space across calls after accounting for expected failures and evidence needs. | C04, C07, F08 | M / high | Ten large results cannot each consume the full batch allowance. Preserve every ID, error state and recovery reference. If required evidence will not fit, split retrieval rather than silently drop it. Measure peak request size and follow-up reads. |

### P1–P2 — Route by demonstrated capability

| ID | User outcome and proposed change | Depends on | Size / impact | Acceptance criteria and signal |
| --- | --- | --- | --- | --- |
| C13 (P1) | As a user, use the harness to choose the least expensive eligible model and effort within the Lean pool for delegated work that reliably handle each task class. Start with narrow extraction and read-only delegation. | C06, F04, F06, [M05](model-catalog.md) | L / high | Filter by authorization, availability, supported tools, input size and data boundary before ranking. Preserve explicit pins. No live switch during an active tool exchange. If evidence or rates are missing, keep the configured model. Compare end-to-end spend including failed routes. |
| C14 (P1) | As a user, avoid premium-rate summaries and plans when a smaller approved call is adequate. Try deterministic state extraction before paid summarization. | C13, C08 | M / medium | Check goals, constraints, file identities, pending checks and unresolved errors against source evidence. Reject omissions; retain source or use an authorized fallback within budget. Include summarizer input and later reconstruction in cost. |
| C15 (P2) | As a user with many integrations, avoid sending unused tool schemas. Offer stable task-specific groups and an authorized discovery path where supported. | C08, F07, F10 | L / workload-dependent | A rare authorized tool remains discoverable. Discovery cannot expose denied tools. Keep the full allowed set if schema changes destabilize replay or cost more. Compare schema spend, tool-selection accuracy and extra turns. |
| C16 (P2) | As a user, avoid delegation and retries that duplicate work. Assign distinct evidence questions to children and share compact findings with provenance. | C03, C06, C13 | M / medium | No child for a lookup cheaper to perform directly. Two independent questions may run concurrently under one budget. Never merge independent verification into its own source evidence. Compare total child spend, wall time and redundant calls. |

## Worked decisions for implementation review

**Large edit followed by a reread.** The original call executes untouched. If the user asks for a regression comparison, both versions matter. Otherwise, after the tool round closes, check whether the newer read covers the changed ranges and whether historical evidence is recoverable. Only then consider C09–C10. If replay must be exact or the prefix is cheaper to keep, leave it alone.

**Two routes for a narrow lookup.** Suppose a direct approved route costs $0.10 and a smaller attempt costs $0.04. A failed small attempt requires $0.12 of additional recovery. At a 20% fallback rate expected spend is $0.064; at 60% it is $0.112. Prefer direct execution in the second case. These are illustrative prices, not a model catalog. Even the cheaper route must pass the quality gate.

**Cache break-even.** If rewriting costs $0.08 up front and saves $0.02 per future request after cache pricing, four requests only break even. Require more than four likely reuses before rewriting for cost alone. Mandatory context-limit recovery is a separate decision.

## Pilot and stop conditions

Use the [paired protocol](evaluation.md). Begin with one change at a time against unset and then evaluate the combined policy. Include cold and warm prefixes, long file replacements, capped searches, high-output parallel calls, explicit model pins and an unavailable verifier. Compare C09 and C10 separately before combining them; both can otherwise claim savings from the same obsolete file version.

- Provisional mode gates: at least **25% lower spend per verified success**, accuracy difference lower confidence bound at least **−2 percentage points**, p95 latency at most **1.15×** baseline and reliability failures up by at most **1 percentage point**.
- Immediately disable the responsible optimization on a permission or hard-limit breach, stale reuse, broken tool pairing, duplicate mutation or unsupported verification claim. Preserve the active round and return to the safe path at the next valid boundary.
- Incomplete pricing, insufficient paired evidence or savings confined to raw tokens cannot establish a win. Record the result as inconclusive and retain the baseline behavior.
