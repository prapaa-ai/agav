# Agav optimization modes — design proposal

**Status:** Lean mode is live as `/cost-efficient [on|off]` and `--cost-efficient`. Beast and the multi-mode `/optimize` picker are deferred; the Beast material below is a proposal, not available. Baseline: `beta` at `7abc378f`. Unset keeps existing defaults.

## Decision

Offer two objectives under one selector. Both must respect the same permissions, evidence requirements, and user limits. The choice is about where to spend effort, not whether correctness matters.

| Mode | Optimize for | Reject a change if… |
| --- | --- | --- |
| Lean (`lean`) | Lowest total spend per independently verified success | Savings come from abandoning difficult tasks, hiding failures, or dropping necessary evidence. |
| Beast (`beast`) | Highest independently verified task success within authorized limits | Extra calls add no measurable correctness benefit or exceed the user's limits. |

For the current scoped Lean manual test (F04 and comparative benchmarking deferred), see [Lean manual testing](lean-manual-testing.md). Start with the [implementation roadmap](roadmap.md) for the order, estimates and release criteria across all 48 tickets. The [harness router](model-catalog.md) uses per-mode subagent pools and internal model ratings without injecting the catalog into prompts. Both modes use the [shared engineering backlog](shared-foundation.md) and [evaluation protocol](evaluation.md). The [Lean Mode backlog](cost-effective.md) details how to reduce spend without losing evidence. The [Beast Mode backlog](beast.md) covers when deeper investigation and independent verification can improve accuracy.

> **Current scope:** Beast and the multi-mode `/optimize` picker were removed for now. Only Lean ships, as `/cost-efficient [on|off]` and `--cost-efficient`. The Beast material below is a deferred proposal.

## User contract

| Interface | Behavior |
| --- | --- |
| `/cost-efficient` | Show whether cost-efficient (Lean) mode is on, its source, primary model and effort, routing, context policy and observed usage. |
| `/cost-efficient on` / `off` | Enable or disable Lean from the next turn and save it as the default for future sessions (`optimizationMode` in `~/.agav/config.json`; `off` removes the key). If saving fails, the change is session-only. |
| `agav --cost-efficient` | Enable Lean for this invocation, including headless runs. Never saved. |

Precedence: session `/cost-efficient` → `--cost-efficient` → `-c optimizationMode=lean` → trusted user `optimizationMode` (`lean`) → unset (off). A workspace cannot enable it. Resume resolves settings afresh.

A persistent **⚡ Lean** status-bar label shows when on; pending changes appear separately.

### Mid-conversation switching

Apply the last confirmed change at the next turn boundary, before planning. When busy, accept direct overrides for the next turn and defer the picker until idle. Preserve history, budgets, permission gates and in-flight tool calls or children. Future children inherit their turn's policy. Do not force compaction, rewrite a protected prefix or restart a session on switching.

- **Lean → Beast:** identify missing evidence; recover only relevant retained material, recheck freshness and distinguish current files from historical versions. Report unavailable evidence rather than reconstructing it.
- **Beast → Lean:** keep unresolved issues, requirements and current verification evidence. Retire redundant investigation payloads at the next safe, cost-beneficial boundary.

## Shared execution architecture

Resolve a versioned policy once at the start of a turn, **before** optional planning. Pass that immutable snapshot through interactive, headless, session, skill, custom-agent and subagent entry points. Keep the mutable budget and usage ledger shared across descendants. Child restrictions may tighten, never widen, parent limits.

1. **Before inference:** validate provider capabilities, estimate the entire request, reserve capacity for the response and required verification, and record the purpose of the call.
2. **At execution:** enforce current tool gates. Capture result identity, freshness, truncation and retrieval metadata. Never reuse a mutating operation as though it were a read.
3. **Before replay:** project working context separately from display and recorded history. Respect provider replay requirements and active thinking blocks. Compare expected savings against lost prefix reuse.
4. **Before completion:** tie claims to current evidence. Distinguish verified, failed, blocked, and unverified outcomes. A successful shell exit alone is not proof of task success.
5. **After completion:** reconcile actual usage and outstanding reservations, including cancelled attempts. Record unknown cost as unknown. Report the reason for any fallback or early stop.

## Current implementation boundaries

| Source at baseline | Observed behavior | Design consequence |
| --- | --- | --- |
| `source/main.tsx`, `source/config/cli-overrides.ts` | Effort has dedicated validation; config overrides use the project template. | Define mode separately and check trust boundaries before accepting project-supplied values. |
| `source/hooks/use-agent.ts:1427–1538`, `source/agent/loop.ts:500–569` | Planning can happen outside the loop; summarization calls the active provider inside it. | A loop-only budget misses planning. Instrument both paths. |
| `source/agent/conversation.ts:501–680`, `source/utils/tokens.ts` | Stale images are evicted in batches. Text trimming waits for message pressure and keeps the first 200 characters of eligible results. | Protect diagnostics, include schemas and system text in request sizing, and measure cache effects. |
| `source/agent/loop.ts:953–968,1240–1257` | An unrelated successful shell command after editing can satisfy the verification heuristic. | Track what was checked and against which revision. |
| `source/tools/subagent.ts:227–230,315–327` | Children have their own conversation but share iteration limits. | Inherit policy without copying parent history or creating fresh spending allowances. |
