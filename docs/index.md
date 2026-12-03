# Stately Agent

Stately Agent is XState plus typed model requests, decisions, and host executors. The state machine remains the single portable agent-logic artifact.

## Mental model

- XState owns states, events, actors, snapshots, persistence semantics, inspection, timers, parallelism, and durable execution.
- Stately Agent owns model request logic, decision constraints, executor binding, interactions, streaming, eval helpers, and Agent-specific lint.
- The host framework owns storage, queues, interruption recovery, and provider SDK behavior.
- Retries have one owner per failure kind: the executor or provider for transport failures, the decision for invalid model output, and the machine's `onError` for the rest. See [Retries and executor budgets](usage-and-budgets.md#retries-and-executor-budgets).

## Start here

- Greenfield, a new agent: [Quickstart](quickstart.md), then [Thinking in state machines](thinking-in-state-machines.md) or a copied [agent pattern](patterns.md).
- Brownfield, an existing agent loop: [Verify in place](verify-in-place.md) to check it against a model without changing it, or [Migrating from a loop](from-a-loop.md), or the [`loop-to-machine`](https://github.com/statelyai/skills/blob/main/plugins/stately-agent/skills/loop-to-machine/SKILL.md) skill from [statelyai/skills](https://github.com/statelyai/skills).
- Brownfield, an existing async workflow: [Strangler-fig retrofit](strangler-fig.md). Wrap it unchanged with `wrapWorkflow`, then move one phase at a time into states, checked with `checkParity`.
- [Choosing a run mode](choosing-a-run-mode.md)
- [Advanced: bare XState actors and hand-written executors](advanced.md)

## Core APIs

| API                                         | Purpose                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------- |
| `runAgent`                                  | Run a machine to done or idle; the default entry point                                |
| `setupAgent`                                | Schema-first XState setup with Agent request actors                                   |
| `createAgentRuntime`                        | Advanced, own the loop: bind executors, expose one durable transition loop            |
| `agent.act`                                 | Send any number of the state's events from one tool loop ([Acting on events](act.md)) |
| `getInteraction` / `eventFromInteraction`   | Render and validate human interactions                                                |
| `wrapWorkflow`                              | Wrap an existing async workflow, unchanged, as a machine                              |
| `isAgentIdle`                               | Distinguish a human wait from a stuck settled machine                                 |
| `ContextOf` / `EventOf` / other `*Of` types | Extract setup and machine types                                                       |

## Entry points

| Entry                          | Purpose                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `@statelyai/agent`             | Authoring, running, human interaction, and the executor contract                                                   |
| `@statelyai/agent/evals`       | Trace analytics: `foldTraces`, `traceCoverage`, `repeatRuns`, `judgeAgreement`                                     |
| `@statelyai/agent/testing`     | `checkParity`, `compareRuns`, `canReach`, `lintAgentMachine`, `checkConformance`; lower level: trajectories, seams |
| `@statelyai/agent/log`         | The event log: `replay`, `forkEventLog`, `getDecisionAttempts`, hand-built entries, stores                         |
| `@statelyai/agent/describe`    | `describeMachine`: a machine as plain text for a model, or as a Mermaid diagram                                    |
| `@statelyai/agent/ai-sdk`      | `createAiSdkExecutors`: the Vercel AI SDK adapter, for language and decision models                                |
| `@statelyai/agent/openai`      | Executors over the raw `openai` package                                                                            |
| `@statelyai/agent/tanstack-ai` | `createTanStackAiExecutors`, the TanStack AI adapter                                                               |
| `@statelyai/agent/otel`        | OpenTelemetry trace handler                                                                                        |
| `@statelyai/agent/validate`    | JSON workflow config validation and `verifyAgentConfig` pre-run gates                                              |

Core has no runtime dependency on the AI SDK.
