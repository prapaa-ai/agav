---
title: Connect a Provider
description: Connect Agav to OpenAI, OpenRouter, NVIDIA NIM, Anthropic, Gemini, Vertex AI, Amazon Bedrock, or Ollama
order: 3
---

# Connect a Provider

Agav needs one model provider. The easiest path is:

1. choose one provider
2. set its credential in the same terminal where you will start Agav
3. launch Agav with that provider and model
4. ask one read-only question to confirm it works

The default provider is **Anthropic** — if you run `agav` with no flags and no config file, it will try to use Anthropic. If you are not sure which provider to pick, use OpenAI, Anthropic, or Gemini if you already have an API key. Use OpenRouter if you want access to multiple providers behind a single key. Use NVIDIA NIM for NVIDIA-hosted models. Use DeepSeek for DeepSeek's own models. Use Ollama if you already have it installed, or [run a local model through an OpenAI-compatible server](/getting-started/local-models) with llama.cpp or LM Studio. Use Vertex AI if you already run on Google Cloud and want Gemini or Claude billed through that project.

## Fastest path

If you already have an OpenAI key, this is the quickest first run:

```bash
export OPENAI_API_KEY="your-key"
agav --provider openai --model gpt-5.4-mini --deny-writes
```

> **Windows:** Use `set OPENAI_API_KEY=your-key` in Command Prompt or `$env:OPENAI_API_KEY="your-key"` in PowerShell. All `export` commands on this page follow the same pattern.

Then ask:

```text
What files are in this repository? Do not change anything.
```

## OpenAI

```bash
export OPENAI_API_KEY="your-key"
agav --provider openai --model gpt-5.4-mini
```

By default Agav uses the OpenAI Responses API. If you need the Chat Completions API instead (for example behind a proxy that only supports it), pass `--openai-api chat`:

```bash
agav --provider openai --model gpt-5.4-mini --openai-api chat
```

### Custom base URL (OpenAI-compatible endpoints)

Many services speak the OpenAI API without being OpenAI — private gateways, self-hosted deployments, LiteLLM/vLLM servers, or vendors that expose an OpenAI-compatible endpoint. Point the `openai` provider at one with `OPENAI_BASE_URL` instead of adding a dedicated provider:

```bash
export OPENAI_API_KEY="your-key"
export OPENAI_BASE_URL="https://my-gateway.example.com/v1"
agav --provider openai --model your-model
```

Or set it in `~/.agav/config.json`:

```json
{
  "provider": "openai",
  "model": "your-model",
  "openaiBaseURL": "https://my-gateway.example.com/v1"
}
```

The base URL applies only to the `openai` provider. When unset, Agav uses OpenAI's default endpoint. Most OpenAI-compatible endpoints implement Chat Completions rather than the Responses API, so pair a custom base URL with `--openai-api chat` if requests fail.

For Chat Completions on a custom base URL, Agav sends `max_tokens` by default, except on recognized Azure OpenAI endpoints where it starts with `max_completion_tokens`. If the gateway explicitly rejects the selected field, Agav tries the other field once and remembers the working field for that model for the life of the provider. To select a field without retrying, set `"openaiChatOutputLimitField": "max_tokens"` or `"openaiChatOutputLimitField": "max_completion_tokens"` in Agav's config. This does not change the public OpenAI endpoint or the Responses API.

For step-by-step examples with GGUF models in llama.cpp and GGUF or MLX models in LM Studio, see [Run Local Models](/getting-started/local-models).

If your gateway needs extra HTTP headers — a custom auth header, a tenant selector, or routing metadata — set `openaiHeaders` in `~/.agav/config.json`. They are sent with every OpenAI-provider request:

```json
{
  "provider": "openai",
  "model": "your-model",
  "openaiBaseURL": "https://my-gateway.example.com/v1",
  "openaiHeaders": {
    "x-api-key": "gateway-token",
    "x-tenant": "team-a"
  }
}
```

## OpenRouter

