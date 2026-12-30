# @vibecontrols/vibe-plugin-ai-cursor

<!-- VIBECONTROLS_OSS_BODY_START -->

> Cursor CLI + SDK — bring your Cursor experience into the agent.

## Install

```bash
vibe plugin install @vibecontrols/vibe-plugin-ai-cursor
```

Or install the npm package directly into an existing project that hosts the VibeControls agent:

```bash
bun add @vibecontrols/vibe-plugin-ai-cursor
# or
npm install @vibecontrols/vibe-plugin-ai-cursor
```

## How it works

AI **providers** implement the `AIProvider` contract from `@vibecontrols/vibe-plugin-ai` (meta). Once installed and registered, the agent can route prompts, hooks and MCP requests through this provider alongside any others you have configured. The meta plugin handles fan-out, provider selection and capability negotiation.

This package is a **provider** registered against the `@vibecontrols/vibe-plugin-ai` meta plugin. Install the meta plugin first; this provider plugs into it.

## Configure

| Mode                            | When it is used                         | What you need                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SDK (default when a key is set) | `CURSOR_API_KEY` is set                 | A Cursor API key, stored in the agent config (`CURSOR_API_KEY`) or the environment. The plugin runs a local Cursor agent through `@cursor/sdk` in the session's working directory.                                                                                                                                          |
| CLI                             | No key, but the Cursor CLI is installed | The Cursor CLI (`agent`, installed together with its legacy name `cursor-agent`, which the plugin calls). The prerequisite route installs it with the official installer: `curl https://cursor.com/install -fsS \| bash` on macOS and Linux, `irm 'https://cursor.com/install?win32=true' \| iex` in PowerShell on Windows. |

Each agent profile keeps its own key, sessions and settings. In CLI mode the profile's key is passed to the CLI in its environment (`CURSOR_API_KEY`), never on the command line. Full-auto sessions add `--force`.

A session without a chosen model uses Cursor's `default` model (the account's default); the older `auto` id is treated the same way. On a paid Cursor plan the model picker lists the account's own models (cached for an hour); on a free plan, where Cursor refuses the model list and runs only its default model from a local agent, the picker offers just `default`. Without a key, or when the list call fails for another reason, it shows a short built-in list. When Cursor refuses a run (for example a model the plan does not include), the prompt fails with Cursor's reason and what to pick instead, rather than an empty answer.

Docs: Cursor CLI <https://cursor.com/cli>, TypeScript SDK <https://cursor.com/docs/api/sdk/typescript>.

## Live replies in CLI mode

In CLI mode a streamed reply is read from `cursor-agent --print --output-format stream-json --stream-partial-output`, so the chat shows the text while Cursor writes it. The pieces add up to the reply the CLI reports at the end. A `cursor-agent` that does not know these options answers in one piece, as before; update it with `cursor-agent update`.

## Privacy of prompts in CLI mode

In CLI mode the plugin hands the prompt, including the conversation context from the second message on, to `cursor-agent --print` on standard input. It never puts the prompt on the command line, so other users of the same machine cannot read it in the process list (`ps`, `/proc/<pid>/cmdline`). `cursor-agent` reads the prompt from standard input when it gets no prompt argument; this was checked with `cursor-agent` 2026.09.18. Update an older `cursor-agent` with `cursor-agent update` if it answers with an empty prompt.

## Upstream

- **Cursor Agent** — <https://cursor.com/>

## More

- npm: <https://www.npmjs.com/package/@vibecontrols/vibe-plugin-ai-cursor>
- Source: <https://github.com/BurdenOff/vibe-plugin-ai-cursor>
- Plugin contract / SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- Plugin catalogue: <https://vibecontrols.com/plugins/ai-cursor>

<!-- VIBECONTROLS_OSS_BODY_END -->

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## Credits

This plugin builds on the following upstream open-source projects. All trademarks and copyrights remain with their respective owners.

- **Cursor Agent** — <https://cursor.com/>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
