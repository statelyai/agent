/**
 * The TanStack AI adapter: builds the `{ generateText, streamText, decide }`
 * executor set consumed by `createAgentRuntime`/`executeAgentRequest`, mapped
 * onto TanStack AI's `chat()` activity and any text adapter
 * (`openaiText(...)`, `anthropicText(...)`, `geminiText(...)`, …).
 *
 * `@tanstack/ai` is an OPTIONAL peer dependency, imported only here. No
 * provider package (`@tanstack/ai-openai`, …) is a dependency: the host passes
 * its own text adapters. Compare `@statelyai/agent/ai-sdk`, the same contract
 * over the Vercel AI SDK.
 */
import {
  chat,
  maxIterations,
  type AnyTextAdapter,
  type ChatMiddleware,
  type ModelMessage,
  type StreamChunk,
  type TokenUsage,
} from "@tanstack/ai";
import type { TextActivityOptions } from "@tanstack/ai/adapters";
import type { AnyStateMachine } from "xstate";
import { resolveModelSource } from "../internal/model-source.js";
import {
  AGENT_USAGE_TOKEN_FIELDS,
  getAgentOutputMode,
  parseProviderOutput,
  providerOutputSchema,
  type AgentCallUsage,
  type AgentFinishReason,
  type AgentRequestExecutorInfo,
  type AgentTextRequest,
} from "../text-logic.js";
import { AgentTruncatedError } from "../errors.js";
import {
  renderDecisionAttempts,
  type AgentDecisionRejection,
  type AgentDecisionRequest,
} from "../decision.js";
import {
  decisionObjectSchema,
  fromDecisionObject,
  multipleCallsRejection,
  resolveDecisionMode,
  type DecisionModeOption,
} from "../internal/decision-object.js";
import { isRecord } from "../internal/is-record.js";
import { rejectedAnswer } from "../internal/rejected-answer.js";
import { withModelCalls } from "../internal/with-model-calls.js";
import type {
  AgentMessage,
  AssistantMessage,
  AgentToolChoice,
  AgentTools,
  ChosenEvent,
  ToolCallPart,
  ToolResultOutput,
  ToolResultPart,
} from "../types.js";
import { getJsonSchema } from "../utils.js";
import {
  defined,
  toTanStackAiEventTools,
  toTanStackAiMessages,
  toTanStackAiModelOptions,
  toTanStackAiTools,
  type GenerationSettings,
} from "./mappers.js";

/**
 * Messages for a decision request, with prior failed `attempts` rendered as
 * appended user messages so retries converge. Mirrors the AI SDK adapter's
 * `toDecisionMessages`.
 */
export function toDecisionMessages(
  request: Pick<AgentDecisionRequest, "system" | "messages" | "prompt" | "events" | "attempts">,
): { systemPrompts: string[]; messages: ModelMessage[] } {
  const mapped = toTanStackAiMessages(request);
  for (const attempt of renderDecisionAttempts(request)) {
    mapped.messages.push({ role: "user", content: attempt.content as string });
  }
  return mapped;
}

// ─── Result mapping ───

/**
 * Folds TanStack AI's `TokenUsage` onto the flat {@link AgentCallUsage} field
 * names core aggregates. A field the provider omitted stays omitted, so it
 * never contributes a `0` to a run's partial sums.
 */
export function toAgentCallUsage(usage: TokenUsage | undefined): AgentCallUsage | undefined {
  if (!usage) {
    return undefined;
  }
  const reasoningTokens = usage.completionTokensDetails?.reasoningTokens;
  const cachedInputTokens = usage.promptTokensDetails?.cachedTokens;
  return defined({
    inputTokens: usage.promptTokens,
    outputTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens,
    cachedInputTokens,
  });
}

/** Adds two model turns' usage together, field by field. A field neither
 * reported stays absent. */
function addUsage(
  total: AgentCallUsage | undefined,
  next: AgentCallUsage | undefined,
): AgentCallUsage | undefined {
  if (!total || !next) {
    return total ?? next;
  }
  const sum: AgentCallUsage = {};
  for (const field of AGENT_USAGE_TOKEN_FIELDS) {
    if (total[field] !== undefined || next[field] !== undefined) {
      sum[field] = (total[field] ?? 0) + (next[field] ?? 0);
    }
  }
  return sum;
}

