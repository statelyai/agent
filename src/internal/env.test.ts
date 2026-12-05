import { afterEach, describe, expect, test, vi } from "vitest";
import { isProductionEnv } from "./env.js";

describe("isProductionEnv", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  test("reads NODE_ENV", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(isProductionEnv()).toBe(true);
    vi.stubEnv("NODE_ENV", "development");
    expect(isProductionEnv()).toBe(false);
  });

  test("a runtime with no process global is not production, and does not throw", () => {
    vi.stubGlobal("process", undefined);
    expect(isProductionEnv()).toBe(false);
  });
});
