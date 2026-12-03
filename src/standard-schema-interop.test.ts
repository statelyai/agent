import { describe, expect, test } from "vitest";
import type { StandardSchemaV1 } from "./types.js";
import { getJsonSchemaSync, getJsonSchema } from "./utils.js";
import { createTextLogic, getAgentOutputMode, providerOutputSchema } from "./text-logic.js";
import { parseAgentEvent } from "./events.js";
import { setupAgent } from "./setup-agent.js";
import { canReach } from "./testing/index.js";

// A Standard Schema whose JSON Schema converter follows the spec strictly:
// `input` requires `{ target }` and throws for a target it does not support,
// as valibot's `toStandardJsonSchema` and ArkType do.
function strictSchema<T>(
  json: Record<string, unknown>,
  check: (value: unknown) => value is T,
  targets: string[] = ["draft-2020-12", "draft-07"],
): StandardSchemaV1<T> {
  return {
    "~standard": {
      version: 1,
      vendor: "strict-test",
      validate: (value: unknown) =>
        check(value) ? { value } : { issues: [{ message: "invalid value" }] },
      jsonSchema: {
        input: (options: { target: string }) => {
          if (!targets.includes(options.target)) {
            throw new Error(`Unsupported target: ${options.target}`);
          }
          return json;
        },
      },
    },
  };
}

// A callable schema, the shape ArkType types have.
function callableSchema<T>(
  check: (value: unknown) => value is T,
  json: Record<string, unknown>,
): StandardSchemaV1<T> {
  const fn = (value: unknown) => value;
  return Object.assign(fn, strictSchema(json, check)) as unknown as StandardSchemaV1<T>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isEmptyObject = (value: unknown): value is Record<string, never> => isObject(value);
const isDecision = (value: unknown): value is { decision: "approve" | "deny" } =>
  isObject(value) && (value.decision === "approve" || value.decision === "deny");
const contextSchema = strictSchema({ type: "object", properties: {} }, isEmptyObject);
const decisionJson = {
  type: "object",
  properties: { decision: { type: "string", enum: ["approve", "deny"] } },
  required: ["decision"],
};

describe("Standard JSON Schema converters that require a target", () => {
  test("getJsonSchemaSync and getJsonSchema pass a target", async () => {
    const schema = strictSchema(decisionJson, isDecision);
    expect(getJsonSchemaSync(schema)).toEqual(decisionJson);
    expect(await getJsonSchema(schema)).toEqual(decisionJson);
  });

  test("an async converter that rejects a target falls back to the next", async () => {
    const schema: StandardSchemaV1 = {
      "~standard": {
        version: 1,
        vendor: "async-test",
        validate: (value: unknown) => ({ value }),
        jsonSchema: {
          input: async (options: { target: string }) => {
            if (options.target !== "draft-07") throw new Error("unsupported");
            return decisionJson;
          },
        },
      },
    };
    expect(await getJsonSchema(schema)).toEqual(decisionJson);
  });

  test("a converter without draft 2020-12 falls back to draft-07", () => {
    const schema = strictSchema(decisionJson, isDecision, ["draft-07"]);
    expect(getJsonSchemaSync(schema)).toEqual(decisionJson);
  });

  test("an object output schema is structured, and the provider schema forwards the target", () => {
    const schema = strictSchema(decisionJson, isDecision);
    expect(getAgentOutputMode(schema)).toBe("structured");
    const wrapped = providerOutputSchema(schema);
    expect(getJsonSchemaSync(wrapped)).toMatchObject({
      type: "object",
      properties: { result: decisionJson },
    });
  });

  test("the provider schema falls back when asked for a draft the converter lacks", () => {
    const wrapped = providerOutputSchema(strictSchema(decisionJson, isDecision, ["draft-2020-12"]));
    const json = wrapped["~standard"].jsonSchema?.input?.({ target: "draft-07" });
    expect(json).toMatchObject({ properties: { result: decisionJson } });
  });

  test("canReach enumerates payloads from a strict converter", async () => {
    const machine = setupAgent({
      context: contextSchema,
      events: { DECIDE: strictSchema(decisionJson, isDecision) },
    }).createMachine({
      context: {},
      initial: "waiting",
      states: {
        waiting: {
          on: {
            DECIDE: ({ event }) =>
              event.decision === "approve" ? { target: "approved" } : { target: "denied" },
          },
        },
        approved: { type: "final" },
        denied: { type: "final" },
      },
    });
    const report = await canReach(machine, "approved");
    expect(report.reachable).toBe(true);
    expect(report.complete).toBe(true);
  });
});

describe("callable Standard Schemas (ArkType)", () => {
  const machine = setupAgent({
    context: contextSchema,
    events: {
      DECIDE: callableSchema(isDecision, decisionJson),
      PING: callableSchema(isEmptyObject, { type: "object", properties: {} }),
    },
  }).createMachine({
    context: {},
    initial: "waiting",
    states: {
      waiting: { on: { DECIDE: () => ({ target: "done" }), PING: () => ({}) } },
      done: { type: "final" },
    },
  });

  test("setupAgent accepts them", () => {
    expect(machine).toBeDefined();
  });

  test("they validate event payloads", () => {
    expect(parseAgentEvent(machine, { type: "DECIDE", decision: "approve" })).toEqual({
      type: "DECIDE",
      decision: "approve",
    });
    expect(() => parseAgentEvent(machine, { type: "DECIDE", decision: "maybe" })).toThrow(
      /invalid value/,
    );
  });
});

describe("an output schema whose converter throws", () => {
  test("keeps the validation error", async () => {
    const throwing: StandardSchemaV1<{ decision: string }> = {
      "~standard": {
        version: 1,
        vendor: "throwing",
        validate: (value: unknown) =>
          isDecision(value) ? { value } : { issues: [{ message: "Expected Object" }] },
        jsonSchema: {
          input: () => {
            throw new Error("cannot represent");
          },
        },
      },
    };
    const logic = createTextLogic({ model: "m", prompt: "decide", schemas: { output: throwing } });
    await expect(
      logic.execute(undefined, { generateText: async () => ({ result: "approve" }) }),
    ).rejects.toThrow(/^Expected Object$/);
  });
});

describe("an object output schema with no JSON Schema converter", () => {
  test("the validation error says why the request ran as text", async () => {
    const objectOnly: StandardSchemaV1<{ decision: string }> = {
      "~standard": {
        version: 1,
        vendor: "no-json-schema",
        validate: (value: unknown) =>
          isDecision(value) ? { value } : { issues: [{ message: "Expected Object" }] },
      },
    };
    expect(getAgentOutputMode(objectOnly)).toBe("text");
    const logic = createTextLogic({
      model: "m",
      prompt: "decide",
      schemas: { output: objectOnly },
    });
    await expect(
      logic.execute(undefined, { generateText: async () => ({ result: "approve" }) }),
    ).rejects.toThrow(/Expected Object\. The output schema exposes no JSON Schema/);
  });
});
