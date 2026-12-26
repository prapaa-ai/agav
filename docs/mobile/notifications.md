# Mobile push notifications

Proposed decision for #1459, part of #1453. Pairing authorization and transport
must follow #1456. This record specifies a design; the cloud control plane and
mobile delivery service still need implementation.

## Delivery architecture

Agav Cloud sends notifications for Cloud sessions. The control plane records
session events durably and queues eligible notifications to a push worker.
The worker holds APNs and FCM credentials in server-side secret storage and
sends to registered devices. Keep credentials out of the app and CLI.

For paired desktop or CLI sessions, use an Agav notification relay hosted by
the Cloud platform. The host connects outbound over authenticated TLS and
submits minimal event envelopes for authorized paired devices. The relay
checks the host/device pairing and sends through the same worker. It receives
opaque session and event identifiers and event categories only. It does not
receive source code, diffs, prompts, file paths or tool arguments for this
purpose. The host remains authoritative for local session state and approvals.
The phone retrieves details over the authenticated pairing transport defined
by #1456. TLS protects the relay connection, while the relay can read the
minimal envelope. Do not forward session content through the push service.

Users who never use Agav Cloud sessions can opt into the relay with a
notification-only account and host pairing. Explain the metadata sent and
obtain consent during setup. Without relay enrollment, local sessions remain
usable over the paired connection, but suspended phones receive no reliable
remote push. Show this limitation in settings. A direct local connection can
update the foreground app. Do not embed push provider credentials in the host.

## Events and preferences

Notify for approval needed, run finished, run failed and step limit reached.
Notify only on state transitions, with a stable event ID for deduplication.
Coalesce repeated events for the same pending approval. Default to enabling
all four categories after OS permission is granted. Let each device mute
individual categories or all pushes. Configure quiet hours using the device
time zone, including intervals crossing midnight. The server or relay applies
preferences before sending. During quiet hours, suppress pushes and retain
events in the in-app inbox. Do not bypass quiet hours for approvals. Sync
timezone and preferences when the app resumes or the timezone changes.

## Privacy and actions

Use generic lock-screen text such as “Approval needed” or “Run finished”.
Payloads contain only an opaque event ID, an opaque session reference,
a category and a schema version. Never include code, paths, prompts, diffs,
tool arguments, project names or error details in the payload or notification
text. Treat identifiers as sensitive metadata and avoid logging raw tokens.
On tap, authenticate the user and authorize access to the session before
fetching details from Cloud or the paired host. A push is a hint, never an
approval credential. Open the app for approval or denial. Do not allow
lock-screen approval. Apply the sensitive-action authentication and replay
protections defined by #1456.

## Delivery and recovery

APNs and FCM delivery is best effort. A delayed, duplicated or lost push must
not change session state. Persist pending approvals until explicitly resolved,
cancelled by the host or session, or expired under an explicit host policy.
Never silently time out an approval because a push was missed. Show pending
approvals and terminal run states in the app after fetching authoritative
state on launch, foreground and reconnect. Refresh the inbox and deduplicate
by event ID. If the host is unreachable, show the last known state and a
reconnect option, and disable approval until current state is verified.

Queue sends after the state is committed. Retry transient provider failures
with bounded backoff and jitter, respect provider expiry, and remove invalid
tokens. Before retrying an approval notification, check whether it is still
pending. A retry deadline ends delivery attempts only. It does not resolve the
approval. Track send failures and queue age without logging session content.

## Device registration and revocation

After OS permission and successful pairing or Cloud authentication, register
the native APNs or FCM token over an authenticated connection. Bind it to a
named device installation, account, environment and authorized host or Cloud
session scope. A provider token is a routing address and grants no access to
sessions. Store it encrypted at rest and restrict access to the push worker.
Keep registration idempotent. Update the binding on token rotation and revoke
the previous token. Re-register after reinstall or account change.

On logout, unpairing, host revocation or account revocation, deactivate the
binding and stop queued sends to it. Allow device removal from the host and
account device lists and from the phone. Enforce current authorization on
every event submission and detail fetch. Revocation also invalidates session
access and prevents pending approvals from being acted on by that device.
Other authorized devices and the host can still resolve them. Expire inactive
registrations and clean up provider-rejected tokens. If a phone is offline
when removed, server-side revocation takes effect immediately at the service.

## Cloud platform follow-up issues

File these as separate issues in the Cloud platform repository, which owns
the control plane outside this repository. Endpoint names below are proposals.

| Follow-up | Scope and acceptance |
| --- | --- |
| Device registry | Add authenticated register, rotate, list and revoke APIs, for example `/api/v1/devices`. Enforce account and pairing scope, encrypt tokens, handle invalid tokens and audit revocations. |
| Host relay enrollment | Add consent and pairing-scoped relay credentials and an authenticated event ingestion API. Validate host authorization, rate-limit and deduplicate events. Accept only the minimal envelope and reject content fields. |
| Event queue and sender | Persist Cloud transitions and enqueue authorized local events. Integrate APNs/FCM, secret rotation, retry, expiry and invalid-token cleanup. Recheck authorization and pending state before send. |
| Preferences | Add per-device category mute, quiet hours and time zone APIs. Apply them at send time and test overnight intervals and timezone changes. |
| Inbox and reconciliation | Expose authorized event IDs and current pending approvals/run states with pagination or a cursor. Preserve unresolved approvals independently of push delivery. Test missed and duplicate notifications. |
| Security and operations | Test cross-account isolation, revoked hosts/devices, replay, payload allowlists and lock-screen privacy. Add delivery metrics and redacted audit logs. Document relay-only onboarding and retention. |

Validate delivery on real iOS and Android devices with permission denied,
app terminated, token rotation, revoked pairing, quiet hours and an offline
host. Confirm an approval remains visible after a deliberately dropped push.

## Related work

- #1456 defines pairing security and permission boundaries.
- #198 covers OS-level notifications.
- #1387 covers the terminal bell for approvals.
- [Mobile technology decision](stack.md) covers the client stack.