/**
 * Maps a TanStack AI finish reason onto the portable {@link AgentFinishReason}.
 * Anything unrecognized, including a missing reason, lands on `'other'`.
 */
function toAgentFinishReason(finishReason: string | null | undefined): AgentFinishReason {
  switch (finishReason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
      return "tool-calls";
    case "content_filter":
      return "content-filter";
    default:
      return "other";
  }
}

/** A model's tool call, as read off the run's `TOOL_CALL_*` events. */
export type TanStackAiToolCall = {
  toolCallId: string;
  toolName: string;
  input: unknown;
  /** The arguments were not JSON; `input` is their raw text. */
  invalid?: true;
};

/** What one `chat()` run produced, folded from its chunks. */
type RunSummary = {
  text: string;
  structured: unknown;
  usage: AgentCallUsage | undefined;
  finishReason: AgentFinishReason;
  modelCalls: number;
  toolCalls: TanStackAiToolCall[];
  messages: AgentMessage[];
  chunks: StreamChunk[];
};

// A tool result's content as the run carried it: JSON when it parses, text
// otherwise. Multimodal content parts are kept as JSON.
function toToolResultOutput(content: unknown): ToolResultOutput {
  if (typeof content !== "string") {
    return { type: "json", value: content };
  }
  try {
    return { type: "json", value: JSON.parse(content) };
  } catch {
    return { type: "text", value: content };
  }
}

/** A `RUN_ERROR` chunk as the `Error` it reports, `code` included. */
class TanStackAiRunError extends Error {
  code: string | undefined;
  constructor(message: string, code: string | undefined) {
    super(message);
    this.name = "TanStackAiRunError";
    this.code = code;
  }
}

/**
 * The model calls of one `chat()` run and their summed usage, as the run's
 * middleware observed them: `onConfig` runs before each provider call, and
 * `onUsage` reports each call's usage.
 */
type CallTally = { calls: number; usage: AgentCallUsage | undefined };

/** Counts a run's provider calls and their usage into `tally`. */
function tallyCalls(tally: CallTally): ChatMiddleware {
  return {
    name: "statelyai:call-tally",
    onConfig: (ctx) => {
      if (ctx.phase === "beforeModel" || ctx.phase === "structuredOutput") tally.calls++;
    },
    onUsage: (_ctx, usage) => {
      tally.usage = addUsage(tally.usage, toAgentCallUsage(usage));
    },
  };
}

/**
 * Reads a `chat()` stream to the end. Text arrives as `TEXT_MESSAGE_CONTENT`
 * deltas, and the last `RUN_FINISHED` sets the finish reason. Calls and usage
 * come from `tally`, not the chunks: `chat()` adds a `RUN_FINISHED` of its own
 * when the tool loop stops, and drops the final turn's when a combined
 * structured output fails to parse. A provider failure arrives as a
 * `RUN_ERROR` chunk rather than a throw, and is thrown here.
 */
