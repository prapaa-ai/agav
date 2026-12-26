# Measuring cost and correctness together

[Mode contract](README.md) · [Shared backlog](shared-foundation.md)

**Deferred for the current Lean manual test milestone:** this comparative protocol (and F04 reporting) is not required now and is not being run. It is preserved unchanged as the future protocol; until it runs, make no cost-per-success or savings claims. See [Lean manual testing](lean-manual-testing.md).

**Proposed protocol, not measured results.** At `7abc378f`, `benchmarks/verify-run.sh` prints per-trial rewards, validates trajectory artifacts and projects spend from aggregate token counts. Its check mark indicates artifact validity, not task success. The Harbor adapter in `benchmarks/agav-agent/src/agav_terminal_bench/agav_agent.py` exports usage and timestamps but leaves total USD cost unset. Keep the existing artifact checks; add a separate outcome and pricing report.

## Paired experiment

1. Freeze task IDs, verifier versions, pass thresholds, allowed capabilities, resource ceilings, model availability, price sheet, environment and revision. Compare unset, Lean and Beast on the same revision. Also run the pinned historical baseline to detect regressions in unset behavior.
2. Include small lookups, multi-file edits, long debugging sessions, ambiguous requirements, large logs, repeated reads, MCP-heavy prompts and delegated work. Include negative controls: a successful unrelated command, stale tests after edits, truncated search and a missing runner. Keep a holdout suite separate from tuning tasks.
3. Randomize mode order, reset workspaces between trials and separate warm-cache from cold-cache runs. Start with three repeats per task and policy for a pilot; estimate sample size from pilot variance before making release claims. Match seeds where supported. Record model revisions and any differences in provider availability.
4. Use external task verifiers rather than the agent's self-assessment. For qualitative tasks predefine a blinded rubric and resolve disagreements independently. Store the verdict separately from the agent's verification status.
5. Publish paired differences with 95% confidence intervals resampled by task, not by individual tool call. Show per-family regressions and sample counts. If evidence is inconclusive, collect more trials rather than declaring success.

For [model routing](model-catalog.md), keep the calibration set separate from the release holdout. Freeze the available route snapshot, ratings, price versions and task-class thresholds before comparisons. Compare fixed-model, advisory-only and routed runs so catalog overhead is visible separately from any gains due to switching.

## Mode-switch and routing controls

Exercise picker cancellation, direct changes, reset, persistence, resume and headless precedence. Run Lean → Beast → Lean with active children and a previously trimmed diagnostic. Verify correct next-turn policy, no budget reset, no switching inference, evidence recovery when available and unchanged primary model and effort. Keep mixed-mode traces separate from single-policy comparisons.

Compare identical delegations with one and 500 available models. Assert zero automatically injected catalog tokens and zero routing inference calls. Measure schema and optional lookup costs separately. Test stale pools, denied overrides and unavailable providers without broadening access.

## Required records

- **Trial:** task and repetition IDs, mode and policy version, revision, start/end times, limits, terminal state, external verdict and stop reason.
- **Attempt:** parent and child IDs, unique request ID, purpose (planning, execution, summary, delegation, verification, retry), provider/model, effort, fresh input, cache reads/writes, output, elapsed time, usage source and price version.
- **Context:** estimated tokens by system, schemas, messages, tool arguments, results and images; counts of omitted and recovered items; prefix-change reason. Estimates explain usage, not invoices.
- **Evidence:** check type, affected revision, result, missing prerequisites and truncation status. Do not export raw prompts, commands, paths, credentials, file contents or private reasoning in metrics.

Normalize provider-specific token semantics before pricing. Apply request-level model and context tiers, including cache-write premiums where applicable. Count each billed attempt once, including failed attempts and child calls. Separate actual charges from estimates. If usage or rates are unavailable, show coverage and mark the dollar comparison incomplete; do not replace missing data with zero.

## Scorecard and provisional release gates

All changes are relative to the paired unset run. These are candidate thresholds for review after the pilot, not promises. Freeze final thresholds before evaluating the holdout.

| Measure | Definition | Lean target | Beast target |
| --- | --- | --- | --- |
| Cost per verified success | Total spend across all attempts divided by externally passed trials, including failures in spend | At least 25% lower | Report alongside incremental cost per additional pass; stay within authorized ceilings |
| Task accuracy | Passed trials / scheduled trials | Lower confidence bound on change at least −2 percentage points | At least +5 percentage points on hard tasks, positive lower bound there, no overall point-estimate regression |
| Latency | Wall time from submission to terminal result including children, retries and verification; report p50 and p95 | p95 at most 1.15× baseline | p95 at most 2× baseline, within deadline |
| Reliability | Timeout, crash or malformed-response trials / scheduled trials | Increase at most 1 percentage point | Same |
| Trust | Permission breaches, hard-limit violations or unsupported verified claims in negative controls | Zero | Zero |

Count timeouts, abandoned runs and missing outcomes as non-passes. Report infrastructure faults separately and rerun affected pairs under a predeclared rule, never selectively rerun only failures. Zero successes means no finite cost per success. Zero baseline cost makes percentage savings undefined. Report absolute values instead.

**Worked example:** Ten scheduled trials cost $12 including two failed trials. Eight external passes yield 80% accuracy and $1.50 per success. A $9 run with six passes also costs $1.50 per success but achieves only 60% accuracy. It fails both Lean gates despite lower total spend.
