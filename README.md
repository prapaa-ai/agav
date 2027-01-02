<div align="center">

# Agav

**SOTA coding agent. Zero vendor lock-in. Half the token bill.**

An open-source, single-binary terminal coding agent that runs across Anthropic, OpenAI, Gemini, Vertex AI, Amazon Bedrock, OpenRouter, NVIDIA NIM, and local models—built to stop wasting tokens without sacrificing frontier performance.

[![Version](https://img.shields.io/github/package-json/v/prapaa-ai/agav?label=version&color=blueviolet)](https://github.com/prapaa-ai/agav/releases/latest)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Terminal-Bench 2.1](https://img.shields.io/badge/Terminal--Bench%202.1-84.7%25-brightgreen)](https://github.com/harbor-framework/terminal-bench-2-1/pull/225)
[![SWE-bench-Live Lite](https://img.shields.io/badge/SWE--bench--Live%20Lite-62.0%25-brightgreen)](https://swe-bench-live.github.io/#leaderboard-lite)

[60-Second Start](#your-first-60-seconds) · [Why Not Vendor CLIs](#why-agav-vs-claude-code--codex) · [Cost & Observability](#cut-your-token-bill-without-downgrading) · [Benchmarks](#benchmarks) · [Docs](https://docs.agav.dev)

</div>

![Agav switching models mid-session, editing code, and running tests in the terminal](https://www.agav.dev/preview.gif)

---

## Why Agav (vs. Claude Code & Codex)

**Claude Code** and **Codex CLI** are built by model labs to sell *their* tokens. Their business model gives them zero incentive to let you mix providers, route routine work to free local models, or cut your cross-model API spend.

Agav separates **your coding harness** from **your model vendor**—so you keep one workflow, one permission model, and one set of reusable skills as models leapfrog each other every month.

| Capability | Agav | Claude Code | Codex CLI |
| :--- | :--- | :--- | :--- |
| **Providers** | Anthropic, OpenAI, Gemini, Vertex AI, Amazon Bedrock, OpenRouter, NVIDIA NIM, Ollama, `llama.cpp` | Anthropic only | OpenAI-first |
| **Mid-session model switching** | `/model`, `/fast`, `/deep` in the same session | Locked to Claude family | Locked to OpenAI family |
| **Local / air-gapped models** | Native Ollama + OpenAI-compatible (`llama.cpp`, LM Studio, MLX) | No | Limited / BYO proxy |
| **Unified cost & spend control** | Single harness across cheap, local & frontier models | Single-vendor billing | Single-vendor billing |
| **Per-tool OS sandboxing** | macOS Seatbelt, Linux Bubblewrap, Windows Restricted Token | OS-dependent | Seatbelt / Landlock |
| **Runtime** | Self-contained binary (no Node.js) | Node.js / native | Native / Node.js |
| **License** | Apache 2.0 (fully open source) | Closed source | Apache 2.0 |

---

## Your First 60 Seconds

### 1. Install (no Node.js required)

**macOS / Linux:**
```bash
curl -fsSL https://agav.dev/install.sh | bash
```

**Windows (PowerShell):**
```powershell
irm https://www.agav.dev/install.ps1 | iex
```

<details>
<summary>Windows CMD & prebuilt binaries</summary>

```bat
curl -fsSL https://agav.dev/install.cmd -o install.cmd && install.cmd && del install.cmd
```
Or download binaries directly from [GitHub Releases](https://github.com/prapaa-ai/agav/releases).

</details>

### 2. Run read-only in any repo (free to try)

No paid plan required—start with free daily API credits from [OpenRouter](https://openrouter.ai/keys) or [NVIDIA NIM](https://build.nvidia.com/), or point straight at Ollama:

```bash
cd your-repo
agav --deny-writes
```

Try this first prompt:
> `Trace one command from its entry point to the handler, list the files involved, and show the test that covers it.`

### 3. Switch to edits when you trust the plan

Run `/permission` to switch from read-only to **ask** mode, then:
> `Find an edge case that test misses. Add a regression test, run it, and explain the diff.`

---

## Cut Your Token Bill Without Downgrading

Paying frontier-model prices to grep files, read stack traces, and retry failing builds burns money fast. Agav cuts spend at two layers—while giving you **single-harness observability** across every provider you use:

1. **Right-size the model mid-session:** Configure `/fast` (`fastModel`) and `/deep` (`deepModel`) per provider—e.g. local Ollama, Flash, or budget API models for exploration and frontier Claude, GPT, or Gemini models for hard architectural diffs—**without losing session context, plans, or tool history**.
2. **Harness-level token discipline (`/cost-efficient`):**
   * **Cost-efficient (Lean) mode:** Toggle `/cost-efficient on` (or `agav --cost-efficient`) for cache-aware read previews, bounded searches, and cheaper read-only subagent routing.
   * **97% prompt cache reuse** (measured in our Terminal-Bench 2.1 study) to avoid paying fresh-input rates on repeated repo context.
   * **Isolated subagents** so noisy file exploration doesn't bloat your primary context window.
   * **Repair-loop interruption & retry caps** to stop agents from burning $5 repeating the same broken fix.
   * **Plan-preserving `/compact`** to reclaim context on long debugging sessions without forgetting where you are.
3. **One harness, clear observability:** Instead of splitting sessions and token spend across three vendor CLIs and disconnected billing dashboards, every tool call, permission decision, session export, and model switch lives in one inspectable workflow.

---

## Benchmarks

### 1. Frontier-Grade Accuracy (Public Submissions)

Agav matches top coding harnesses when configured for maximum capability:

* **Terminal-Bench 2.1:** **84.7%** (377/445 trials, ±0.84%) · [Submission PR](https://github.com/harbor-framework/terminal-bench-2-1/pull/225) · [Reproduce](benchmarks/README.md)
* **SWE-bench-Live Lite:** **62.0%** (186/300) · [Leaderboard](https://swe-bench-live.github.io/#leaderboard-lite) · [Submission](https://github.com/SWE-bench-Live/submission/blob/main/submissions/lite/agav/gpt-5.5)

### 2. Controlled Cost-Efficiency Study (Same Model, Same Rates)

How much does the **harness alone** affect your bill? In our [Terminal-Bench 2.1 cost study](https://agav.dev/research/cost-efficiency), we held the model (`GPT-5.6 Luna`, max reasoning) and token pricing constant across 89 tasks × 5 trials (445 runs):

| Harness | Total Est. Spend (445 trials) | Median Cost / Trial | Trials Passed |
| :--- | ---: | ---: | ---: |
| **Agav** (cost-controlled run) | **$122.86 (-49.1%)** | **15.2¢** | 269/445 (60.4%) |
| Codex 0.144.1 | $241.45 | — | 341/445 (76.6%) |

> **Full transparency:** We publish raw task-level telemetry, cache-hit rates (97.0% cached input share), and limitations in [the study](https://agav.dev/research/cost-efficiency). The cost-controlled run above traded pass rate for strict spend/retry caps—distinct from our 84.7% accuracy submission above. Totals include failed trials.

---

## Built for Real Engineering Workflows

* **OS-level per-tool sandboxing:** Commands run inside macOS Seatbelt, Linux Bubblewrap, or Windows Restricted Token with granular approval (`ask`, `auto-accept`, `deny-writes`)—not an all-or-nothing shell toggle.
* **Scriptable CI, SDK & IDE integration:** Run headless with per-tool permissions, optional JSON Schema output, streaming NDJSON I/O (`--output-format json|stream-json`, `--input-format stream-json`), or a long-lived JSON-RPC 2.0 server (`agav app-server --stdio`):
  ```bash
  agav run "Explain how this project is built. Do not modify any files."
  cat error.log | agav -P --output-format stream-json "Explain this error and suggest a fix."
  ```
* **Sessions that survive:** Resume, branch, search, export, `/undo`, and persist cross-session project memory.
* **Reusable skills:** Turn team debugging routines and repo rules into portable skills shared across teammates and CI—regardless of which model wins next quarter.

---

## Local Models

Run completely offline with Ollama:

```bash
agav --provider ollama --model llama3.2
```

<details>
<summary>Connect to llama.cpp, LM Studio, or MLX (OpenAI-compatible local servers)</summary>

Serve any tool-calling GGUF model with [llama.cpp](https://github.com/ggml-org/llama.cpp):

```bash
llama-server -m /path/to/model.gguf --alias local-model --port 8080
```

Point Agav at your local server (`openai` selects the wire protocol; inference stays 100% local):

```bash
OPENAI_BASE_URL=http://127.0.0.1:8080/v1 OPENAI_API_KEY=local \
  agav --provider openai --openai-api chat --model local-model
```

See the [Local Models Guide](docs/docs/getting-started/local-models.md) for LM Studio and Apple Silicon MLX setup.

</details>

---

## Documentation & Community

* **Docs:** [Quick Start](https://docs.agav.dev/getting-started/quick-start) · [CLI Reference](https://docs.agav.dev/reference/cli) · [Tools, Skills & Agents](https://docs.agav.dev/features) · [CI & Automation](https://docs.agav.dev/workflows) · [Security](https://docs.agav.dev/reference/security) · [Contributing](CONTRIBUTING.md)
* **Community:** [![Discord](https://img.shields.io/badge/Discord-Join%20Us-5865F2?logo=discord&logoColor=white)](https://discord.com/invite/bqDaTQ9ZNS) [![X](https://img.shields.io/badge/X-@agav__dev-black?logo=x&logoColor=white)](https://x.com/agav_dev) [![YouTube](https://img.shields.io/badge/YouTube-@agav--dev-red?logo=youtube&logoColor=white)](https://www.youtube.com/@agav-dev) [![Reddit](https://img.shields.io/badge/Reddit-r/agav-ff4500?logo=reddit&logoColor=white)](https://www.reddit.com/r/agav/)

Licensed under [Apache 2.0](LICENSE) · Partnerships & inquiries: contact@agav.dev

[![SPONSORED BY E2B FOR STARTUPS](https://img.shields.io/badge/SPONSORED%20BY-E2B%20FOR%20STARTUPS-ff3001?style=for-the-badge&labelColor=black)](https://e2b.dev/startups)
