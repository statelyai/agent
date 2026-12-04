---
"@statelyai/agent": patch
---

Fixes found by trying custom setups against the library:

- **Valibot and ArkType JSON Schema.** The library now calls `~standard.jsonSchema.input({ target })` as the Standard JSON Schema spec requires: draft 2020-12, then draft-07 when a converter does not support it. Before, it passed no argument, so Valibot's `toStandardJsonSchema` and ArkType threw, which broke structured output, payload exploration in `canReach`, and the adapters.
- **ArkType schemas.** `setupAgent` accepts callable Standard Schemas such as ArkType types; it rejected them as "not a Standard Schema".
- **Edge runtimes.** A run that settles idle no longer reads `process.env` unguarded, which threw in a runtime with no `process` global.
- **AI SDK forced `toolChoice`.** A request's `toolChoice: "required"` or named tool applies to the first step only, as in the OpenAI and TanStack AI adapters. With `maxSteps` above 1, the AI SDK threw `AI_ToolChoiceViolationError` on the step after the tool ran. A host `prepareStep` that returns a `toolChoice` still wins.
- **Event schemas across package copies.** The schema and actor registry is shared across copies of the package (its CommonJS and ESM builds, or two bundles). A machine built with one copy and run or parsed with the other no longer skips event payload validation.
- **Machines built with XState's `setup`.** With no `setupAgent` registration, `parseAgentEvent`, decisions, and exploration validate against the machine's own `setup({ schemas: { events } })`.
- **Output schemas with no JSON Schema.** When such a request runs as plain text and the schema rejects the model's text, the error says the schema exposes no JSON Schema and how to get structured output.
- **Raw JSON Schema tool inputs.** A tool `inputSchema` that is a plain JSON Schema object, as MCP servers list, is sent as the tool's parameters. The AI SDK adapter threw `schema is not a function`, and the OpenAI and TanStack AI adapters sent empty parameters.
- **`exactOptionalPropertyTypes`.** The optional fields of `runAgent`, `createAgentRuntime`, and the adapter options accept `undefined`.
- **OpenAI Responses parameters.** `previous_response_id`, `include`, `truncation`, `reasoning`, and `max_tool_calls` are typed on `settings` and sent on Responses API calls (`reasoning` merges with `reasoning_effort`). On a Chat Completions call, streamed or not, they are dropped with a warning that names the reason; the old warning claimed the Responses API had no such parameter. `background` and `conversation` are dropped with a warning, since the adapter waits for each response and replays tool turns itself. A built-in tool such as `{ type: "web_search" }` is sent as given on the Responses API instead of becoming an empty function tool, a named `toolChoice` for one selects it by type, and a built-in tool throws on Chat Completions.