async function readRun(
  stream: AsyncIterable<StreamChunk>,
  tally: CallTally,
  onDelta?: (delta: string) => void,
): Promise<RunSummary> {
  const summary: RunSummary = {
    text: "",
    structured: undefined,
    usage: undefined,
    finishReason: "other",
    modelCalls: 0,
    toolCalls: [],
    messages: [],
    chunks: [],
  };
  const args = new Map<string, { part: ToolCallPart; json: string }>();

  // The response messages, in the order a later request replays them: each
  // model turn's assistant message (text and tool calls), then one tool
  // message with the results `chat()` fed back before the next turn.
  let assistant: Extract<AssistantMessage["content"], unknown[]> | undefined;
  let results: ToolResultPart[] | undefined;
  const flushAssistant = () => {
    if (assistant?.length) summary.messages.push({ role: "assistant", content: assistant });
    assistant = undefined;
  };
  const flushResults = () => {
    if (results?.length) summary.messages.push({ role: "tool", content: results });
    results = undefined;
  };
  const assistantParts = () => {
    flushResults();
    return (assistant ??= []);
  };

  try {
    for await (const chunk of stream) {
      summary.chunks.push(chunk);
      switch (chunk.type) {
        case "TEXT_MESSAGE_CONTENT": {
          summary.text += chunk.delta;
          onDelta?.(chunk.delta);
          const parts = assistantParts();
          const last = parts.at(-1);
          if (last?.type === "text") last.text += chunk.delta;
          else parts.push({ type: "text", text: chunk.delta });
          break;
        }
        case "TOOL_CALL_START": {
          const part: ToolCallPart = {
            type: "tool-call",
            toolCallId: chunk.toolCallId,
            toolName: chunk.toolCallName,
            input: {},
          };
          assistantParts().push(part);
          args.set(chunk.toolCallId, { part, json: "" });
          break;
        }
        case "TOOL_CALL_ARGS": {
          const call = args.get(chunk.toolCallId);
          if (call) call.json += chunk.delta;
          break;
        }
        case "TOOL_CALL_RESULT": {
          flushAssistant();
          (results ??= []).push({
            type: "tool-result",
            toolCallId: chunk.toolCallId,
            toolName: args.get(chunk.toolCallId)?.part.toolName ?? "",
            output: toToolResultOutput(chunk.content),
          });
          break;
        }
        case "CUSTOM":
          if (chunk.name === "structured-output.complete") {
            summary.structured = (chunk.value as { object?: unknown } | undefined)?.object;
          }
          break;
        case "RUN_FINISHED": {
          // In process, the finish reason rides on `metadata.tanstack`.
          const finishReason =
            chunk.finishReason ??
            (chunk.metadata?.tanstack as { finishReason?: string | null } | undefined)
              ?.finishReason;
          summary.finishReason = toAgentFinishReason(finishReason);
          break;
        }
        case "RUN_ERROR":
          throw new TanStackAiRunError(chunk.message, chunk.code ?? chunk.error?.code);
      }
    }
  } catch (error) {
    throw withModelCalls(error, tally.calls, tally.usage);
  }
  summary.modelCalls = tally.calls;
  summary.usage = tally.usage;
  const invalid = new Set<string>();
  for (const { part, json } of args.values()) {
    try {
      part.input = json ? JSON.parse(json) : {};
    } catch {
      part.input = json;
      invalid.add(part.toolCallId);
    }
  }
  flushAssistant();
  flushResults();
  summary.toolCalls = [...args.values()].map(({ part }) => ({
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    input: part.input,
    ...(invalid.has(part.toolCallId) ? { invalid: true as const } : {}),
  }));
  return summary;
}

// ─── createTanStackAiExecutors ───

/**
 * Per-call `chat()` options a host can apply on top of what the machine asked
 * for — provider `modelOptions` (reasoning effort, …), `middleware`,
 * `metadata`, `debug`, and anything else `chat()` accepts. Typed off the
 * installed `@tanstack/ai`, so it tracks that version.
 *
 * The request's own fields are excluded: messages, system prompts, tools,
 * output schema, streaming, cancellation, and the tool-loop bound belong to the
 * machine and the adapter.
 */
export type TanStackAiCallSettings = Omit<
  TextActivityOptions<AnyTextAdapter, undefined, boolean>,
  | "adapter"
  | "messages"
  | "systemPrompts"
  | "tools"
  | "outputSchema"
  | "stream"
  | "abortController"
  | "agentLoopStrategy"
  | "threadId"
> & {
  /** The AG-UI thread id `chat()` requires. Defaults to a new random id per call. */
  threadId?: string;
};

/**
 * One entry in a {@link TanStackAiModelMap}: a bare text adapter, or an adapter
 * paired with the {@link TanStackAiCallSettings} that ref always runs with — how
 * a host gives a ref a persona without the machine naming a provider knob.
 */
export type TanStackAiModelEntry =
  | AnyTextAdapter
  | { adapter: AnyTextAdapter; settings?: TanStackAiCallSettings };

/** Model registry: maps model refs (as used in `setupAgent({ models })`) to
 * TanStack AI text adapters, or to `{ adapter, settings }` pairs. */
export type TanStackAiModelMap<TKey extends string = string> = Record<TKey, TanStackAiModelEntry>;

