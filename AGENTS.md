# @statelyai/agent

State machines for LLM agents, built on XState v6. The default branch is `next`.

Read "Core criteria" in `CONTRIBUTING.md` before changing the public API.

## Commands

```sh
pnpm install
pnpm vitest run <file>   # tests for what you changed, except in demo/
pnpm --dir demo test     # tests for changes in demo/
pnpm check               # types, lint, format, unused code
pnpm docs:check          # typechecks the code blocks in the docs
pnpm test:ci             # the full test suite, slow
pnpm changeset           # required for changes that users notice
```

`pnpm test:live` calls real models and costs money. Run it only when asked.

## Where things live

- `src/`: the library.
- `docs/`: the guides, published at stately.ai/docs. `docs/meta.json` sets their order.
- `llms.txt`: the docs index that ships with the package.
- `examples/<name>/index.ts`: one flat directory per example. An example imports only files in its own directory and other examples' exports. Tests also share the model doubles `examples/mock-model.ts` and `examples/mock-judge.ts`.

## Rules

- XState v6 syntax differs from v5. Check it against the installed `xstate` types, not from memory.
- A public API change also updates `readme.md`, the pages in `docs/` that mention it, and the examples that use it.
- When you add, rename or remove a docs page, update `docs/meta.json` and `llms.txt`.
- `ts` code blocks in the docs are typechecked. Use `ts no-check` only for fragments that cannot compile.
- Skills for this package live in statelyai/skills, under `plugins/stately-agent/`.
