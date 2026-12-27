# Lean manual testing — scoped C08, C13, C16

[Mode contract](README.md) · [Lean backlog](cost-effective.md) · [Roadmap](roadmap.md) · [Evaluation protocol](evaluation.md)

**Milestone scope.** F04 and comparative benchmarking are **deferred and not required** for this manual milestone. The paired-trial protocol in [evaluation.md](evaluation.md) and F04 in [shared-foundation.md](shared-foundation.md) are preserved as the future protocol. Until they run, these features carry **no measured-savings claim**. Nothing here is a benchmark, and the backlog's "Compare…" acceptance clauses are unmet.

Sources read: `source/agent/lean-routing.ts`, `source/agent/lean-context.ts`, `source/tools/subagent.ts`, `source/agent/optimization.ts`, `source/commands/optimize.ts`.

## What is implemented (scoped)

| Ticket | Scoped behavior | Not covered |
| --- | --- | --- |
| C08 (`lean-context.ts`, `LeanContextCache`) | Within one loop, Lean with the `context` feature keeps the previous request's prefix and rewrites only new tail edits. A warm rewrite of earlier previews happens only when the request is over its soft target and a forecast says it nets positive after refill and recovery. Otherwise it keeps the warm prefix. Signed-thinking, opaque provider metadata and comparison intent leave the request unchanged. Decisions: `no_change`, `cold_edits`, `keep_warm`, `rewrite_warm`, `missing_usage`, `missing_price`, `signed_replay`, `comparison`, `evidence_restored`. | Applies to plain-text `read_file` results in the current turn. It does not rewrite tool arguments (C09). Token counts are heuristics. The forecast needs provider usage and one flat price tier, and it is not realized savings. There is no cold/warm spend measurement. |
| C13 (`lean-routing.ts`, `subagent.ts`) | The harness may swap a delegated child to a cheaper model from a host-supplied route pool. Eligible only for Lean, interactive (not headless), a low-complexity `extraction` or `search` task, read-only built-in lookup tools (`read_file`, `find_files`, `grep_search`, `list_directory`), no explicit `model`/`effort`, task ≤ 8 KiB, no write or independent-check wording, and enough iteration budget. The pool is filtered by provider, effort, availability, expiry, context window, output limit, tools, trials ≥ 40 and org policy. A candidate needs the same calibration ID as the baseline and a lower95 at or above the class floor (extraction 0.90, search 0.85). Its failure-adjusted cold score must also beat the configured model's cost. | Scoring uses cold `inputUsdPerMillion`/`outputUsdPerMillion` only. No live switch of the parent. Writes, review and verification are never routed. There is no end-to-end spend comparison including failed routes. |
| C16 (`subagent.ts`) | Children get a small allowance (text only, up to 2,048 output tokens, workspace-restricted lookups of ≤ 4 KiB). With `reuse_inflight: true`, an identical concurrent automatic read-only delegation is rejected with a "use the first result" message. Calls that match the independent-check pattern are never routed or merged. The schema steers the model toward direct tools for simple lookups. | No shared findings store or assignment of distinct questions. There is no shared child budget beyond the existing iteration budget. Only exact duplicates are suppressed, and only for automatic routes. |

## Manual test setup

1. Interactive Lean on: `/cost-efficient on`. Confirm with `/cost-efficient`; the status bar shows **⚡ Lean**. It applies from the next turn.
2. Lean off: `/cost-efficient off`. Re-run the delegation below and confirm no route approval appears and the child uses the configured model. To disable only routing from the host, start with `AGAV_LEAN_DISABLE=routing` (`all` disables every Lean feature; `context` disables C08). Set these variables before launch.
3. Provide routes before starting agav. It is a host snapshot, read from the environment:

