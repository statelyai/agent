import { describe, expect, test } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { createAiSdkExecutors } from "./ai-sdk/index.js";
import { toOpenAiTools } from "./openai/mappers.js";
import { toTanStackAiTools } from "./tanstack-ai/mappers.js";
import { isRawJsonSchema } from "./utils.js";

// The shape an MCP server lists for a tool's input.
const mcpInputSchema = {
  type: "object",
  properties: { orderId: { type: "string" } },
  required: ["orderId"],
};

describe("a raw JSON Schema tool inputSchema (MCP)", () => {
  test("is recognized, and SDK schema objects are not", () => {
    expect(isRawJsonSchema(mcpInputSchema)).toBe(true);
    expect(isRawJsonSchema({ jsonSchema: mcpInputSchema, validate: () => ({}) })).toBe(false);
    expect(isRawJsonSchema({ "~standard": {}, type: "object" })).toBe(false);
    expect(isRawJsonSchema({ description: "not a schema" })).toBe(false);
    expect(
      isRawJsonSchema({ required: ["orderId"], additionalProperties: { type: "string" } }),
    ).toBe(true);
  });

  test("reaches the model through the AI SDK adapter", async () => {
    let sentTools: unknown;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        sentTools = options.tools;
        return {
          content: [{ type: "text", text: "ok" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });
    const { generateText } = createAiSdkExecutors({ models: { m: model } });

    const result = await generateText({
      model: "m",
      prompt: "look up the order",
      tools: {
        lookupOrder: {
          description: "Look up an order",
          inputSchema: mcpInputSchema,
          execute: async () => "found",
        },
      },
    });

    expect(result.result).toBe("ok");
    expect(sentTools).toEqual([
      expect.objectContaining({ name: "lookupOrder", inputSchema: mcpInputSchema }),
    ]);
  });

  test("is the OpenAI function parameters", () => {
    const [tool] = toOpenAiTools({ lookupOrder: { inputSchema: mcpInputSchema } });
    expect(tool).toMatchObject({ type: "function", parameters: mcpInputSchema });
  });

  test("is the TanStack AI tool inputSchema", () => {
    const [tool] = toTanStackAiTools({ lookupOrder: { inputSchema: mcpInputSchema } });
    expect(tool?.inputSchema).toEqual(mcpInputSchema);
  });
});
