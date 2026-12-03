import type { AnyMachineSnapshot, AnyStateMachine, StateValue } from "xstate";
import { isPlainObject } from "./internal/is-record.js";
import type {
  AgentMessage,
  AssistantMessage,
  FilePart,
  ImagePart,
  StandardSchemaV1,
  SystemMessage,
  TextPart,
  ToolCallPart,
  ToolMessage,
  ToolResultPart,
  UserMessage,
} from "./types.js";

/** Returns the human-readable text carried by a message, ignoring non-text parts. */
export function getMessageText(message: AgentMessage): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  const text: string[] = [];
  for (const part of message.content) {
    if (part.type === "text") {
      text.push(part.text);
      continue;
    }
    if (part.type !== "tool-result") {
      continue;
    }
    if (part.output.type === "text" || part.output.type === "error-text") {
      text.push(part.output.value);
    } else if (part.output.type === "content") {
      text.push(...part.output.value.flatMap((item) => (item.type === "text" ? [item.text] : [])));
    }
  }
  return text.join("\n");
}

/**
 * Walks a context value and returns the dot-paths of the first few values that
 * would NOT survive a JSON persist/resume round-trip (persist with XState's
 * `actor.getPersistedSnapshot()`, resume with `restoreActor(machine, snapshot)` from `xstate/persist`):
 * `Date`, `Map`, `Set`, `RegExp`, functions, `undefined`, `bigint`, class
 * instances (non-plain objects), and circular references. Plain objects,
 * arrays, and JSON primitives are walked/allowed. Returns `[]` for a
 * fully-JSON-safe value. Cheap and bounded (stops after `limit` findings) —
 * intended for a dev-only warning at the moment persistence matters.
 */
export function findNonSerializableContextPaths(context: unknown, limit = 5): string[] {
  const paths: string[] = [];
  const seen = new WeakSet<object>();

  const walk = (value: unknown, path: string): void => {
    if (paths.length >= limit) {
      return;
    }
    if (value === null) {
      return;
    }
    const type = typeof value;
    if (type === "string" || type === "number" || type === "boolean") {
      return;
    }
    if (type === "undefined" || type === "bigint" || type === "function" || type === "symbol") {
      paths.push(`${path} (${type})`);
      return;
    }
    // Objects. `seen` holds only the current ancestor chain: a value revisited
    // while still on the chain is a true cycle; a shared (DAG) reference is
    // not — JSON.stringify duplicates those fine — so entries are removed
    // again after their children are walked.
    const obj = value as object;
    if (seen.has(obj)) {
      paths.push(`${path} (circular)`);
      return;
    }

    if (Array.isArray(value)) {
      seen.add(obj);
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
      seen.delete(obj);
      return;
    }

    if (isPlainObject(value)) {
      // Plain object — walk its entries.
      seen.add(obj);
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        walk(item, `${path}.${key}`);
      }
      seen.delete(obj);
      return;
    }

    // Any other object (Date, Map, Set, RegExp, class instance, …) does not
    // round-trip through JSON.
    const ctorName = (value as { constructor?: { name?: string } }).constructor?.name ?? "object";
    paths.push(`${path} (${ctorName})`);
  };

  walk(context, "context");
  return paths;
}

/**
 * A stable, dependency-free structural fingerprint of a machine — a short hex
 * `djb2` hash over its **structural** config only: state ids/nesting, transition
 * event types and targets, invoke `src`s, `initial`, and any other serializable
 * config fields. Function values (context/output builders, prompts, inline
 * guards/actions) are excluded entirely, so two machines that differ only in
 * their prompts or executors hash identically; adding/removing/retargeting a
 * state or transition changes the hash.
 *
 * Used by {@link createAgentRuntime} to stamp settled snapshots with a `version` and to
 * detect a structurally-edited machine on resume. It is a change detector, not
 * a cryptographic digest — collisions are possible but unlikely for real
 * configs. Declare `createMachine({ version })` to pin an explicit version instead.
 */
export function getMachineStructuralHash(machine: AnyStateMachine): string {
  return djb2Hex(stableStructuralString((machine as { config: unknown }).config));
}

/**
 * The version a machine is stamped with everywhere: an explicitly declared
 * `createMachine({ version })` when present, else its
 * {@link getMachineStructuralHash}. Single source of truth so `createAgentRuntime`,
 * `provideExecutors`/`traceTransitions` trace envelopes agree.
 * @internal
 */
