import { describe, expect, test, vi } from "vitest";
import { setup } from "xstate";
import { z } from "zod";

describe("the execution-options registry", () => {
  test("two copies of the package share one registry", async () => {
    // A CommonJS and an ESM build loaded side by side are two module copies.
    const first = await import("../index.js");
    vi.resetModules();
    const second = await import("../index.js");
    expect(second.setupAgent).not.toBe(first.setupAgent);

    const machine = first
      .setupAgent({
        context: z.object({}),
        events: { DECIDE: z.object({ decision: z.enum(["approve", "deny"]) }) },
      })
      .createMachine({ context: {}, on: { DECIDE: () => ({}) } });

    expect(() => second.parseAgentEvent(machine, { type: "DECIDE", decision: "maybe" })).toThrow();
    expect(second.parseAgentEvent(machine, { type: "DECIDE", decision: "deny" })).toEqual({
      type: "DECIDE",
      decision: "deny",
    });
  });

  test("a machine built with XState's own setup validates against its event schemas", async () => {
    const { parseAgentEvent } = await import("../index.js");
    const machine = setup({
      schemas: {
        context: z.object({}),
        events: { DECIDE: z.object({ decision: z.enum(["approve", "deny"]) }) },
      },
    }).createMachine({ context: {}, on: { DECIDE: () => ({}) } });

    expect(() => parseAgentEvent(machine, { type: "DECIDE" })).toThrow();
    expect(parseAgentEvent(machine, { type: "DECIDE", decision: "approve" })).toEqual({
      type: "DECIDE",
      decision: "approve",
    });
  });
});

describe("getAgentSchemas on a plain XState machine", () => {
  test("stays undefined, so hosts can read the machine's own schemas", async () => {
    const { getAgentSchemas } = await import("../index.js");
    const machine = setup({
      schemas: { context: z.object({}), events: { GO: z.object({}) } },
    }).createMachine({ context: {}, on: { GO: () => ({}) } });
    expect(getAgentSchemas(machine)).toBeUndefined();
  });
});