/**
 * Options for {@link createTanStackAiExecutors}: a static `models` map, a
 * `resolveModel` function (refs resolved dynamically), or both —
 * `resolveModel` takes precedence when both are supplied.
 *
 * `settings` carries `chat()` options that are the HOST's business, such as
 * provider `modelOptions`. Pass an object to apply it to every call, or a
 * function to vary it per request (`request.name` is the request's registered
 * key). Precedence is global `settings`, then the model entry's `settings`,
 * then the request's own generation settings (see
 * {@link toTanStackAiModelOptions}); `modelOptions` merge key by key.
 */
export type CreateTanStackAiExecutorsOptions<
  TModels extends TanStackAiModelMap = TanStackAiModelMap,
> = {
  /**
   * How a `decide` request is answered: `'object'` (default), one
   * structured-output object naming the event; or `'tool'`, one tool per
   * candidate event under a forced tool choice, with parallel tool calls
   * turned off where the provider allows it (`openai`, `anthropic`) and a
   * multi-call answer rejected. A function picks per request.
   */
  decideMode?: DecisionModeOption | undefined;
  settings?:
    | TanStackAiCallSettings
    | ((request: AgentTextRequest | AgentDecisionRequest) => TanStackAiCallSettings | undefined)
    | undefined;
} & (
  | {
      models: TModels;
      resolveModel?: (modelRef: keyof TModels & string) => AnyTextAdapter;
    }
  | {
      models?: TModels;
      resolveModel: (modelRef: string) => AnyTextAdapter;
    }
);

/**
 * Raw result shape from {@link TanStackAiExecutors.generateText} — `result`
 * (the parsed structured object for structured-output requests, or the text
 * otherwise) plus the run metadata. Core reads `result` and `usage`; everything
 * else flows verbatim to `onResult(request, { raw })`.
 */
export type TanStackAiGenerateResult = {
  result: unknown;
  /** The model's reasoning, present only when the request opted in via
   * `includeReasoning` and the model produced it. */
  reasoning?: string;
  /** Token usage summed over every model turn of the run. */
  usage?: AgentCallUsage;
  /** Why the run stopped, normalized to the portable {@link AgentFinishReason}. */
  finishReason: AgentFinishReason;
  /** Model turns the run made: one per tool-loop iteration. */
  modelCalls: number;
  /** Every tool call the model made during the run. */
  toolCalls: TanStackAiToolCall[];
  /** The run's response messages — each turn's assistant text and tool
   * calls, and the tool results fed back — ready to append to a
   * conversation. */
  messages: AgentMessage[];
  /** Every chunk the run produced, in order. */
  raw: StreamChunk[];
};

/** Raw result shape from {@link TanStackAiExecutors.streamText} — the
 * accumulated text once the stream finishes (deltas are delivered via
 * `onChunk`), plus the run's usage and finish reason. */
export type TanStackAiStreamResult = {
  result: string;
  usage?: AgentCallUsage;
  finishReason: AgentFinishReason;
  /** Model turns the run made, as on {@link TanStackAiGenerateResult}. */
  modelCalls: number;
  /** The run's response messages, as on {@link TanStackAiGenerateResult}. */
  messages: AgentMessage[];
  raw: StreamChunk[];
};

/** Raw result shape from {@link TanStackAiExecutors.decide} — the chosen event
 * plus the call metadata, delivered per decision attempt to `onResult`. */
export type TanStackAiDecideResult = (
  | { event: ChosenEvent; rejected?: undefined }
  | { event?: undefined; rejected: AgentDecisionRejection }
) & {
  usage?: AgentCallUsage;
  finishReason: AgentFinishReason;
  raw: StreamChunk[];
};

/** `createTanStackAiExecutors` always populates all three slots, and its
 * results are concretely typed. */
export interface TanStackAiExecutors {
  generateText: (
    request: AgentTextRequest & { tools: AgentTools },
    info?: AgentRequestExecutorInfo,
  ) => Promise<TanStackAiGenerateResult>;
  streamText: (
    request: AgentTextRequest & { tools: AgentTools },
    info?: AgentRequestExecutorInfo,
  ) => Promise<TanStackAiStreamResult>;
  decide: (
    request: AgentDecisionRequest,
    info?: AgentRequestExecutorInfo,
  ) => Promise<TanStackAiDecideResult>;
}