export function resolveMachineVersion(machine: AnyStateMachine): string {
  return (machine as { version?: string }).version ?? getMachineStructuralHash(machine);
}

// Deterministic structural serialization: sorted object keys, function/
// undefined/symbol values omitted, cycles collapsed. Not reversible — only used
// as hash input, so the exact string shape is irrelevant as long as it is
// stable for a given structural config.
//
// A config can reach a child machine's state nodes (through its actors), and
// XState fills a state node's `_candidateCache` the first time a transition
// walks it. That cache is never structure, so it is skipped: otherwise folding
// a child would change the root's version.
const STRUCTURAL_CACHE_KEYS = new Set(["_candidateCache"]);
function stableStructuralString(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (value === null) {
    return "null";
  }
  const type = typeof value;
  if (type === "function" || type === "undefined" || type === "symbol") {
    return "";
  }
  if (type === "string") {
    return JSON.stringify(value);
  }
  if (type === "number" || type === "boolean") {
    return String(value);
  }
  if (type === "bigint") {
    return `${value as bigint}n`;
  }
  const obj = value as object;
  if (seen.has(obj)) {
    return '"[circular]"';
  }
  seen.add(obj);
  let out: string;
  if (Array.isArray(value)) {
    out = `[${value.map((item) => stableStructuralString(item, seen)).join(",")}]`;
  } else {
    const parts: string[] = [];
    for (const key of Object.keys(obj as Record<string, unknown>).sort()) {
      const child = (obj as Record<string, unknown>)[key];
      // Skip function/undefined/symbol values: their key must not perturb the
      // hash either, so drop the whole entry rather than emit an empty value.
      const childType = typeof child;
      if (
        childType === "function" ||
        childType === "undefined" ||
        childType === "symbol" ||
        STRUCTURAL_CACHE_KEYS.has(key)
      ) {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${stableStructuralString(child, seen)}`);
    }
    out = `{${parts.join(",")}}`;
  }
  seen.delete(obj);
  return out;
}

/**
 * djb2 → unsigned 32-bit → 8-char hex. No dependencies. A change detector, not
 * a cryptographic digest.
 *
 * @internal
 */
export function djb2Hex(input: string): string {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Builds a {@link UserMessage} from a string or multimodal content parts. */
export function userMessage(content: string | Array<TextPart | ImagePart | FilePart>): UserMessage {
  return { role: "user", content };
}

/** Builds an {@link AssistantMessage} from a string or content parts (text, files, tool calls/results). */
export function assistantMessage(
  content: string | Array<TextPart | FilePart | ToolCallPart | ToolResultPart>,
): AssistantMessage {
  return { role: "assistant", content };
}

/** Builds a {@link SystemMessage}. */
export function systemMessage(content: string): SystemMessage {
  return { role: "system", content };
}

/** Builds a {@link ToolMessage} from one or more tool-result parts. */
export function toolMessage(content: Array<ToolResultPart>): ToolMessage {
  return { role: "tool", content };
}

// A snapshot's meta value type, recovered from its `getMeta()` return type
// (`Record<StateId, TMeta | undefined>`). For a schema-typed machine (e.g.
// `setupAgent({ meta })`), this resolves to the meta schema's output type; for
// an untyped snapshot it falls back to `MetaObject`.
export type MetaOfSnapshot<TSnapshot extends { getMeta(): Record<string, unknown> }> = NonNullable<
  ReturnType<TSnapshot["getMeta"]>[keyof ReturnType<TSnapshot["getMeta"]>]
>;

/**
 * Returns the merged `meta` of a snapshot's active state(s) — the typed
 * replacement for the `Object.values(snapshot.getMeta())[0]` dance.
 *
 * `snapshot.getMeta()` is keyed by state id; a leaf machine has one active
 * state, but parallel/nested machines can have several. This shallow-merges
 * every active state's meta into one object and returns `{}` when no active
 * state declares meta.
 *
 * Merge order is fixed and does not depend on XState's internal node order:
 * entries are sorted by structural depth (the state node's distance from the
 * root, regardless of custom `id` strings), then by state id lexicographically,
 * and merged in that order. So a deeper state's key wins over an ancestor's,
 * and between equal-depth parallel siblings the later state id alphabetically
 * wins.
 *
 * The return type is recovered from the snapshot's own `getMeta()` type, so a
 * schema-typed machine (`setupAgent({ meta })`) yields the meta schema's
 * output type. Pass an explicit `TMeta` to override when the snapshot is
 * untyped (e.g. `AnyMachineSnapshot`).
 *
 * @example HITL: read the current state's interaction protocol off an idle
 * snapshot to render for a human.
 * ```ts
 * const { interaction } = getStateMeta(result.snapshot);
 * ```
 */
export function getStateMeta<
  TSnapshot extends { getMeta(): Record<string, unknown> } = AnyMachineSnapshot,
  TMeta = MetaOfSnapshot<TSnapshot>,
>(snapshot: TSnapshot): Partial<TMeta> {
  // Structural depth per active node id. A custom `id: 'review'` on a nested
  // state has no dots, so the id string is not a usable depth proxy.
  // TODO(xstate): use snapshot.nodes when public.
  const nodes = (snapshot as { nodes?: Array<{ id: string; path: string[] }> }).nodes;
  const depthById = new Map(nodes?.map((node) => [node.id, node.path.length]));
  const depth = (id: string) => depthById.get(id) ?? id.split(".").length;
  const entries = Object.entries(snapshot.getMeta())
    .filter((entry): entry is [string, Record<string, unknown>] => entry[1] != null)
    .sort(([a], [b]) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));

  return Object.assign({}, ...entries.map(([, meta]) => meta));
}

/**
 * Renders a snapshot's state value as one deterministic string, so a log line,
 * a progress field, or a test assertion reads the same on every run.
 *
 * - An atomic state is its own name: `'writing'`.
 * - A nested state joins with dots: `{ review: { editing: 'draft' } }` →
 *   `'review.editing.draft'`.
 * - A parallel state brackets its regions, sorted by region name, so key order
 *   never leaks into the string: `{ p: { left: 'x', right: { a: 'b' } } }` →
 *   `'p:{left.x,right.a.b}'`.
 *
 * Prefer this over `String(snapshot.value)`, which renders every non-atomic
 * value as `[object Object]`.
 *
 * @example
 * ```ts
 * onTransition: (snapshot) => console.log(getStatePath(snapshot));
 * ```
 */
export function getStatePath(
  snapshot: { value: StateValue; status?: string } | StateValue,
): string {
  // A snapshot is recognised by its `status` field (or `matches` method), never
  // by a `value` key alone: a state named `value` would otherwise be mistaken
  // for one and lose its parent in the path.
  // Both marks are required: `value` present AND (`status` or `matches`). A
  // state value that merely contains a region named `status` has no `value`
  // key and renders as a state value.
  const isSnapshot =
    typeof snapshot === "object" &&
    snapshot !== null &&
    "value" in snapshot &&
    ("status" in snapshot || typeof (snapshot as { matches?: unknown }).matches === "function");
  const value = isSnapshot ? (snapshot as { value: StateValue }).value : (snapshot as StateValue);
  return serializeStateValue(value);
}

function serializeStateValue(value: StateValue): string {
  if (typeof value === "string") return value;
  const entries = Object.entries(value)
    .map(([key, child]) => {
      const rendered = serializeStateValue(child as StateValue);
      if (!rendered) return [key, key] as const;
      // `:` before a parallel region set, `.` for ordinary nesting.
      return [key, `${key}${rendered.startsWith("{") ? ":" : "."}${rendered}`] as const;
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return "";
  if (entries.length === 1) return entries[0]![1];
  return `{${entries.map(([, rendered]) => rendered).join(",")}}`;
}

/**
 * Structural guard for a {@link StandardSchemaV1}: `true` when `value` carries
 * the `~standard` marker. Used to tell an already-schema'd tool `inputSchema`
 * (a Zod/Valibot/… schema) apart from an SDK-specific schema wrapper that core
 * can't read directly — see the `ai-sdk` tool pass-through.
 */
export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  // ArkType types are callable, so a schema may be a function.
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "~standard" in value
  );
}

// Keywords that mark a plain object as a JSON Schema document.
const JSON_SCHEMA_KEYWORDS = [
  "type",
  "properties",
  "$schema",
  "$ref",
  "anyOf",
  "oneOf",
  "allOf",
  "enum",
  "const",
  "items",
  "required",
  "additionalProperties",
  "patternProperties",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "not",
  "if",
  "$defs",
  "definitions",
  "$id",
] as const;

/**
 * True for a plain JSON Schema object, such as the `inputSchema` an MCP server
 * lists for a tool: a plain object with a JSON Schema keyword, and neither a
 * Standard Schema nor an SDK schema wrapper (which carries `jsonSchema`).
 */
export function isRawJsonSchema(value: unknown): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    !("~standard" in value) &&
    !("jsonSchema" in value) &&
    JSON_SCHEMA_KEYWORDS.some((keyword) => keyword in value)
  );
}

/**
 * The JSON Schema for a tool's `inputSchema`: a Standard Schema's converted
 * schema, or a raw JSON Schema object as given. `undefined` for anything else.
 */
export function getToolInputJsonSchema(inputSchema: unknown): Record<string, unknown> | undefined {
  if (isStandardSchema(inputSchema)) return getJsonSchemaSync(inputSchema);
  return isRawJsonSchema(inputSchema) ? inputSchema : undefined;
}

/** Targets asked of a Standard JSON Schema converter, in order of preference. */
const JSON_SCHEMA_TARGETS = ["draft-2020-12", "draft-07"] as const;

/**
 * Calls a schema's Standard JSON Schema converter (`~standard.jsonSchema.input`)
 * with a `target`, which the spec requires. A converter that does not support
 * draft 2020-12 throws, so draft-07 is tried next. Returns `undefined` when the
 * schema has no converter; the result may be a `Promise`.
 */
export function readJsonSchemaInput(
  schema: StandardSchemaV1 | undefined,
  options?: Record<string, unknown>,
): unknown {
  const converter = schema?.["~standard"].jsonSchema;
  if (typeof converter?.input !== "function") {
    return undefined;
  }
  if (options !== undefined) {
    return converter.input(options);
  }
  const input = converter.input.bind(converter);
  const attempt = (index: number): unknown => {
    const target = JSON_SCHEMA_TARGETS[index];
    const next = index + 1 < JSON_SCHEMA_TARGETS.length;
    let result: unknown;
    try {
      result = input({ target });
    } catch (error) {
      if (next) return attempt(index + 1);
      throw error;
    }
    // An async converter rejects instead of throwing; try the next target then too.
    return result instanceof Promise && next ? result.catch(() => attempt(index + 1)) : result;
  };
  return attempt(0);
}

/**
 * Pulls the JSON Schema off a {@link StandardSchemaV1} via its optional
 * `~standard.jsonSchema.input()` extension (implemented by e.g. Zod v4's
 * `z.toJSONSchema`), awaiting it when the producer is async. Returns
 * `undefined` when the schema doesn't expose the extension. Use this to build
 * a provider request's `response_format`/tool `parameters` from a schema.
 */
export async function getJsonSchema(
  schema?: StandardSchemaV1,
): Promise<Record<string, unknown> | undefined> {
  const result = readJsonSchemaInput(schema);
  const resolved = result instanceof Promise ? await result : result;
  return resolved as Record<string, unknown> | undefined;
}

/**
 * Synchronous variant of {@link getJsonSchema}, for call sites that can't
 * await (building tool/event descriptors inline). An async JSON Schema
 * producer is treated as absent (returns `undefined`) — in practice Zod's
 * `z.toJSONSchema` resolves synchronously.
 */
export function getJsonSchemaSync(schema?: StandardSchemaV1): Record<string, unknown> | undefined {
  const result = readJsonSchemaInput(schema);
  return result instanceof Promise ? undefined : (result as Record<string, unknown> | undefined);
}

/**
 * Validates `value` against a {@link StandardSchemaV1}, synchronously.
 * Throws if the schema's `validate` returns a `Promise` (async validation is
 * not supported anywhere in this library) or if validation reports issues —
 * in which case the thrown `Error.message` joins every issue message with
 * `', '`.
 */
export function validateSchemaSync<T>(schema: StandardSchemaV1<T>, value: unknown): T {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) {
    throw new Error("Async schema validation is not supported.");
  }

  if (result.issues) {
    throw new Error(result.issues.map((issue: { message: string }) => issue.message).join(", "));
  }

  return result.value as T;
}
