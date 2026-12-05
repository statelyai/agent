---
"@statelyai/agent": patch
---

**Breaking: `describeMachine` moves to `@statelyai/agent/describe`.** `describeMachine` and `DescribeMachineOptions` are no longer exported from `@statelyai/agent`. Import them from `@statelyai/agent/describe`; the function is unchanged. The `acorn` parser it uses to read transition functions no longer ships in the main entry, so apps that never describe a machine do not bundle it.
