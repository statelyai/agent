/**
 * Whether `process.env.NODE_ENV` is `"production"`. Bundlers replace the
 * expression at build time; a runtime with no `process` global (a browser, an
 * edge runtime without Node compatibility) throws reading it, which counts as
 * not production.
 */
export function isProductionEnv(): boolean {
  try {
    return process.env.NODE_ENV === "production";
  } catch {
    return false;
  }
}
