/**
 * `describeMachine`: renders a machine as plain text a model can read, or as
 * a Mermaid diagram. It parses transition functions with `acorn`, so it lives
 * on its own subpath and stays out of the main entry's bundle.
 *
 * @module
 */
export { describeMachine } from "../describe-machine.js";
export type { DescribeMachineOptions } from "../describe-machine.js";