// A `{ adapter, settings }` pair, as opposed to a bare text adapter — which
// carries `kind: 'text'` and no `adapter` property of its own.
function isAdapterWithSettings(
  entry: TanStackAiModelEntry,
): entry is { adapter: AnyTextAdapter; settings?: TanStackAiCallSettings } {
  return "adapter" in entry && !("kind" in entry);
}

/** The text adapter inside a map entry, whichever form it takes. */
function toTextAdapter(entry: TanStackAiModelEntry): AnyTextAdapter {
  return isAdapterWithSettings(entry) ? entry.adapter : entry;
}

// Builds the AgentTruncatedError thrown when a structured request ran out of
// output tokens: its JSON never completed, so there is nothing to hand a machine.
function truncated(
  request: AgentTextRequest,
  info: AgentRequestExecutorInfo | undefined,
  partialOutput?: unknown,
  cause?: unknown,
): AgentTruncatedError {
  return new AgentTruncatedError(
    `createTanStackAiExecutors: request '${request.name ?? "(unnamed)"}' hit the output token ` +
      "limit — its structured output never completed. Raise `maxOutputTokens`, shorten " +
      "the input, or ask for a smaller output schema.",
    {
      requestName: request.name ?? "(unnamed)",
      ...(info?.requestId !== undefined ? { requestId: info.requestId } : {}),
      ...(partialOutput !== undefined ? { partialOutput } : {}),
      ...(cause !== undefined ? { cause } : {}),
    },
  );
}

// TanStack AI reports a structured run cut off by the token limit as an error
// rather than a finish reason: `max_tokens` from the engine, or OpenAI's
// Responses `incomplete`, whose message is `max_output_tokens`.
function isTruncationError(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === "max_tokens" || code === "incomplete" || message === "max_output_tokens";
}

// A tool-mode decision's `modelOptions` with parallel tool calls turned off,
// for the providers that expose the switch. The host's own value wins.
function withParallelToolCallsOff(
  adapter: Pick<AnyTextAdapter, "name">,
  modelOptions: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  switch (adapter.name) {
    case "openai":
      return { parallel_tool_calls: false, ...modelOptions };
    case "anthropic": {
      const choice = modelOptions?.tool_choice;
      return isRecord(choice)
        ? { ...modelOptions, tool_choice: { disable_parallel_tool_use: true, ...choice } }
        : modelOptions;
    }
    default:
      return modelOptions;
  }
}

// The `usage` key, present only when the run reported one.
function usageField(usage: AgentCallUsage | undefined): { usage?: AgentCallUsage } {
  return usage ? { usage } : {};
}

/**
 * Runs one `chat()` call to the end. `chat()` takes an `AbortController`, not
 * a signal, so the runtime's signal is bridged to one — and unhooked once the
 * run settles, so a long-lived signal does not collect a listener per request.
 * An aborted `chat()` stream just ends, so the abort is surfaced as the throw
 * it is.
 */
async function runChat(
  options: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onDelta?: (delta: string) => void,
): Promise<RunSummary> {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    abort();
  } else {
    signal?.addEventListener("abort", abort, { once: true });
  }
  const tally: CallTally = { calls: 0, usage: undefined };
  let run: RunSummary;
  try {
    run = await readRun(
      chat({
        ...options,
        threadId: options.threadId ?? crypto.randomUUID(),
        middleware: [
          ...((options.middleware as ChatMiddleware[] | undefined) ?? []),
          tallyCalls(tally),
        ],
        abortController: controller,
      } as unknown as Parameters<typeof chat>[0]) as AsyncIterable<StreamChunk>,
      tally,
      onDelta,
    );
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  if (signal?.aborted) {
    // The stream can end normally after a cancel: its turns still count.
    throw withModelCalls(
      signal.reason ?? new Error("createTanStackAiExecutors: the request was aborted."),
      run.modelCalls,
      run.usage,
    );
  }
  return run;
}

/**
 * A request's tool choice belongs to its first model turn. `chat()` reuses
 * `modelOptions` for every turn of its tool loop, so a forced choice left in
 * place would force another tool call after each result, and the request could
 * never answer. From the second turn on, the choice's keys go back to what the
 * host set, or away.
 */
