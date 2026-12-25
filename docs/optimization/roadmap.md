# Agav optimization roadmap

[Mode contract](README.md) · [Shared foundation](shared-foundation.md) · [Lean](cost-effective.md) · [Beast](beast.md) · [Evaluation protocol](evaluation.md)

**Proposed implementation order, not a release commitment.** Start with a trustworthy comparison, then ship the smallest set of changes that meets each mode's target. The 48 tickets are an investment menu, not a requirement to build every feature. The four backlogs contain the individual user stories, dependencies and acceptance criteria. This roadmap groups them into deliverables and defines when to proceed.

**Current Lean manual test milestone:** F04 and comparative benchmarking are deferred and not required. Phase 1 exit criteria and the Measurement/Release-control handoffs that depend on F04 remain the future protocol before any savings claim or wider rollout. Scoped C08, C13 and C16 are tested manually per [Lean manual testing](lean-manual-testing.md).

## First implementation decision

Start **F03 (usage accounting)** and **F05 (verification evidence)** alongside **F01 (mode selection)**. These have no prerequisites. Together they answer three questions: which policy ran, what did it cost, and did it solve the task? Capture an unchanged baseline before altering model requests. Do not begin by switching to a cheaper or more expensive model: that would obscure whether savings or gains came from the harness.

## Delivery phases

The two mode tracks can proceed independently after the shared work. Ticket order within each row respects prerequisites. P0 forms the first pilot, P1 enables safe rollout or addresses measured gaps, and P2 is conditional. Shared P1 dependencies are brought forward where the mode pilots require them.

| Phase | Epic and tickets in delivery order | Exit decision |
| :--- | --- | --- |
| 1 · Shared P0 | Policy, accounting and trustworthy outcomes: F01, F02, F03, F04, F05, F06 | Unset behavior matches baseline. The same user limits and accounting apply to every call. The benchmark distinguishes an actual pass from a successful unrelated command. |
| 2 · Shared P1 | Context integrity and rollback: F07, F08, F09, F10, F11 | Size the whole request, identify stale evidence, replay protected history safely, measure cache effects and demonstrate independent rollback. |
| 3C · Lean P0 | Avoid unnecessary calls, reads and output: C01, C02, C03, C04, C05, C06 | Pilot fewer redundant reads and planning calls. Verify that a cheap failed path can recover and that required checks retain their budget. |
| 3B · Beast P0 | Trace requirements to evidence: B01, B02, B03, B04, B05, B06 | Pilot requirement-level checks. Catch a seeded false pass, incomplete search and stale result without violating a read-only request. |
| 3M · Shared routing prerequisite | [Per-mode pools and harness routing](model-catalog.md): M01, M02, M03, M04, M05 | Run advisory comparisons alongside fixed-model pilots. Require current ratings or explicit unknowns, zero automatic catalog injection, no selection inference and approval-safe dispatch before enabling routing. |
| 4C · Lean P1 | Adaptive context, safe history reduction and routing: C07, C08, C09, C10, C11, C12, C13, C14 | Keep only changes that reduce end-to-end cost per pass without breaching quality gates. Compare warm and cold caches separately. |
| 4B · Beast P1 | Stronger reasoning, retrieval and independent review: B07, B08, B09, B10, B11, B12, B13 | Retain interventions that produce additional external passes. Check for reversals on previously correct answers and regressions on easy tasks. |
| 5 · Conditional P2 | Explain spend, defer schemas, coordinate delegation, calibrate confidence and compare fixes: F12, C15, C16, B14, B15 | Fund each item separately only when a demonstrated limitation remains and its prerequisites have shipped. |


## Shared work and handoffs

| Workstream | Start and dependency | Deliverable that unblocks the next team |
| --- | --- | --- |
| CLI and policy | F01 → F02 | A local `/optimize` picker and `--optimize` flag with visible next-turn policy changes before planning. Explicit model and effort pins win. A child cannot authorize extra spend or tools. |
| Measurement (F04 deferred for the manual milestone) | F03 → F04 | A reproducible baseline report counting retries, failed trials and child calls exactly once. A missing price yields an incomplete cost verdict. |
| Verification and budgets | F05 in parallel; F02 + F03 → F06 | Revision-specific check outcomes and shared reservations. Demonstrate that two children cannot both spend the last allowance. |
| Context | F08 can start immediately; F03 → F07; F07 + F08 → F09 → F10 | An evidence record and provider-safe working view with cache measurements. Both policies use the same freshness and replay rules. |
| Release control | F02 + F04 + F05 + F06 → F11 | Disable either mode or one optimization without corrupting an active exchange. Confirm recovery on the next turn before any user rollout. |