```sh
export AGAV_LEAN_ROUTES='[
  {"provider":"anthropic","model":"example-large-2025-01-01","immutable":true,"effort":"medium",
   "available":true,"expiresAt":"2099-01-01T00:00:00Z","contextWindow":200000,"maxOutputTokens":8192,
   "tools":["read_file","find_files","grep_search","list_directory"],
   "inputUsdPerMillion":3.00,"outputUsdPerMillion":15.00,
   "priceVersion":"fictional-2099-01","cacheReadUsdPerMillion":0.30,"cacheWriteUsdPerMillion":3.75,
   "classes":{"extraction":{"calibration":"fictional-set-1","trials":50,"lower95":0.95},
              "search":{"calibration":"fictional-set-1","trials":50,"lower95":0.95}}},
  {"provider":"anthropic","model":"example-small-2025-01-01","immutable":true,"effort":"medium",
   "available":true,"expiresAt":"2099-01-01T00:00:00Z","contextWindow":200000,"maxOutputTokens":8192,
   "tools":["read_file","find_files","grep_search","list_directory"],
   "inputUsdPerMillion":0.25,"outputUsdPerMillion":1.25,
   "priceVersion":"fictional-2099-01","cacheReadUsdPerMillion":0.03,"cacheWriteUsdPerMillion":0.30,
   "classes":{"extraction":{"calibration":"fictional-set-1","trials":50,"lower95":0.93},
              "search":{"calibration":"fictional-set-1","trials":50,"lower95":0.90}}}
]'
```

All names, prices, dates and statistics above are fictional. Replace the fictional rates, calibration data, limits and expiry with trusted values. Set `provider` and the two `model` IDs so the larger one equals your **configured primary model**, and set `effort` to your active effort. Rules the loader enforces: the whole JSON is rejected on any malformed or duplicate (provider, model, effort) row. Each row needs `immutable: true` and an exact model ID (no `latest`, `auto`, `preview`, `stable` or `default` segments). `expiresAt` is strict UTC ISO. Prices and limits must be positive. At most 256 rows and 256,000 characters.

**Optional flat fields.** C08 uses `priceVersion` and both nonnegative cache rates from the fresh, exact provider/model/effort row for its forecast. Without trustworthy usage and prices it keeps the warm prefix. These fields do not change cold route scoring or price the session ledger.

`/cost-efficient` reports local routing readiness and the context policy. A configured pool is not a dispatch guarantee. Check the approval prompt to see which alternative the harness proposes.

## Manual checks

- **Routing and explicit approval (C13).** In Lean, ask the agent to delegate a narrow low-complexity extraction, e.g. "use a subagent to extract the function names from `README.md`". Expect an explicit-approval prompt (`subagent_model`) naming the provider, the cheaper model and the active model. The prompt is explicit-approval-only (no "always" option). Deny returns "Automatic subagent model change was not approved." and no child starts. Approve starts the child on the cheaper model. A config, tool, budget or snapshot change between approval and start aborts with "no longer eligible".
- **Configured fallback.** Make the route ineligible and confirm the child silently uses the configured model with no approval: set `"available":false`, a past `expiresAt`, `trials` < 40, `lower95` below the floor, a different `calibration`, a model ID that isn't the active one, a malformed JSON edit, an `effort` mismatch, unset `AGAV_LEAN_ROUTES`, or give the task an explicit `model`. Also test a write-style or "verify/review" task and headless mode (`agav --print …`): none is routed. A user-requested explicit model keeps its existing path and pins.
- **C16.** Ask for two identical concurrent delegations with `reuse_inflight`: the second reports an identical delegation in progress. Two different questions both run. An independent verification task is never merged.
- **C08.** In a Lean session read a large file twice, then continue. Expect byte-identical earlier messages when nothing new arrives. Check that signed-thinking turns and "compare" requests leave the history unchanged. The optional loop callback `leanContext.onSignal` exposes decisions without content, and `missing_price` is expected when no flat pricing is available.
- **Rollback.** With `AGAV_LEAN_DISABLE=all`, or after resetting to an unset default, confirm baseline behavior on the next turn.

## Rollout limitations

- Manual milestone only: **no benchmark, paired outcome, price-provenance report or savings claim.** F04 (and F11 rollback sign-off, F05/F06 gates for wider rollout) remain unsatisfied; Lean stays opt-in.
- Routing needs a host-attested snapshot in `AGAV_LEAN_ROUTES`; agav does not discover models, validate accuracy evidence or verify that IDs are immutable. Stale or wrong evidence gives wrong routes. Entries are only as good as their calibration.
- Only extraction and search classes, interactive sessions, one provider's pool at a time, the active effort, and built-in read-only lookup tools.
- Pool must contain more than one fresh model including the active one. Otherwise routing reports "configured model only" or "off".
- Cost comparison is a cold, like-for-like estimate; cache prices are not used for routing. Failed-route spend is not measured end to end.
- Env snapshot is captured per loop; changing `AGAV_LEAN_ROUTES` mid-turn invalidates routing for that loop (falls back to the configured model).