function toolChoiceOnFirstTurn(keys: string[], later: Record<string, unknown>): ChatMiddleware {
  return {
    name: "statelyai:tool-choice-first-turn",
    onConfig: (ctx, config) => {
      if (ctx.iteration === 0) {
        return;
      }
      const modelOptions = { ...config.modelOptions };
      for (const key of keys) {
        if (key in later) modelOptions[key] = later[key];
        else delete modelOptions[key];
      }
      return { modelOptions };
    },
  };
}

/**
 * Builds the `{ generateText, streamText, decide }` executor set over TanStack
 * AI's `chat()`. Compare `createAiSdkExecutors` — same shape, different SDK
 * underneath.
 *
 * - Structured output uses `chat({ outputSchema })` around the
 *   `{ result, reasoning? }` provider output schema.
 * - Tools run in `chat()`'s own loop, for `generateText` and `streamText`
 *   alike, bounded by the request's `maxSteps` (default 1). A tool with no
 *   `execute` stops the run at its call.
 * - Decisions are one structured-output object by default (`decideMode`).
 *   Under `decideMode: 'tool'` they offer one tool per candidate event, with
 *   no `execute`, so the run stops at the model's first call; the tool choice
 *   is forced where the provider supports it (see
 *   {@link toTanStackAiModelOptions}).
 *
 * Pass the options object, or pass the machine (or its `setupAgent(...)`
 * result) to reuse the `models` declared in `setupAgent({ models })`. Anything
 * else throws here, at construction.
 *
 * @example
 * ```ts
 * import { openaiText } from '@tanstack/ai-openai';
 *
 * const executors = createTanStackAiExecutors({ models: { quick: openaiText('gpt-6-luna') } });
 * const result = await runToQuiescence(createAgentRuntime(machine, { executors }), { input });
 * ```
 */