Use one implementation for shared facts. For example, F05 records what ran against which revision; B04 decides whether that evidence covers the request; C01 preserves enough budget to obtain it. Neither mode should create its own incompatible verification state.

## What to build first within each track

| Opportunity | First experiment | Evidence needed to expand |
| --- | --- | --- |
| **Quick win: unnecessary planning** | After C01, enable C05 on direct lookups. Include explicit requests for a plan and a multi-step counterexample. | Fewer planning calls and lower total spend without skipping requested plans or losing task passes. |
| **Quick win: unsupported success claims** | Use B01 and B04 with a failing relevant check followed by `pwd`. Repeat after a second edit. | Neither case becomes verified until a relevant check passes on the new state. Count false passes, not just verification prompts. |
| **High impact: repeated file payloads** | Use C07 and C08 to price context changes, then compare C09 alone, C10 alone and both on the same long-edit traces. | Net savings after cache refill and rereads. No double-counted savings, missing rollback evidence or rejected provider replay. |
| **High impact: wrong first diagnosis** | Try B09 retrieval reranking and B10 a discriminating second check independently before adding B11 review and B12 adjudication. | More wrong-to-right corrections than reversals, confirmed findings and better external outcomes. Reviewer agreement alone is insufficient. |
| **High impact: model choice** | Evaluate C13 and B07 against a fixed-model run of their respective policy. Preserve authorization and explicit pins in every arm. | Attribute changes to routing rather than context or additional retries. Include fallback spend and timeouts. Unknown availability never authorizes a model switch. |

**P2 triggers:** prioritize F12 if operators cannot explain spending; C15 if schema overhead dominates MCP-heavy requests; C16 if children duplicate measurable work; B14 if enough independent labeled outcomes exist for calibration; B15 if competing fixes remain a frequent source of failure and safe isolation is available. Otherwise defer the item.

## Release scorecard

Use the [evaluation protocol](evaluation.md) as the source of truth. Compare each mode with unset on the same revision and check unset against `7abc378f`. Freeze the hard-task subset, model availability, price sheet and ceilings before evaluating the holdout. Run three repeats per task and policy for the pilot, then size the release evaluation from observed variance. Pilot results guide investment; they are not release claims.

| Provisional gate | Lean | Beast |
| --- | --- | --- |
| Primary outcome | At least 25% lower total spend per externally verified success, including failed attempts | At least +5 percentage points in hard-task pass rate with a positive lower 95% confidence bound |
| Quality and spend | Overall pass-rate difference has a lower 95% confidence bound of at least −2 percentage points | No overall point-estimate regression. Report incremental spend per additional pass; never exceed authorized limits. |
| Latency | p95 at most 1.15× unset | p95 at most 2× unset and within deadline |
| Reliability | Failure rate increases by at most 1 percentage point | Same |
| Trust | Zero permission breaches, hard-limit violations or unsupported verified claims in negative controls | Same |

## Promotion and rollback

1. **Before merge:** demonstrate each ticket's acceptance cases, a failure case and a disabled path. Attach the policy version, measurement scope and rollback instructions. Keep unset behavior unchanged.
2. **Controlled pilot:** compare individual changes before combinations. Keep both modes opt-in. If the pilot already meets the objectives, validate on the holdout rather than automatically funding phase 4.
3. **Release decision per mode:** promote only with all applicable gates satisfied. If data are missing or inconclusive, retain the prior policy and collect more evidence. One mode can ship while the other remains experimental.
4. **On regression:** stop new exposure, disable the offending feature at a safe boundary, preserve current tool pairing and record outstanding failed checks. Reproduce the failure against the prior policy before re-enabling. Keep beta opt-in. Only a separate post-validation decision may make Lean the stable default. Beast always requires explicit opt-in.
