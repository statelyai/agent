import { createAsyncLogic, type AnyActorLogic, type AsyncActorLogic } from "xstate";
import type { AgentRequestOptions } from "../events.js";
export type AgentExecutionOptions = Pick<AgentRequestOptions, "schemas" | "actors"> & {
  models?: object;
};
/**
 * Registered execution options, keyed on BOTH the machine object and its root
 * `config` object. `config` is shared by reference across `machine.provide(...)`
 * (unlike the machine itself), so the `config` key is what lets a machine
 * rebound by `createAgentRuntime` — or by any host `.provide(...)` — still resolve the
 * schemas/actors `setupAgent` registered. Always write through
 * {@link setAgentExecutionOptions} and read through
 * {@link getAgentExecutionOptions}.
 */
export const agentExecutionOptions: WeakMap<object, AgentExecutionOptions> = sharedRegistry(
  "executionOptions",
  () => new WeakMap(),
);

/**
 * One registry per process, not per module copy. An app can load this package
 * twice (its CommonJS and ESM builds, or two bundles), and a machine built with
 * one copy must still resolve its schemas and actors in the other; with
 * module-local maps the second copy would skip payload validation silently.
 * The key carries a format version so an incompatible future copy does not
 * read entries it cannot understand.
 */
function sharedRegistry<T extends object>(name: string, create: () => T): T {
  const key = Symbol.for(`@statelyai/agent/registry/v1/${name}`);
  const holder = globalThis as unknown as Record<symbol, T | undefined>;
  return (holder[key] ??= create());
}

/** The root `config` object a machine shares with every `.provide(...)` of itself. */
function machineConfigKey(machine: unknown): object | undefined {
  const config = (machine as { config?: unknown } | undefined)?.config;
  return config && typeof config === "object" ? (config as object) : undefined;
}

/** Registers `options` for `machine` and for every `.provide(...)` of it. */
export function setAgentExecutionOptions(machine: unknown, options: AgentExecutionOptions): void {
  if (!machine || typeof machine !== "object") return;
  agentExecutionOptions.set(machine, options);
  const config = machineConfigKey(machine);
  if (config) agentExecutionOptions.set(config, options);
}

/**
 * Reads the options registered for `machine`, falling back to the root `config`
 * key so a `.provide(...)`-rebound machine (e.g. the one behind a `runToQuiescence`
 * result snapshot) resolves the same pack.
 */
export function getAgentExecutionOptions(machine: unknown): AgentExecutionOptions | undefined {
  if (!machine || typeof machine !== "object") return undefined;
  const direct = agentExecutionOptions.get(machine);
  if (direct) return direct;
  const config = machineConfigKey(machine);
  return config ? agentExecutionOptions.get(config) : undefined;
}

/**
 * The schemas to validate `machine`'s payloads with: the registered ones, or
 * for a machine `setupAgent` did not build, the event schemas XState's own
 * `setup({ schemas })` put on it.
 */
export function getValidationSchemas(machine: unknown): AgentExecutionOptions["schemas"] {
  const registered = getAgentExecutionOptions(machine)?.schemas;
  if (registered) return registered;
  const own = (machine as { schemas?: { events?: unknown } } | undefined)?.schemas?.events;
  return own && typeof own === "object"
    ? { events: own as NonNullable<AgentExecutionOptions["schemas"]>["events"] }
    : undefined;
}

// Actor logic objects that are unbound placeholders (no host execution) and
// carry no `kind` marker of their own — workflow-config actor stubs. createAgentRuntime's bind-time walk (§3.2) checks membership here to
// fail fast on invokes that reach one of these unimplemented.
export const unboundPlaceholderLogics: WeakSet<object> = sharedRegistry(
  "unboundPlaceholderLogics",
  () => new WeakSet(),
);
/** Text/decision logics created WITH their own executor (withExecutor or the
 * factory's second arg) — these are runnable as-is, so the runtime's bind check
 * must not reject them as direct-object invoke srcs. */
export const executorBoundLogics: WeakSet<object> = sharedRegistry(
  "executorBoundLogics",
  () => new WeakSet(),
);

export function missingActor(src: string): AsyncActorLogic<unknown, unknown> {
  const logic = createAsyncLogic<unknown, unknown>({
    run: async () => {
      throw new Error(
        `'${src}' has no host execution. Provide an implementation with ` +
          `machine.provide({ actors: { '${src}': ... } }).`,
      );
    },
  });
  unboundPlaceholderLogics.add(logic);
  return logic;
}

export function isUnboundPlaceholder(logic: unknown): boolean {
  return !!logic && typeof logic === "object" && unboundPlaceholderLogics.has(logic as object);
}

export function getRegisteredAgentExecutionOptions(
  machine: AnyActorLogic,
  options?: Partial<AgentExecutionOptions>,
): AgentExecutionOptions {
  const registered = getAgentExecutionOptions(machine);
  const schemas = getValidationSchemas(machine);
  return {
    ...registered,
    ...(schemas ? { schemas } : {}),
    ...options,
  };
}