[OpenRouter](https://openrouter.ai) aggregates multiple model providers behind a single API key. Set the key as an environment variable:

```bash
export OPENROUTER_API_KEY="sk-or-v1-..."
```

Start Agav with OpenRouter:

```bash
agav --provider openrouter
agav --provider openrouter --model openrouter/auto
```

The default model is `openrouter/auto`, which lets OpenRouter choose the best model for each request. You can also specify any model available on OpenRouter:

```bash
agav --provider openrouter --model anthropic/claude-sonnet-5.5
agav --provider openrouter --model openai/gpt-5.4-mini
```

Or set it in `~/.agav/config.json`:

```json
{
  "provider": "openrouter",
  "model": "openrouter/auto"
}
```

`/fast` and `/deep` switch models — see the table below for every provider's mapping.

## NVIDIA NIM

[NVIDIA NIM](https://build.nvidia.com) provides access to NVIDIA-hosted models through an OpenAI-compatible API. Set the API key:

```bash
export NVIDIA_API_KEY="nvapi-..."
```

Start Agav with NVIDIA NIM:

```bash
agav --provider nvidia
agav --provider nvidia --model nvidia/nemotron-3.5-lightning-30b-a3b
```

The default model is `nvidia/nemotron-3.5-lightning-30b-a3b`. All models use the `nvidia/` prefix:

```bash
agav --provider nvidia --model nvidia/llama-3.3-nemotron-super-49b-v1
```

Or set it in `~/.agav/config.json`:

```json
{
  "provider": "nvidia",
  "model": "nvidia/nemotron-3.5-lightning-30b-a3b"
}
```

Context window sizes are detected automatically from the NVIDIA API. The API base URL is `https://integrate.api.nvidia.com/v1`.

## DeepSeek

[DeepSeek](https://api-docs.deepseek.com) provides access to DeepSeek's own models through an OpenAI-compatible API. Set the API key:

```bash
export DEEPSEEK_API_KEY="sk-..."
```

Start Agav with DeepSeek:

```bash
agav --provider deepseek
agav --provider deepseek --model deepseek-v4-pro
```

The default model is `deepseek-v4-pro`. DeepSeek also offers `deepseek-v4-flash` for faster, lighter responses:

```bash
agav --provider deepseek --model deepseek-v4-flash
```

Or set it in `~/.agav/config.json`:

```json
{
  "provider": "deepseek",
  "model": "deepseek-v4-pro"
}
```

Context window sizes are detected automatically from the DeepSeek API. The API base URL is `https://api.deepseek.com`.

## Anthropic

```bash
export ANTHROPIC_API_KEY="your-key"
agav --provider anthropic --model claude-sonnet-5-5
```

## Google Gemini

```bash
export GEMINI_API_KEY="your-key"
agav --provider gemini --model gemini-3.5-flash-lite
```

## Vertex AI

Vertex AI authenticates with a Google Cloud service-account JSON file rather than an API key. Point Agav at the file, then select the provider:

```bash
export VERTEX_AI_CREDENTIALS_PATH=/path/to/service-account.json
agav --provider vertex-ai --model vertex/gemini-3.5-flash
```

Setting the credentials path is what enables the provider; there is no separate on/off flag to keep in sync with it. Agav uses the multi-region `global` endpoint by default — set `VERTEX_AI_LOCATION` (for example `us-east5`) to pin a region instead, which some Claude partner models require.

Claude partner models are supported by the same provider and credentials, addressed with the same `vertex/` prefix. Use the model ID that Vertex AI exposes, including an `@YYYYMMDD` suffix when required by that model:

```bash
agav --provider vertex-ai --model vertex/claude-sonnet-4-5@20250929
```

Vertex AI `/deep` selects `vertex/claude-opus-5-5`, which requires `vertexAILocation` (or `VERTEX_AI_LOCATION`) to be `global`, `us`, or `eu`. With a regional location such as `us-east5`, `/deep` rejects the switch without changing your model or location. Configure a supported location explicitly, or use `/model` to choose a regional model.

The service account's `project_id`, `client_email`, `private_key`, and optional `token_uri` are read from the JSON file. Agav exchanges the signed credentials for a short-lived OAuth token and refreshes it automatically. Vertex AI's implicit Gemini caching and Claude's ephemeral prompt caching are used automatically when supported.

**Protect the key file.** The service-account JSON holds an unencrypted private key that can act as that service account against your entire Google Cloud project. Unlike the API keys Agav encrypts into `config.json`, this file is yours to secure: keep it outside the repository, `chmod 600` it (on Windows, use file properties to restrict access to your user account), and grant the service account only the `roles/aiplatform.user` role it actually needs.

## Amazon Bedrock

Use `--provider bedrock` to stream agent turns with the AWS SDK and IAM. Set
the source region in the terminal that starts Agav. The following example
uses a named IAM Identity Center profile. Replace `work` with your profile.

```bash
aws sso login --profile work
export AWS_REGION=us-east-1
agav --provider bedrock -c bedrockProfile=work --model us.anthropic.claude-sonnet-4-6 --deny-writes -P "Reply only PONG"
```

The final command sends a billable request. Your principal needs
`bedrock:InvokeModelWithResponseStream` for the selected model and its
profile destinations. Sign in again outside Agav when an SSO session expires.

Agav uses `-c bedrockProfile=...`, then `bedrockProfile` in your user config,
then `AWS_PROFILE`. A named profile must work on its own. Without one, the
SDK uses the normal AWS credential chain, including environment credentials,
the default profile and container or instance roles. For temporary keys
in the environment, set `AWS_SESSION_TOKEN` alongside the access key and
secret. Agav checks for a missing token before listing or calling models.
Keep keys out of Agav config. AWS variables alone do not enable Bedrock.
Existing OpenAI-compatible endpoints still use the OpenAI provider.

In `us-east-1`, `us-east-2` and `us-west-2`, the default is the US
cross-region profile `us.anthropic.claude-sonnet-4-6`. Elsewhere, pass
`--model` explicitly. Choose a profile whose destination regions meet your
data requirements. Agav sends the ID or ARN exactly as entered.

Agav saves the source region and profile name with a Bedrock conversation.
It reloads credentials from your current AWS settings. If the route changed
or an older session has no route, restore the original settings or confirm
the current route with `agav --resume <id> --provider bedrock`. Repeat
`-c bedrockProfile=work` if you used a session-only profile. Add `--model`
when the new region has no default. Plain startup only reuses a recent
Bedrock model when the region and profile match.

Selecting Bedrock or setting `bedrockProfile` keeps it available in
`/model` after you switch providers. The picker lists regional Claude 4.6,
Haiku 4.5 and Nova Lite candidates. Listing requires
`bedrock:ListFoundationModels` and `bedrock:ListInferenceProfiles`, and
does not guarantee invoke access. With invoke-only permissions, use
`--provider bedrock --model <id>`. Other IDs require ConverseStream and
tool support. Image inputs depend on the model. After renewing SSO, retry
the model selection or subagent request to refresh an incomplete listing.

Agav checks the whole streamed tool request before running any tool.
MCP tools can declare JSON Schema Draft-07, 2019-09 or 2020-12.
Calls keep their original order even when their arguments arrive
interleaved. If a tool produces no output, Agav sends `(empty result)`
with the original call ID so the model can continue.

Sonnet and Opus 4.6 use adaptive thinking with native effort. `minimal`
maps to `low`. Other models use Agav's prompt guidance and reject `max`.
The Nova Lite output limit is 10,000 tokens. For Claude system inference
profile IDs and ARNs, `/fast` and `/deep` keep the active geographic or
global scope.
For custom IDs, set `fastModel.bedrock` and `deepModel.bedrock` explicitly.

## Ollama

Start Ollama and make sure at least one model is installed:

```bash
ollama list
agav --provider ollama
```

Agav lists the models available at the default `http://localhost:11434` endpoint. You can also select one directly:

```bash
agav --provider ollama --model llama3.2
```

For a remote Ollama server, set `OLLAMA_ENDPOINT` and, when required, `OLLAMA_API_KEY`. If you prefer host and port separately, Agav also supports `OLLAMA_HOST` and `OLLAMA_PORT`.

Agav sizes the context window per model. Set `AGAV_OLLAMA_NUM_CTX` to override that cap when you know your hardware can take more.

## `/fast` and `/deep` models

Every provider has a preset for `/fast` (lightweight, quick answers) and `/deep` (most capable, complex reasoning):

| Provider | `/fast` | `/deep` |
| --- | --- | --- |
| Anthropic | `claude-haiku-5-5` | `claude-opus-5-5` |
| OpenAI | `gpt-6-luna` | `gpt-6.1-sol` |
| OpenRouter | `nvidia/nemotron-3.5-lightning:free` | `anthropic/claude-fable-5.1` |
| NVIDIA NIM | `nvidia/nemotron-3.5-bolt-e4b` | `nvidia/nemotron-3-ultra-550b-a55b` |
| DeepSeek | `deepseek-flash` | `deepseek-v4-pro` |
| Gemini | `gemini-3.8-flash` | `gemini-3.1-pro-preview` |
| Vertex AI | `vertex/gemini-3.8-flash` | `vertex/claude-opus-5-5` |
| Amazon Bedrock (US Claude profile) | `us.anthropic.claude-haiku-4-5-20251001-v1:0` | `us.anthropic.claude-opus-4-6-v1` |
| Ollama | `gemma4:e4b` | `qwen3.8:27b` |

To use other models, set `fastModel` and `deepModel` in your config file. Each takes a map from provider to model ID, and a provider without an entry keeps its preset:

```json
{
  "fastModel": { "ollama": "llama3.2:3b", "openai": "gpt-5.4-mini" },
  "deepModel": { "ollama": "llama3.3:70b" }
}
```

A single model ID, such as `"fastModel": "llama3.2:3b"`, is used with every provider. For one session, use `-c fastModel=llama3.2:3b` or `-c fastModel.ollama=llama3.2:3b`.

## Make it stick

If you do not want to pass `--provider` and `--model` every time, save defaults in your user config file:

- macOS or Linux: `~/.agav/config.json`
- Windows: `%USERPROFILE%\\.agav\\config.json`

Example:

```json
{
  "provider": "openai",
  "model": "gpt-5.4-mini"
}
```

Agav can also store provider API keys directly in `config.json` — they are **encrypted at rest** with AES-256-GCM, so the file never contains plaintext secrets. Even so, environment variables are the safer choice on shared machines and less likely to end up in version control.

Two rules apply to keys stored in `config.json`:

- **Global only.** Keys must live in `~/.agav/config.json`, not a project's `./.agav/config.json`. Agav strips API keys (and endpoint overrides) from project config before using it, so a key placed in a repository is silently ignored. This protects you from a cloned repo redirecting your credentials.
- **Environment variables win.** If both the environment variable (e.g. `OPENAI_API_KEY`) and the `config.json` field are set, the environment variable is used. So `export OPENAI_API_KEY=...` in your shell always overrides whatever is saved in the file.

See [Provider credentials](/reference/configuration) in the configuration reference for the full field-to-variable mapping.

## Verify the connection

Start a read-only session in any repository:

```bash
agav --provider openai --model gpt-5.4-mini --deny-writes
```

Replace the provider and model with your choice. Then ask:

```text
What files are in this repository? Do not change anything.
```

If Agav reports a missing key, confirm that the matching environment variable is set in the same terminal where you launched Agav. An explicitly selected provider will not silently use a different provider.

If the key is set but Agav still cannot connect:

- open a fresh terminal and set the variable again
- confirm the variable name matches the provider exactly
- for OpenRouter, confirm `OPENROUTER_API_KEY` is set and starts with `sk-or-v1-`
- for NVIDIA NIM, confirm `NVIDIA_API_KEY` is set and starts with `nvapi-`
- for Ollama, confirm the server is running and reachable
- for remote Ollama, confirm `OLLAMA_ENDPOINT`, or `OLLAMA_HOST` plus `OLLAMA_PORT`
- for Vertex AI, confirm `VERTEX_AI_CREDENTIALS_PATH` points at a readable service-account JSON file, and check `VERTEX_AI_LOCATION` if a Claude model requires a specific region

You can switch providers or models later with `/model`. To save defaults, see [configuration](/reference/configuration). Keep cloud API keys out of project configuration and version control.

Next: [complete your first repository task](/getting-started/quick-start).