export function createTanStackAiExecutors<TModels extends TanStackAiModelMap>(
  options: CreateTanStackAiExecutorsOptions<TModels>,
): TanStackAiExecutors;
export function createTanStackAiExecutors(machine: AnyStateMachine): TanStackAiExecutors;
export function createTanStackAiExecutors<TModels extends TanStackAiModelMap>(
  source: CreateTanStackAiExecutorsOptions<TModels> | AnyStateMachine,
): TanStackAiExecutors {
  const options = resolveModelSource<CreateTanStackAiExecutorsOptions<TModels>>(
    "createTanStackAiExecutors",
    source,
  );
  // Resolves a request's `model` ref to a text adapter plus the settings that
  // apply to it, merged in precedence order.
  const resolve = (
    request: AgentTextRequest | AgentDecisionRequest,
    portable: GenerationSettings & { toolChoice?: AgentToolChoice },
  ): { adapter: AnyTextAdapter; settings: TanStackAiCallSettings } => {
    let adapter: AnyTextAdapter;
    let entrySettings: TanStackAiCallSettings | undefined;
    if (options.resolveModel) {
      adapter = options.resolveModel(request.model as keyof TModels & string);
    } else {
      const entry = options.models?.[request.model as keyof TModels & string];
      if (!options.models) {
        throw new Error(
          `createTanStackAiExecutors: no model resolver configured for '${request.model}'.`,
        );
      }
      if (!entry) {
        throw new Error(`createTanStackAiExecutors: unknown model '${request.model}'.`);
      }
      adapter = toTextAdapter(entry);
      entrySettings = isAdapterWithSettings(entry) ? entry.settings : undefined;
    }
    const host =
      (typeof options.settings === "function" ? options.settings(request) : options.settings) ?? {};
    const merged = { ...host, ...entrySettings };
    const base = { ...host.modelOptions, ...entrySettings?.modelOptions };
    const generation = toTanStackAiModelOptions(adapter, { ...portable, toolChoice: undefined });
    const firstTurn = toTanStackAiModelOptions(adapter, portable);
    const choiceKeys = Object.keys(firstTurn).filter((key) => !(key in generation));
    return {
      adapter,
      settings: {
        ...merged,
        modelOptions: { ...base, ...firstTurn },
        ...(choiceKeys.length > 0
          ? {
              middleware: [
                ...(merged.middleware ?? []),
                toolChoiceOnFirstTurn(choiceKeys, { ...base, ...generation }),
              ],
            }
          : {}),
      },
    };
  };

  // `maxSteps` bounds the model turns of `chat()`'s tool loop; the default is
  // one, like the AI SDK adapter. A non-finite value would never end a loop
  // that keeps calling tools, so it falls back to the default too.
  const loopBound = (request: AgentTextRequest) =>
    maxIterations(
      typeof request.maxSteps === "number" && Number.isFinite(request.maxSteps)
        ? Math.max(1, Math.floor(request.maxSteps))
        : 1,
    );

  const generateText = async (
    request: AgentTextRequest & { tools: AgentTools },
    info?: AgentRequestExecutorInfo,
  ): Promise<TanStackAiGenerateResult> => {
    const { adapter, settings } = resolve(request, request);
    const tools = toTanStackAiTools(request.tools);
    const structured = getAgentOutputMode(request.outputSchema) === "structured";
    // The structured-output contract (see docs/hosts.md): send the declared
    // schema wrapped as `{ result, reasoning? }`, and return the parsed
    // `result`, which the machine validates against the schema it declared.
    const outputSchema = structured
      ? await getJsonSchema(
          providerOutputSchema(request.outputSchema!, { reasoning: request.includeReasoning }),
        )
      : undefined;

    let run: RunSummary;
    try {
      run = await runChat(
        {
          ...settings,
          adapter,
          ...toTanStackAiMessages(request),
          ...(tools.length > 0 ? { tools } : {}),
          ...(outputSchema ? { outputSchema, stream: true } : {}),
          agentLoopStrategy: loopBound(request),
        },
        info?.signal,
      );
    } catch (error) {
      if (!(structured && isTruncationError(error))) throw error;
      // The replacement error carries the turns `readRun` recorded on the cause.
      const { modelCalls, usage } = error as { modelCalls?: number; usage?: AgentCallUsage };
      throw withModelCalls(truncated(request, info, undefined, error), modelCalls ?? 1, usage);
    }

    if (outputSchema) {
      // A structured output the model DID close, but only because it stopped
      // mid-thought, is not something to hand a machine as a final answer.
      if (run.finishReason === "length") {
        throw withModelCalls(
          truncated(request, info, run.structured ?? run.text),
          run.modelCalls,
          run.usage,
        );
      }
      let parsed: ReturnType<typeof parseProviderOutput>;
      try {
        parsed = parseProviderOutput(
          request,
          run.structured !== undefined ? run.structured : JSON.parse(run.text),
        );
      } catch (error) {
        throw withModelCalls(error, run.modelCalls, run.usage);
      }
      return {
        result: parsed.result,
        ...(typeof parsed.reasoning === "string" ? { reasoning: parsed.reasoning } : {}),
        ...usageField(run.usage),
        finishReason: run.finishReason,
        modelCalls: run.modelCalls,
        toolCalls: run.toolCalls,
        messages: run.messages,
        raw: run.chunks,
      };
    }

    // A text request that ran out of tokens still has its text. It comes back
    // with `finishReason: 'length'` — the machine decides what that is worth.
    return {
      result: run.text,
      ...usageField(run.usage),
      finishReason: run.finishReason,
      modelCalls: run.modelCalls,
      toolCalls: run.toolCalls,
      messages: run.messages,
      raw: run.chunks,
    };
  };

  const streamText = async (
    request: AgentTextRequest & { tools: AgentTools },
    info?: AgentRequestExecutorInfo,
  ): Promise<TanStackAiStreamResult> => {
    // A chunk-by-chunk structured object has nothing useful to hand `onChunk`
    // mid-stream, so a structured request is refused rather than silently
    // downgraded to text. Tools run in the loop, as in generateText.
    if (getAgentOutputMode(request.outputSchema) === "structured") {
      throw new Error(
        "createTanStackAiExecutors: streamText streams text — a request declaring a structured " +
          "output schema must be routed to generateText.",
      );
    }

    const { adapter, settings } = resolve(request, request);
    const tools = toTanStackAiTools(request.tools ?? {});
    const run = await runChat(
      {
        ...settings,
        adapter,
        ...toTanStackAiMessages(request),
        ...(tools.length > 0 ? { tools } : {}),
        agentLoopStrategy: loopBound(request),
      },
      info?.signal,
      (delta) => info?.onChunk?.(delta),
    );

    return {
      result: run.text,
      ...usageField(run.usage),
      finishReason: run.finishReason,
      modelCalls: run.modelCalls,
      messages: run.messages,
      raw: run.chunks,
    };
  };

  // An object-mode decision: one structured-output run whose answer is
  // `{ event }` (or `{ choice }`), read by `fromDecisionObject`.
  const decideWithObject = async (
    request: AgentDecisionRequest,
    info?: AgentRequestExecutorInfo,
  ): Promise<TanStackAiDecideResult> => {
    const { adapter, settings } = resolve(request, request);
    let run: RunSummary;
    try {
      run = await runChat(
        {
          ...settings,
          adapter,
          ...toDecisionMessages(request),
          outputSchema: decisionObjectSchema(request),
          stream: true,
          agentLoopStrategy: maxIterations(1),
        },
        info?.signal,
      );
    } catch (error) {
      // An answer cut off at the token limit, or one that is not JSON, is
      // rejected and retried, like a tool call cut off mid-arguments.
      const notJson =
        (error as { code?: unknown } | undefined)?.code === "structured-output-parse-failed";
      if (isTruncationError(error) || notJson) {
        return {
          rejected: { failure: "invalid-payload", reason: "the answer was not valid JSON" },
          finishReason: isTruncationError(error) ? "length" : "other",
          raw: [],
        };
      }
      throw error;
    }
    return {
      ...fromDecisionObject(request, run.structured !== undefined ? run.structured : run.text),
      ...usageField(run.usage),
      finishReason: run.finishReason,
      raw: run.chunks,
    };
  };

  const decide = async (
    request: AgentDecisionRequest,
    info?: AgentRequestExecutorInfo,
  ): Promise<TanStackAiDecideResult> => {
    if (resolveDecisionMode(options.decideMode, request) === "object") {
      return decideWithObject(request, info);
    }
    const { adapter, settings } = resolve(request, { ...request, toolChoice: "required" });
    const run = await runChat(
      {
        ...settings,
        modelOptions: withParallelToolCallsOff(adapter, settings.modelOptions),
        adapter,
        ...toDecisionMessages(request),
        tools: toTanStackAiEventTools(request.events),
        agentLoopStrategy: maxIterations(1),
      },
      info?.signal,
    );

    const toolCall = run.toolCalls[0];
    // An answer that names no candidate is retried, not thrown.
    const unnamed = (call?: {
      toolName: string;
      invalidJson?: boolean;
    }): TanStackAiDecideResult => ({
      rejected: rejectedAnswer(
        call,
        request.events.map((event) => event.toolName),
      ),
      ...usageField(run.usage),
      finishReason: run.finishReason,
      raw: run.chunks,
    });
    if (!toolCall) return unnamed();
    // A decision sends exactly one event, so a second call is retried too.
    if (run.toolCalls.length > 1) {
      return {
        rejected: multipleCallsRejection(run.toolCalls.map((call) => call.toolName)),
        ...usageField(run.usage),
        finishReason: run.finishReason,
        raw: run.chunks,
      };
    }
    const chosenEvent = request.events.find((event) => event.toolName === toolCall.toolName);
    if (!chosenEvent) return unnamed(toolCall);
    if (toolCall.invalid) return unnamed({ toolName: toolCall.toolName, invalidJson: true });

    return {
      // The event's own `type` is spread LAST so it always wins: a stray
      // `type` key in the model's tool input can never override the machine
      // event type.
      event: {
        ...(toolCall.input && typeof toolCall.input === "object" ? toolCall.input : {}),
        type: chosenEvent.type,
      } as ChosenEvent,
      ...usageField(run.usage),
      finishReason: run.finishReason,
      raw: run.chunks,
    };
  };

  return { generateText, streamText, decide };
}

export type { DecisionMode, DecisionModeOption } from "../internal/decision-object.js";
