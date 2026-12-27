# Mobile pairing security

Proposed decision for #1456, part of #1453. #496 determines where agents and
inference run. The phone is a remote control for an authorized host or Cloud
session. This record defines the trust boundary for #165 and future mobile
work. The protocol and service changes described here are not implemented.

## Threat model

| Threat | Mitigation and remaining risk |
| --- | --- |
| Lost or stolen phone | Store device keys in hardware-backed storage where available, require device unlock and biometric confirmation for sensitive actions, and support host/account revocation. An unlocked compromised phone remains a risk. |
| Leaked or shoulder-surfed code | Use a short-lived, single-use pairing invitation, rate-limit attempts, and require confirmation on the host after the phone proves possession. An attacker holding the invitation may attempt to pair first. |
| Malicious network or relay | Authenticate endpoints, encrypt transport, and pin the host identity during pairing. For local hosts use an authenticated end-to-end encrypted channel through any relay. A relay can still observe timing and routing or deny service. |
| Compromised Cloud account | Require recent strong authentication to enroll or revoke devices, notify existing devices, and require host confirmation for local pairing. Account access alone cannot authorize a local host. Cloud sessions remain exposed to account compromise and the Cloud service's trust boundary. |
| Replayed approvals | Bind each decision to the exact session, generation, approval ID and input hash. Use expiring challenges and atomic single-winner decisions. Reject stale or reused requests. |

## Pairing flow

1. The user selects a session in the desktop app or runs /mobile in the CLI.
   The host generates a cryptographically random, single-use invitation with
   a five-minute lifetime. Display a QR code and a rate-limited manual code.
   The invitation contains an opaque rendezvous identifier, a high-entropy
   pairing secret and the host public-key fingerprint. Never include session
   credentials in a URL or logs. Manual entry must use a reviewed
   password-authenticated key exchange to protect short codes.
2. The phone scans the invitation, creates a device key pair, and establishes
   an authenticated channel using a reviewed pairing protocol. Verify the
   host fingerprint from the QR, or compare a short authentication string on
   both screens for manual pairing. The phone sends its public key and a
   user-chosen device name. The host displays the device name and verification
   information and requires explicit approval. No access is granted before
   confirmation. Consume the invitation atomically on success, and invalidate
   it on expiry, cancellation or excessive failed attempts.
3. The host issues a device-scoped, revocable credential bound to the phone
   public key, allowed actions and host/session scope. The phone stores private
   keys and refresh credentials in iOS Keychain or Android Keystore-backed
   storage, using non-exportable keys where supported. Keep access tokens in
   memory and out of backups. The phone pins the host identity. Cloud pairing
   also requires a current authenticated account and explicit enrollment.
4. List paired devices on the host and in the account device page where
   applicable. Show the name, creation time, last seen time and scope. Names
   are user labels, not security identifiers. Offer rename and revoke actions.

## Permissions and approvals

Grant view, start, approve, deny and cancel as separate capabilities scoped to
the paired host and explicitly shared sessions. Start requires a separately
granted workspace scope. The host or Cloud enforces every action against
current policy. A phone cannot elevate the host's permission mode or grant
itself access to other repositories. Default new pairings to view only until
the user explicitly grants additional capabilities.

Require in-app biometric confirmation for sensitive approvals, including
run_command and file writes, using a key protected by device authentication.
If biometrics are unavailable, deny sensitive mobile approvals until an
approved fallback is decided. Show the exact operation and its scope before
confirmation. Do not allow lock-screen approvals or blanket "always allow"
from the phone. Deny and cancel also require an authenticated session.
The host may require local confirmation for higher-risk operations.

Bind the signed decision to the host, device, session ID, runtime generation,
approval ID, input hash and a fresh expiring challenge. Recheck authorization
and current request identity at the host or Cloud before committing the
decision. The existing source/sessions/approvals.ts broker already checks
generation and inputHash and publishes a single decision under a lock.
Extend the remote boundary with device authorization and replay protection;
use the broker's single-winner path. A changed input requires new consent.

