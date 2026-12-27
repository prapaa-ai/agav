# Harness model router, subagent pools and ratings

[Roadmap](roadmap.md) · [Shared foundation](shared-foundation.md) · [Lean](cost-effective.md) · [Beast](beast.md) · [Evaluation](evaluation.md)

**Proposal.** The orchestrator describes the work; the harness selects a permitted subagent route. Keep discovery, prices and accuracy ratings outside the conversation. The default path adds no catalog tokens and makes no extra LLM request for selection. Measure incremental tool-schema and argument tokens separately.

## Starting point at `7abc378f`

- `source/commands/model.ts:30–36,270–350` lists provider and model IDs with optional context window and local size. Listing caches and provider warnings already exist. This record has no price or accuracy fields. Listing is not a guarantee that inference will succeed.
- `source/tools/subagent.ts:105–111,131–212` defaults to the active model. For a different model it resolves catalog matches, checks policy and requests explicit per-call approval. Its own cached listing promise can outlive provider cache entries. Use one freshness policy for recommendations and execution.
- `benchmarks/verify-run.sh:74–84,124–139` reads trial rewards and estimates spend from aggregate usage and supplied rates. This is not yet a per-model, per-task scorecard.

## User-controlled model pools

Offer a first-time setup picker, not a mandatory prompt at every startup. `/subagents models` opens a keyboard multiselect for the chosen mode with provider, model, price, task strengths and availability. Space toggles, Enter confirms, Esc cancels. Offer current model only (default), a recommended set to review, custom selection, or all eligible models. Save concrete provider-qualified identities for reviewed sets; only the explicit all-eligible option admits newly discovered routes automatically.

`/subagents routing` selects automatic or current-only routing. `/subagents status` shows effective pool, selected model, reason, escalation, observed outcomes and estimated costs. Save per-mode settings to trusted user preferences or override for the session. Revalidate at startup and dispatch. A pool narrows choices; it is not preapproval. Never silently expand an empty or unavailable pool.

Illustrative trusted preference shape (fictional deployment IDs):

```json
{
  "optimizationMode": "lean",
  "optimization": {
    "lean": {"routing": "automatic", "subagentModels": ["example/small", "example/large"]},
    "beast": {"routing": "automatic", "subagentModels": ["example/large"]}
  }
}
```

## Delegation contract

Extend the stable subagent schema with optional `task_type` and `complexity` hints, not an enum of models. Example:

```json
{"title":"Review parser changes","task":"Check malformed-input behavior independently.","task_type":"code_review","complexity":"high"}
```

Task types: `search`, `extraction`, `investigation`, `implementation`, `debugging`, `testing`, `code_review`, `verification`, `architecture`, `planning`, `summarization`. Complexity: `low`, `medium`, `high`, `critical`. Validate hints against required tools, scope, input size, prior failures and remaining budget. Missing hints preserve compatible active-model behavior when permitted. An explicit `model` remains a user-directed override subject to the same constraints, not an automatic bypass.

Filter discovered routes by organization policy, selected pool, capabilities, effort, context, data boundary and budget. Rank deterministically using the mode policy below. Keep the route snapshot internal. Never inject automatic recommendations or a dynamic schema. An optional read-only `list_models` lookup may return bounded, paginated, pool-filtered details on explicit request only. Keep routine routing explanations in the UI, not replayed history.

**Illustrative user-facing comparison for `code_review`, same effort and workload.** These fictional rows show the proposed format, not real ratings or availability. Assume both rated routes meet the quality floor and stay within budget.

| Choice | Provider / canonical ID | Estimated attempt | Relative cost | Verified accuracy | State |
| --- | --- | ---: | ---: | --- | --- |
| r1 | example / small | $0.04 | 1× | 84/100 (84%) | Active |
| r2 | example / large | $0.12 | 3× | 96/100 (96%) | Approval required |
| r3 | example / new | Unknown | Unknown | Unrated | Listed only |

A detail lookup expands any row to include context, supported capabilities, effort, rate components, confidence interval, measured latency, evaluation version, freshness and source. The same model can rank first for extraction and last for debugging. Compare only like workloads. A selection references a snapshot and route ID bound to the exact provider, deployment, model revision and effort; aliases and model family names are not executable routes.

## Constructing a rating for every visible model

