# Coding-agent mobile competitive review

Part of #1453. Reviewed 27 December 2026. Source review updated with GitHub, Claude and OpenCode documentation.

## Evidence and limitations

This is a hands-on inspection of public desktop browser documentation pages.
The public documentation pages were inspected in a desktop browser. Sources are linked below. No native mobile apps, signed-in
agent sessions, physical phones, push delivery or offline transitions were
tested. Product capabilities below are vendor-documented claims. Unknown
means unverified, not unsupported. A native-device test remains necessary
to meet the hands-on mobile acceptance criterion.

## Comparison

| Product | Execution | Sign-in / pairing | Start and watch | Approve / diff / merge | Notifications | Offline | Surface |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OpenAI Codex | Connected computer or managed remote environment | Start setup in Codex on host, scan QR in ChatGPT | Start or continue threads and steer live work | Approvals and diffs documented; merge from phone unverified | Approval workflow documented; push delivery unverified | Host must remain awake and connected; offline phone behavior untested | ChatGPT native mobile app |
| Claude Code | Local CLI/IDE/Desktop with Remote Control, or separate cloud session | Same Claude account; host enables /remote-control and shares URL or QR | Start and steer sessions on an available host | Permission prompts and git diff pane documented; merge unverified | Optional pushes for decisions and proactive events; OS permission required | Host reconnects after some interruptions; process must run. Phone offline UI untested | Claude native app and web |
| GitHub Copilot cloud | Cloud sandbox by default; choose environment before starting | GitHub account with repository access and Copilot enabled | New Session, issue assignment and session tracking documented | Review PR in GitHub Mobile; merge subject to permissions. Tool approval unverified | GitHub Mobile supports push; agent-specific delivery untested | Phone need not stay connected for cloud work; offline UI untested | GitHub Mobile and web |
| GitHub Copilot CLI Remote Control | User machine running CLI | Enable remote control; sign into GitHub. Organization policy must allow View and control | Monitor and steer CLI session from GitHub Mobile or web | Respond to prompts and permission requests; diff and merge for this mode unverified | Agent-specific push unverified | Local process and connectivity required; phone offline UI untested | GitHub Mobile and web |
| Cursor | Cloud agent VM or Remote Control on user's computer | Sign in to Cursor; enable Remote Control from Agents Window for local work. Exact pairing flow untested | Choose repo and launch cloud agent; steer local agent | Review diffs and merge PR in iOS app; tool approval unverified | Push when finished, needs input or ready for review | Cloud runs with laptop closed; local host must remain reachable. Offline phone UI untested | iOS app; Android availability unverified |

## Sources

### Codex

[OpenAI mobile announcement](https://openai.com/index/work-with-codex-from-anywhere/)
and [remote engineering guide](https://developers.openai.com/blog/mastering-codex-remote-for-engineering).
The announcement describes connected environments and approvals. Device
availability and setup may vary by host and account.

Reference: [OpenAI announcement page](https://openai.com/index/work-with-codex-from-anywhere/).

### Claude Code

[Remote Control guide](https://code.claude.com/docs/en/remote-control) and
[cloud sessions guide](https://code.claude.com/docs/en/claude-code-on-the-web).
The guide documents local execution, Anthropic-hosted transcript sync,
mobile pushes and host availability requirements. The [mobile guide](https://code.claude.com/docs/en/mobile) describes the mobile surface. Cloud sessions run separately on cloud infrastructure; Remote Control keeps execution on the host while the transcript is stored on Anthropic servers.

Reference: [Claude Remote Control documentation](https://code.claude.com/docs/en/remote-control).

### GitHub Copilot

[Copilot quickstart](https://docs.github.com/en/copilot/get-started/quickstart-for-using-github-copilot-on-github-com)
and [GitHub Mobile](https://docs.github.com/en/get-started/using-github/github-mobile).
The quickstart includes continuing work in GitHub Mobile. The [mobile cloud guide](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-on-mobile) documents New Session, environment selection, issue assignment and tracking. The environment cannot change after starting. The [remote control guide](https://docs.github.com/en/copilot/concepts/agent-capabilities/agent-powered-workflows-and-operations/about-remote-control) separately documents steering local CLI sessions and responding to permission requests. Organization policy must permit viewing and control.

Reference: [GitHub Copilot quickstart](https://docs.github.com/en/copilot/get-started/quickstart-for-using-github-copilot-on-github-com).

### Cursor

[Cursor iOS changelog](https://cursor.com/changelog/ios-mobile-app) and
[mobile documentation](https://cursor.com/docs/cloud-agent/mobile).
The changelog describes cloud and local paths, push notifications and PR merge.

Reference: [Cursor mobile announcement](https://cursor.com/changelog/ios-mobile-app).

### OpenCode — additional source check

The [enterprise guide](https://opencode.ai/docs/enterprise) and
[provider guide](https://opencode.ai/docs/providers/) describe enterprise
configuration and connecting model providers. The provider guide documents
`/connect` and `/models`. These pages do not establish a native mobile app,
phone pairing, push delivery, offline behavior or mobile merge. Exclude
OpenCode from the four-product mobile comparison until mobile-specific
evidence is available.

## Takeaways for Agav

1. Show the execution destination and its online status before starting a task.
2. Pair a local host explicitly and provide a short path back to its session.
3. Keep cloud and local sessions visibly distinct, including where data goes. GitHub documents choosing an environment before starting a session.
4. Open approval notifications into an authenticated screen showing the exact
   operation. Keep pending requests visible after missed pushes.
5. Show compact file diffs with expandable hunks and clear branch context.
6. Reconcile session state after reconnect and never silently repeat approvals.
7. Keep host offline and cloud running states separate in the UI.
8. Gate merge on repository permissions and branch protections. Start with
   review and a PR link if safe merge integration is not yet available.

## Remaining hands-on verification

A mobile reviewer should run one disposable repository task per product on
supported devices, record app/OS versions and plan, test pairing, start,
watch, approve, review and merge where permitted, and capture redacted
screenshots of each actual mobile screen. Test background push and offline
reconnect separately. Record unavailable features and account restrictions.
Do not treat documentation screenshots as native-device test evidence.
