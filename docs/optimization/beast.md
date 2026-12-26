# Beast Mode backlog

> **Deferred.** Beast mode has been removed from the CLI for now. Only Lean remains, exposed as `/cost-efficient [on|off]` and `--cost-efficient`. This document is retained as a future proposal.

[Mode contract](README.md) · [Shared foundation](shared-foundation.md) · [Evaluation protocol](evaluation.md)

**Proposal, not current behavior.** With `--optimize beast`, maximize independently verified task success within the user's permissions, budget and deadline. Spend extra effort where it could change a decision. A direct lookup with conclusive evidence needs no second agent. A cross-module fix with conflicting checks needs more than a confident final answer.

## What the existing harness establishes

At `7abc378f`, `source/agent/loop.ts:1234–1255` invalidates earlier checks after a successful `edit_file` or `write_file`, including checks in the same batch. In a later batch, any `run_command` can count as a check. A failing result wins within that batch, but a later unrelated successful command can clear the failure state. The final-response path at `:956–968` can request verification twice; that limit bounds prompting, not correctness.

`source/tools/subagent.ts:227–230,315–327` starts a child with a fresh conversation and a shared iteration budget. This makes a separate review possible. It does not make the review independent if the parent supplies its preferred conclusion or if both agents rely on the same incomplete search.

## Decision rules

1. Convert the request into observable requirements, including prohibitions. Ask for clarification only when materially different interpretations remain and the next action would be hard to reverse.
2. Inspect implementations, callers and relevant contracts before committing to a diagnosis. Flag incomplete searches. Separate a direct observation from an inference and from a user-supplied assumption.
3. For uncertain work, identify a check that would distinguish competing explanations. Prefer that check over repeating the same reasoning with a larger model. Keep a brief record of hypotheses, predictions and observations, not private reasoning traces.
4. Verify each material requirement against the final relevant state. Independent review can find a missing check but cannot substitute for a check that did not run.
5. Stop when the requirements are covered or no permitted action can resolve the remaining uncertainty. Report failures, blocked checks and unverified claims separately. Never treat a budget limit as evidence of success.

## Engineering tickets

All tickets inherit F02–F03 for policy and accounting. Additional dependencies appear below. F04–F06 gate comparative trials; F11 gates rollout. P0 = first controlled pilot, P1 = expand after pilot evidence, P2 = conditional research. S = 1–2, M = 3–5, L = 6–10 engineering days including review and coverage. Impact is expected, not measured.

### P0 — Establish what a correct result requires

| ID | User outcome and proposed change | Depends on | Size / impact | Acceptance criteria and signal |
| --- | --- | --- | --- | --- |
| B01 | As a user, have every requested outcome and constraint tracked. Associate each requirement with an observable acceptance condition and explicit exclusions. | F05 | M / high | A request to explain without editing produces no mutations. A two-part request cannot finish as fully verified after only one part passes. Track omitted requirements and unnecessary clarifications. |
| B02 | As a developer, get a diagnosis grounded in the actual execution path. Trace definitions, dispatch, callers, configuration and alternate branches using symbols, search and targeted reads. | B01, F08 | M / high | A misleading comment and a same-name decoy do not outweigh the invoked implementation. A capped search cannot support a repository-wide absence claim. Measure correct localization and missed affected callers. |
| B03 | As a user, retain the evidence that matters through long tasks. Build a compact record of requirement, source location, revision, observation, conflicting evidence and open question. | B02, F07, F09 | M / high | Compaction preserves unresolved failures and constraints. A changed file invalidates dependent observations. A missing artifact is marked unavailable, not reconstructed as fact. Measure stale claims after compaction. |
| B04 | As a developer, verify the requested behavior rather than mere command completion. Map applicable checks to requirements and the final workspace state. | B01, F05, F08 | L / high | An unrelated shell success cannot clear a relevant failure. Same-batch checks do not verify concurrent edits. Zero collected tests, skipped cases and unavailable runners are not passes. Measure false verification and missed regressions. |
| B05 | As a user, receive claims I can check. Compare the proposed answer with recorded observations and actual changes before delivery. | B03, B04 | M / high | Reject invented paths, commands, test counts and success claims. Distinguish inspected behavior from executed behavior. A read-only task may be answered from inspected sources without pretending tests ran. Audit unsupported material claims and omissions. |
| B06 | As a user, get a useful recovery attempt when evidence is missing. Choose the next action by failure cause, reserve time to report, and stop repeated unproductive attempts. | B04, F06 | M / high | Truncation triggers targeted retrieval; a failed check leads to diagnosis; a denied action stays denied. With no new evidence or authorized alternative, stop. Track recovered failures, repeated attempts and deadline misses. |

### P1 — Invest additional reasoning where it changes the answer

