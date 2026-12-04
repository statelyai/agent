// A host with `exactOptionalPropertyTypes` forwarding values it may not have
// must not need to branch on each one before passing it to the options.
import OpenAI from "openai";
import { z } from "zod";
import { createAgentRuntime, runAgent, setupAgent } from "@statelyai/agent";
import { createAiSdkExecutors } from "@statelyai/agent/ai-sdk";
import { createOpenAiExecutors } from "@statelyai/agent/openai";
import { createTanStackAiExecutors } from "@statelyai/agent/tanstack-ai";

const machine = setupAgent({ context: z.object({}) }).createMachine({ context: {} });

export async function forward(
  signal: AbortSignal | undefined,
  threadId: string | undefined,
  decideMode: "object" | "tool" | undefined,
  maxModelCalls: number | undefined,
) {
  const executors = createOpenAiExecutors({
    client: new OpenAI({ apiKey: "x" }),
    decideMode,
    api: undefined,
    settings: undefined,
  });
  createAiSdkExecutors({ models: {}, decideMode, settings: undefined });
  createTanStackAiExecutors({ models: {}, decideMode, settings: undefined });
  createAgentRuntime(machine, { executors, signal, threadId, maxModelCalls, inspect: undefined });
  await runAgent(machine, {
    executors,
    signal,
    threadId,
    onIdle: undefined,
    abortWith: undefined,
    on: undefined,
  });
}