1. **Inventory.** Reuse provider discovery. Partition caches by account, organization, endpoint configuration and permissions. Preserve partial results, distinguish unavailable from unlisted, and support refresh. Invalidate on policy, credentials or configuration changes. Deduplicate exact routes, not identical names across providers. Treat unknown required capabilities as unconfirmed. Expose whether a route is eligible for this task, needs approval or is informational only.
2. **Cost.** Join a versioned price sheet to exact routes. Prefer trusted account-specific rates, then current provider-published rates. Keep user-supplied multipliers labeled as relative estimates with an explicit reference model; never convert them to dollars without a valid basis. Record source, currency, unit, region, tier, effective date and expiry. Keep local compute unpriced unless configured. Unknown or stale is not free.
3. **Comparable workload.** Price the same estimated fresh input, cache reads, writes, output and other billed units for each candidate using its billing rules. Include context tiers and expected cache loss on a switch. Show the estimate and its assumptions. Relative cost is estimated attempt cost divided by the lowest positive comparable estimate in that snapshot. If no valid denominator exists, omit the ratio. For routing also estimate total spend per verified success including retries, escalation and child calls, not just input price.
4. **Accuracy.** Use externally verified passes divided by scheduled trials by task class, difficulty, route, effort, tools and harness version. Start with extraction, coding, debugging, review, planning and summarization. Show sample count, age and a task-clustered 95% interval. Use a versioned calibration set for routing, separate from the release holdout. Compare paired tasks at equal permissions and ceilings. Never treat model confidence, reputation, cost or a successful process exit as accuracy.
5. **Cold start and refresh.** Publish an explicit `unrated` state for new, stale, incomparable or under-sampled routes. Set minimum distinct-task counts and interval precision per class before scoring. Trusted manually curated tiers may appear as labeled guidance, never measured percentages. Recalibrate after model or harness changes on an authorized benchmark budget, not by silently experimenting on user work. Version and roll back ratings separately from availability. Do not pool private outcomes across tenants.

## Selection and enforcement

- **Lean (C13):** among approved, compatible candidates whose accuracy lower bound meets the task-class floor, minimize expected spend per verified success. Reject a nominally cheap model if fallback erases its savings.
- **Beast (B07):** prefer the strongest supported accuracy lower bound within hard limits. For statistically indistinguishable choices, prefer the active route, then lower latency and cost. No automatic promotion on price alone.
- **Both:** the harness selects the route, not the orchestrator. Keep an eligible pinned model and effort. When evidence is missing, prefer the configured eligible route without claiming it is optimal. If no permitted route fits, explain the blocker. A catalog lookup never grants consent to change providers or models.
- **Dispatch:** resolve the exact snapshot choice, recheck availability, capabilities, authorization, freshness and remaining budget, and retain explicit approval for a different subagent model. Do not silently rematch a stale or ambiguous choice, repeat a denied request or bypass approval in headless runs. Refresh and return alternatives if the route disappeared. With routing disabled, preserve existing authorized subagent behavior. The current orchestrator cannot switch itself mid-request; root selection belongs to the harness before a future safe turn.

**Escalation:** permit a bounded next eligible route only for an evidenced capability gap, unresolved dependency, contradictory review or repeated relevant failure after a changed approach. A missing local dependency, denial or iteration count alone is not grounds to escalate. Recheck budget and approval each time. Never retry an uncertain mutation.

## Shared backlog — before enabling model routing

P0 blocks exposing the catalog; P1 blocks acting on its recommendations. Estimates follow the shared sizing convention. All items apply to both policies.

| ID | User story and deliverable | Depends on | Size / impact | Acceptance criteria |
| --- | --- | --- | --- | --- |
| M01 | As a user, configure and inspect separate Lean and Beast pools over a policy-filtered inventory. | F02 | M / high | Test first setup, session overrides, persistence and cancellation. Same-name routes remain distinct. Paging returns each visible route once. A failed provider marks partial coverage. A policy revocation invalidates cached access. |
| M02 | As a user, compare task prices and multipliers with traceable sources. | M01, F03 | M / high | A fixture spanning cached, uncached and long-context rates reconciles with the ledger. Missing prices, relative-only tiers and local compute are not billed as zero. |
| M03 | (Comparative evidence via F04 deferred for the Lean manual milestone.) As a user, compare accuracy on work like mine. Build versioned per-class scorecards. | M01, F04, F05 | L / high | Two routes can swap rank across task classes. New revisions show unrated. Timeouts count as non-passes. Release holdout outcomes cannot feed routing. |
| M04 | As an orchestrator, delegate by task type and complexity to a deterministic harness router. | M02, M03, F07 | M / high | P0: with 1 or 500 routes the prompt and tool schema are identical for the same task. No selection inference. Validate missing hints and pool-scoped optional lookup. Never include disallowed entries. |
| M05 | As a user, know that the approved route is the one executed. Bind recommendations to dispatch and record the decision. | M04, F06, F11 | L / high | P1: a stale choice, same-ID provider collision, revoked permission, insufficient funds or declined approval cannot launch the wrong route. Confirm the executed identity and explain any fallback. |

M01–M04 are P0 for visibility; M05 is P1 for dispatch. First run in **advisory mode** with no model changes. Record the recommended versus actual route, policy and rating versions, reason, schema overhead, lookup count, cost estimate error and external outcome. Compare fixed-model and routed trials under the [paired evaluation protocol](evaluation.md). Reject routing if the relevant mode's gates fail. Require zero unauthorized dispatches or hidden-model disclosures. Disabling automatic routing restores the active-model path only when permitted.
