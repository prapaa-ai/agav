---
title: Features
description: Explore Agav tools, skills, MCP integrations, plugins, and subagents
order: 1
---

# Features

Agav combines a core toolset with extension points that add reusable knowledge and external capabilities.

- [Built-in tools](/features/built-in-tools) cover files, search, shell, testing, language servers, notebooks, GitHub, web access, plans, and memory.
- [Voice input](/features/voice-input) provides editable live English dictation with local recognition and an embedded native helper.
- [Skills](/features/skills) package reusable instructions and tool policies, with a built-in marketplace, validation, and automatic improvement.
- [Detached sessions](/features/detached-sessions) keep an interactive task running locally after you close its UI, with resumable progress and approvals.
- [Cloud sessions](/features/cloud-sessions) hand off tasks to a hosted or self-hosted Agav Cloud server with workspace sync, live SSE streaming, inline tool approvals, and local `git apply`.
- [Background jobs](/features/background-jobs) run long-lived commands and cron schedules that outlive a single turn. They are opt-in and unsandboxed.
- [MCP](/features/mcp) connects stdio subprocess servers and remote HTTP/SSE endpoints that expose tools, resources, and prompts.
- [Plugins and subagents](/features/plugins-and-subagents) add JavaScript tools and parallel task execution.
- [Agents](/features/agents) are specialized sub-agents with scoped tools, credentials, and system prompts.
- [Agent Marketplace](/features/agent-marketplace) provides community-built agents for cloud platforms, developer workflows, and automation.

Tools are chosen by the model based on the task. Read-only operations can run directly; sensitive operations follow the active permission mode and may require confirmation.
