# `/optimize` (now `/cost-efficient`) integration review — `7abc378f`

Scope: [F01 and the F02 policy boundary](shared-foundation.md). This is a source review, not a claim that the modes are available. The [mode contract](README.md) defines the UI. Routing, evidence tracking and cost accounting are separate roadmap items.

| Existing path | Integration decision |
| --- | --- |
| `source/main.tsx`, `source/config/cli-overrides.ts` | Validate `--cost-efficient` and `-c optimizationMode=…` before network activity. Reject conflicting repeats. Keep the sources distinct so reset can resolve the invocation again. Accept the config override without exposing a project setting. |
| `source/config/config.ts` | Read the trusted global preference independently of workspace configuration. Follow `saveStatusBarLayout` for a locked, atomic, single-key update. Never serialize the merged session config. Keep the session choice if saving fails. |
| `source/commands/{registry,types,effort,mid-turn}.ts`, `source/app.tsx` | Follow the effort picker lifecycle, including focus release on cancellation. Allow direct selection, reset and status while busy; defer the bare picker. Noninteractive status must not open a picker or discover providers. |
| `source/components/status-bar.tsx`, `source/config/status-bar-layout.ts` | Display active and pending selections separately beside effort. Leave unset output unchanged. Status must distinguish baseline behavior and unavailable measurements from enabled optimizations. |
| `source/hooks/use-agent.ts`, `source/agent/loop.ts` | Capture a versioned immutable policy before optional planning, not just at loop entry. Use the same snapshot for the turn, including summaries. Never change model, effort, permissions, history or budgets on selection. |
| `source/main.tsx`, `source/sessions/runner.ts`, `source/agents/executor.ts`, `source/tools/subagent.ts` | Check every independent loop entry. Resolve fresh settings for new invocations; pass the parent snapshot to descendants, not the latest UI selection. |

## Boundary cases for validation

- Saved Lean + invocation Beast + session Lean → reset returns to Beast; restarting without flags returns to Lean. A workspace or transcript cannot opt into Beast.
- During a Lean turn, selecting Beast then resetting before the next turn must not change an existing child or leave a stale pending Beast label. Reset to unset is distinct from no pending change.
- Escape does not save, schedule a change or trigger inference. A failed save leaves the old preference intact and reports a session-only selection.
- Compare unset requests and headless stdout against baseline. Mode selection alone must not add a model call, catalog, routing change or claim of measured savings.
