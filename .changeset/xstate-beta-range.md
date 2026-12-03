---
"@statelyai/agent": patch
---

Accept `xstate@^6.0.0-beta.8`: XState 6.0.0-beta.8 or any later 6.x release, in place of one exact prerelease. `xstate@beta` now installs a supported version. A child that finished or failed inside a child machine just before a crash reports to its parent again on resume: XState beta.6 drops lifecycle events a host builds itself, so the runtime now has XState resend the restored child's completion with `terminateActor`.
