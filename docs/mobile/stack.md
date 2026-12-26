# Mobile technology decision

Status: Recommended for the first mobile prototype. Part of #1453 and #1457.
Review after the measurements in #1463, #1464 and #1465. The desktop decision in
#1424 remains open.

## Decision

Use React Native with Expo and TypeScript for iOS and Android. Build a remote
control for Cloud or a paired host, with the agent executing remotely. Treat
on-device inference as a separate decision (#496). Start with a development
build, native notification and secure storage integrations, and foreground
streaming. Keep the CLI and server as separate runtimes.

The repo already uses TypeScript and React, and the desktop Electron prototype
uses React, Vite and TypeScript. This gives the team a familiar language and
some reusable logic. React Native still requires iOS and Android knowledge for
permissions, signing, notification behavior and native modules. Team capacity
for Swift, Kotlin and Dart has not been established from the repository.

## Candidate comparison

| Area | Swift + Kotlin | React Native with Expo | Flutter | Installable web app (PWA) |
| --- | --- | --- | --- | --- |
| Push and actions | APNs on iOS and FCM on Android. Native categories and actions can approve or deny. | Expo Notifications supports tokens, categories and actions. Use APNs/FCM directly or Expo Push Service. Verify action handling with the app terminated on real devices. | APNs/FCM through plugins or native bridges. Local notification plugins and platform code may be needed for actions. | Web Push on iOS requires a Home Screen web app and user permission. Do not depend on portable action buttons on iOS. Open the approval screen on notification click. Browser support varies on Android. |
| Streaming | URLSession and Android HTTP/WebSocket clients while active. OS suspension and power policies apply. | Expo fetch exposes response streams; WebSocket is available. Validate SSE parsing and lifecycle on both platforms. | Dart HTTP streams and WebSockets work while active. Native lifecycle restrictions still apply. | Browser fetch streams and WebSocket work while active. Background tabs and service workers cannot keep a reliable permanent connection. |
| Markdown and diffs | Native text and list rendering; implement both platforms or embed a renderer. | Native text/list components plus a React Native Markdown renderer and a code highlighter. Existing web DOM components cannot be reused unchanged. | Flutter widgets and Markdown/highlighting packages; build a diff view in Dart. | HTML/CSS Markdown and diff libraries work well; shared web UI is easiest here. |
| Storage and biometrics | Keychain with access controls and LocalAuthentication on iOS; Android Keystore and BiometricPrompt. | Expo SecureStore uses Keychain and Android Keystore backed encryption. Expo LocalAuthentication provides biometric prompts. Verify device passcode fallback and enrollment changes. | Use platform plugins for secure storage and biometrics, or platform channels. Check plugin maintenance and access control options. | Web storage is not a Keychain or Keystore API. WebAuthn can authenticate users but is not a general token vault. Prefer secure server sessions and HttpOnly cookies where applicable. |
| Voice | Native microphone and speech APIs or a bundled speech engine. Two platform integrations. | Use audio capture plus a native speech module or a chosen transcription service. Native modules require a development build. | Use audio and speech plugins or native bridges. | Microphone capture needs permission and a secure context. Browser speech recognition varies by browser and may use remote processing. |
| Desktop and TypeScript reuse | Share API contracts and generated schemas, not Swift/Kotlin UI or TS implementation. | Share pure TS types, event parsing, state and formatting. Share React UI only where components are designed for both targets. | Share protocol schemas and generated Dart clients. UI and application logic are generally separate from TS. | Share web React components and TS with Electron or Tauri webviews where compatible. Native APIs need separate adapters. |
| Release and skills | Xcode and Android Studio/Gradle, separate platform signing and release pipelines. Requires Swift and Kotlin expertise. | One TS app plus native builds. Expo Build/Submit or self-managed Xcode and Gradle. Native debugging remains necessary. | Dart/Flutter plus Xcode and Gradle for releases. Requires Dart and native integration skills. | Deploy web assets over HTTPS. No store submission for browser installation. Store distribution through a wrapper needs its own review and signing. |

## Lifecycle and approvals

Do not assume a persistent connection in the background. iOS normally suspends
apps and only grants limited background execution for supported purposes. Android
Doze and app standby can defer network work. A foreground service has restrictions
and policy requirements, so it is not the default solution for session streaming.
The remote agent continues running independently of the phone.

Use SSE for the existing Cloud stream, with the same event parsing logic where
it can be separated from Node dependencies. `source/cloud/client.ts` defines
event sequence numbers, stream parsing, interrupts, diffs and cancellation. The
server is outside this repo. Confirm replay and cursor semantics with its owners
before relying on them. On foreground or network change, cancel the stale stream,
refresh credentials if needed, fetch current run and pending interrupt state,
then resume from the last acknowledged sequence if supported. Otherwise reconcile
from a snapshot and start a supported subscription. Deduplicate events by stable
ID or sequence, use bounded exponential backoff with jitter, and show connection
state. Never automatically repeat a prompt, approval or cancellation after an
ambiguous network failure. Check server state first. A paired host needs its own
authenticated transport and reconnect contract from #1429 and #1456.

Send push for pending approvals and run completion from the server or an
authenticated host relay. A local connection alone cannot notify a suspended
phone. Register and rotate device tokens per account, remove them on logout, and
keep notification contents minimal. On iOS register notification categories and
on Android configure channels and action intents. Actions can be delayed or
missed. Prefer opening the app for sensitive approvals. If direct approve/deny
is enabled, require an authenticated, authorized request, bind it to the specific
pending interrupt, enforce expiry and idempotency on the server, and show the
actual operation before approval. Require device unlock where appropriate. Never
approve from a push payload alone. Fall back to the in-app approval screen.

## Reading and voice

Render Markdown as native text and list components. Use virtualized lists for
long transcripts, batch streaming updates, and avoid reparsing the full history
on every token. Sanitize links and disable raw HTML by default. Show file names,
changed lines and expandable hunks in a vertical diff view. Offer horizontal
scrolling for long lines and accessible labels for additions and deletions.
Measure memory, scroll responsiveness and large diff truncation in #1464.

The CLI `/voice` uses an embedded native helper and a locally downloaded English
Whisper model. Its desktop helper and filesystem paths do not transfer to mobile.
Start with explicit microphone permission, record only while the user requests
dictation, and let the user edit text before sending. Evaluate on-device speech
recognition or a mobile Whisper integration for privacy and offline use. If a
remote service is proposed, disclose audio transfer and retention and obtain
consent. Stop recording on interruption or backgrounding. Do not promise offline
transcription until tested.

## Sharing and repository structure

Keep mobile in its own package with independent build configuration and lockfile
integration appropriate to the existing pnpm workspace. Extract only portable
TypeScript into a shared package once consumers exist. Candidates include API
types, event schemas, reducers, approval state, diff parsing and formatting.
Separate transport, token storage and notification interfaces from platform
adapters. The CLI uses Node and terminal rendering, so its process execution,
filesystem, terminal UI and native voice helper cannot run in React Native.

If #1424 selects Electron, share React state and portable logic with its renderer.
DOM, CSS and Electron IPC components still need mobile equivalents. If it selects
Tauri, the same web renderer sharing applies while Rust commands stay in desktop
adapters. If desktop and web UI reuse becomes the main priority, reconsider a
PWA or web renderer after measuring the native experience. No percentage of UI
reuse is assumed until a component inventory exists.

## Build and release

Use Expo development builds for notification actions, Face ID and any custom
native speech module. Pin compatible Expo and React Native versions and commit
the lockfile and app configuration. Run type checks and unit tests on pull
requests, then produce preview builds for device testing. Use separate staging
and production app identifiers, push credentials and API endpoints.

For releases, use Expo Build and Submit or macOS runners with Xcode for iOS and
Android SDK/Gradle for Android. Configure Apple Developer and App Store Connect
credentials, provisioning profiles and push entitlements. Configure Play App
Signing and a restricted upload key or service account for Android App Bundles.
Store secrets in protected CI credentials, restrict release jobs, and require
review before production submission. Upload to TestFlight and Play internal
testing first. Store review and privacy disclosures remain necessary after an
upload. Declare microphone and biometric usage descriptions and review current
store policies in #1458. Expo hosted builds add service cost and credential
handling considerations. Self-hosted builds add runner maintenance.

## Trade-offs and review triggers

Expo reduces duplicated application work and aligns with the existing TS and
React prototype. Its costs include native dependency compatibility, platform
specific debugging, larger runtime footprint than a web page and possible custom
modules. Choose native Swift/Kotlin if critical notification, speech or security
requirements cannot be met reliably through modules, or if dedicated native teams
are available. Choose Flutter if the team has strong Dart skills and measured
rendering performance or consistency materially improves. Choose a PWA if store
distribution and native notification actions are unnecessary and browser access
is the primary requirement.

Record actual results from #1463 for stream interruption and approval, #1464 for
large transcripts and diffs, and #1465 for pairing and local connectivity.
Test on physical iOS and Android devices across foreground, background, process
termination, denied permissions and Wi-Fi/cellular transitions. Record build
time, binary size and any native code needed. These are proposed measurements,
not completed benchmarks. Revisit the recommendation if a gating requirement
fails or the desktop decision changes the reuse economics.


## References

- [Agav Cloud client](../../source/cloud/client.ts), [voice documentation](../docs/features/voice-input.md), [desktop decision record](../deploy/desktop-framework.md)
- [Expo streaming fetch](https://docs.expo.dev/versions/latest/sdk/expo/), [React Native networking](https://reactnative.dev/docs/network), [AppState](https://reactnative.dev/docs/appstate)
- [Expo Notifications](https://docs.expo.dev/versions/latest/sdk/notifications/), [Apple actionable notifications](https://developer.apple.com/documentation/usernotifications/declaring-your-actionable-notification-types), [Android notifications](https://developer.android.com/develop/ui/views/notifications/build-notification)
- [WebKit Web Push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), [Apple background strategies](https://developer.apple.com/documentation/backgroundtasks/choosing-background-strategies-for-your-app), [Android Doze](https://developer.android.com/training/monitoring-device-state/doze-standby)
- [Expo SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/), [LocalAuthentication](https://docs.expo.dev/versions/latest/sdk/local-authentication/), [Expo Audio](https://docs.expo.dev/versions/latest/sdk/audio/)
- [Flutter platform channels](https://docs.flutter.dev/platform-integration/platform-channels), [Flutter iOS release](https://docs.flutter.dev/deployment/ios), [Flutter Android release](https://docs.flutter.dev/deployment/android)
- [Expo Build](https://docs.expo.dev/build/introduction/), [Expo Submit](https://docs.expo.dev/submit/introduction/), [Apple review guidelines](https://developer.apple.com/app-store/review/guidelines/), [Google Play foreground services](https://support.google.com/googleplay/android-developer/answer/13392821)