## Transport and data boundaries

| Mode | Data and trust |
| --- | --- |
| Local direct | The phone and host exchange prompts, source excerpts and diffs over an authenticated encrypted channel. No Cloud service receives session content for this transport. |
| Local relay | The phone and host encrypt session content end to end using their authenticated channel. The relay forwards ciphertext and can see routing metadata, timing and sizes. Do not send plaintext session content to the relay. |
| Cloud session | TLS protects phone-to-Cloud traffic. Cloud processes and can read prompts, source and diffs required to run the session. Cloud is a trusted endpoint for this mode; do not describe it as end-to-end encrypted against Cloud. |

Use TLS for network connections and verify endpoint identities. The Cloud
control plane must authorize access per session. Separate relay routing
credentials from session authority. Never put source, prompts, paths or tool
arguments in pairing URLs, push payloads or telemetry. In local mode, require
explicit consent before switching to Cloud execution or uploading context.
Do not silently fall back from a failed authenticated connection.

## Revocation and expiry

The phone can unpair and erase its local keys, requesting server/host
revocation first. If offline, erase local credentials and show that remote
revocation remains pending, with instructions to revoke from the host or
account. The host can revoke any locally paired device. Account revocation
disables Cloud access and relay enrollment for that device. Local hosts must
check revocation on reconnect and maintain their own deny list. Do not claim
instant revocation on an unreachable host.

Recheck revocation before each action and terminate active subscriptions when
revocation is known. Invalidate refresh credentials and queued pushes.
Pending approvals stay pending for other authorized devices or the host.
Reject any decision from the revoked device. Use short-lived access tokens
and rotating refresh credentials; require re-pairing after the pairing
expires or credentials are revoked. Enforce idle and absolute session
expiry server-side. Expiry never counts as approval. Proposed token and
session lifetimes require review before implementation.

## Local audit

Record pairing, capability changes, revocation and each approval or denial
with timestamp, stable device ID, session ID, approval ID, tool name,
input hash and outcome. Record rejected stale or replayed decisions without
recording secrets. Keep logs local to the host with restricted permissions,
bounded retention and a user-visible history. Avoid raw prompts, source,
command arguments, tokens and pairing secrets. Cloud sessions require a
corresponding access-controlled server audit trail. Audit records do not
grant authority to execute an operation.

## Open questions

| Owner | Missing evidence | Next step |
| --- | --- | --- |
| Security maintainer | Reviewed pairing and end-to-end protocol, including short-code resistance and key recovery | Evaluate established protocols and document a security review before implementation. |
| Mobile maintainer | Biometric availability, key protection and enrollment-change behavior on supported devices | Test iOS and Android key stores and define an explicit fallback policy. |
| Cloud platform owner | Revocation propagation and account recovery guarantees | Specify token lifetimes, refresh rotation, revocation APIs and offline-host behavior. |
| Desktop/CLI maintainer | Safe direct connectivity and relay handshake integration | Prototype with #1465 and verify identity pinning, replay rejection and connection loss. |
| Security and product owners | Appropriate idle/absolute expiry, audit retention and high-risk tool policy | Agree on limits and document them before enabling remote approvals. |

## Verification plan

Test expired and reused invitations, mismatched fingerprints, relay
tampering, revoked devices, stolen-device recovery and concurrent decisions.
Verify that modifying an input invalidates consent, that disconnecting cannot
approve a request, and that Cloud cannot decrypt local relay content. Test
permission tightening and expiry while an approval is pending. Verify logs
and push payloads contain no credentials or session content.

## Related work

- [#496](https://github.com/prapaa-ai/agav/issues/496) defines the deployment boundary.
- [#165](https://github.com/prapaa-ai/agav/issues/165) covers QR handoff.
- [Approval broker](../../source/sessions/approvals.ts) provides local decision identity and single-winner publication.
