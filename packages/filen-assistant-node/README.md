# @filen/assistant-node

The assistant's `AssistantModel` requests (`@filen/shared/assistant`) over [node-llama-cpp](https://github.com/withcatai/node-llama-cpp), for Node runtimes. The desktop app's native engine (`packages/filen-desktop/src/assistant`) runs it in its "Filen Assistant" utility process, and the eval harness (`packages/filen-assistant-eval`) measures it, so the eval grades the mapping the app ships.

`LlamaSlotModel` keeps one context sequence per request kind (router, main loop, extraction), so no kind pushes another's cached prompt out. `slotSequences` creates them from a context, with the number of state copies each keeps: Qwen3.5 resumes a cached prompt only from a stored copy, so everything up to the reply is read first, in batches a stop can come between, and a copy is stored after each part later prompts repeat: the system prompt with the tools and, in the main loop, all of it. It maps the loop's engine-neutral messages to node-llama-cpp's chat history (`toHistory`), opens a required call with the template's call opener, hands calls back as text when none may be made, hands over a call cut off at the token limit with the arguments written so far, and streams the text and each call's name as soon as they are known. Qwen3.5 runs in non-thinking mode (`qwen35ChatWrapper`); a caller may pass its own chat wrapper.

Node only: never import it from the web app or `@filen/shared`. The desktop app bundles it into its engine together with node-llama-cpp.

## Commands

| Command              | What it does                                              |
| -------------------- | --------------------------------------------------------- |
| `pnpm run lint`      | oxlint, then an oxfmt format check                        |
| `pnpm run format`    | Format the package with oxfmt                             |
| `pnpm run typecheck` | `tsc -p tsconfig.json`                                    |
| `pnpm test`          | vitest (`src/tests`): mapping, prompt reuse, no model     |