| ID | User outcome and proposed change | Depends on | Size / impact | Acceptance criteria and signal |
| --- | --- | --- | --- | --- |
| B07 | As a user, route delegated work through the harness to the most accurate eligible model and effort in the Beast pool. Rank approved combinations by calibration-set success, supported tools, context fit and time to completion. | B06, F04, F07, [M05](model-catalog.md) | L / high | Prefer higher reasoning effort only where measured helpful. Respect explicit model and effort pins. Never switch within a protected tool round. If availability or evidence is uncertain, retain the configured eligible route or report the blocker. Compare pass rates by task class. |
| B08 | As a developer, cover cross-module interactions without conflicting edits. Split work by dependencies and contracts; give each independent investigation a distinct question and one owner for integration. | B01, B03, F06 | M / high | Independent reads may run concurrently. Writers cannot race on shared files. A changed interface reopens dependent checks. Child summaries alone do not close integration requirements. Measure integration failures and duplicated work. |
| B09 | As a developer, see the most diagnostic sources first. Rerank retrieved candidates by direct call-path evidence, revision, symbol identity, caller coverage and counterexamples. | B02, B03 | M / high | Preserve contradictory evidence and at least one relevant alternate path when present. Generated duplicates cannot crowd out the source. On a labeled fixture compare recall among the first ten results and final diagnosis accuracy against plain search. |
| B10 | As a user, avoid plausible but incorrect first diagnoses. Trigger a second reasoning pass for contradictory evidence, unresolved high-impact assumptions or a failed reproduction. | B03, B06 | M / high | The second pass names a distinct prediction and a permitted discriminating check. If it adds no evidence, do not repeat it. Compare wrong-to-right corrections with right-to-wrong reversals against a single pass. |
| B11 | As a developer, get an independent challenge to risky changes. Give a read-only reviewer the requirements, final diff and permitted evidence sources, withholding the author's verdict. | B04, B08, F06 | L / high | Reviewer reproduces a seeded defect independently and returns a location and counterexample. A reviewer without access reports the gap. No unapproved provider change, review edits or recursive delegation. Measure unique confirmed findings, false alarms and review time. |
| B12 | As a user, resolve conflicting reviews through evidence. Compare each objection with the latest state and run the smallest permitted check that separates the claims. | B05, B10, B11 | M / high | One reproducible counterexample overrides multiple unsupported approvals. A stale objection is rechecked. An unresolved disagreement remains visible. Measure incorrect resolutions and regressions introduced by review fixes. |
| B13 | As a developer, catch collateral damage. Select regression checks from changed contracts, downstream callers, error paths and boundary values, then widen only for uncovered risk. | B04, B08 | L / high | A targeted pass cannot mask a failing dependent consumer. Distinguish pre-existing failures only with comparable baseline evidence. Never reset user work to manufacture a baseline. Track escaped regressions and added latency. |

### P2 — Validate before automating further escalation

| ID | User outcome and proposed change | Depends on | Size / impact | Acceptance criteria and signal |
| --- | --- | --- | --- | --- |
| B14 | As a user, distinguish strong evidence from uncertainty. Derive a per-requirement confidence score from freshness, coverage, independent corroboration, unresolved conflicts and missing checks. | B05, B12, F04 | L / medium | Fit on development data and assess calibration on unseen tasks with reliability plots and Brier score. Compare to a task-class base rate. With sparse data, show evidence status only. No score can override a failure or turn an unrun check into a pass. |
| B15 | As a developer, compare competing fixes when one approach repeatedly fails. Evaluate bounded alternatives against the same acceptance conditions in isolated, authorized environments. | B07, B10, B13, F06 | L / workload-dependent | At most two candidates in the pilot. No parallel writes to the user's checkout. Reject candidates that weaken requirements or bypass checks. Reverify the selected result after integration. Compare incremental passes, regressions and spend against one candidate. |

## Worked decisions for implementation review

**A shell command masks a failure.** The agent changes a parser, the relevant malformed-input check fails, then `pwd` succeeds. B04 keeps the parser requirement failed. B06 inspects the failing input rather than rerunning the same command blindly. After a repair, rerun the parser check and any affected consumer check. If the runner becomes unavailable, report the previous failure and that the repair remains unverified.

**A reviewer and author disagree.** The author says a new default applies to interactive and headless execution. The reviewer finds an early return on the headless path. B12 traces each entry point with the same configuration. If execution is prohibited, cite the observed branches and qualify runtime behavior. Agreement between models is not an alternative to checking the branch.

**A simple lookup has conclusive evidence.** The user asks where a flag is parsed. Read the parser and confirm the caller. Return the location and relevant behavior. Do not launch a planner, second model or reviewer solely because Beast Mode is selected.

## Pilot and stop conditions

- Follow the [paired protocol](evaluation.md). Define the hard-task subset before running the holdout. Include hidden consumer regressions, misleading comments, failed checks followed by unrelated successes, incomplete retrieval, long-context rewrites, unavailable models and denied execution.
- Compare the evidence-first pilot with unset. Add stronger routing, reranking, second passes and independent review separately before combining them. Give each comparison the same authorized ceilings. Count regressions on easy tasks as well as additional hard-task passes.
- Provisional gates: **at least +5 percentage points on hard tasks** with a positive lower confidence bound, no overall point-estimate regression, p95 latency at most **2×** baseline within the deadline, and reliability failures up by at most **1 percentage point**.
- Report total spend and the difference in spend divided by additional external passes on matched trials. If there are no additional passes, report no demonstrated accuracy gain rather than a misleading ratio. Do not promote an expensive extra pass on reviewer agreement or confidence alone.
- Stop rollout on any permission breach, hard-limit violation or unsupported verified claim in negative controls. Disable the responsible feature at a safe boundary. Keep unresolved work visible and the original transcript intact where recording is enabled.
