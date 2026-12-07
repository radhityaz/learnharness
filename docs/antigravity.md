# Antigravity

LearnHarness can use an externally installed **Antigravity CLI** (`agy`) as a model provider. Unlike the other providers, agy is not called as a model: it runs **its own agent loop** over the Agent Client Protocol (ACP), and LearnHarness supplies the interface and its teaching tools over MCP. The agy account owns authentication, model access, quota, and billing.

A [tutorial video](media/antigravity-demo.mp4) walks through setup, a lesson, steering, a server restart, and moving a chat to another model.

## Set up

1. Install Antigravity and sign in to it once in a terminal, outside LearnHarness, on **the machine running the LearnHarness server**, under its OS user.
2. Make `agy` discoverable. LearnHarness looks in the server's `PATH`, then in the installer's default location: `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, `~/.local/bin/agy` elsewhere. It is spawned without a shell, so only a real executable counts.
3. Enable **Settings → Providers → External CLI → Antigravity**. This app-wide switch is **off by default**.
4. Use **Refresh models** to read the model list from agy. The status line shows `Installed · N models` once it has been read.
5. Pick the **New chats** model and thinking level. While Antigravity is on, new chats start on it; unset uses the Strong model.
6. Optionally pick the model for **Side questions in Antigravity chats**. agy cannot answer side questions; unset uses the Cheap model.

The status check covers installation only, not sign-in, model access, or quota. Turning the switch off returns new chats to the Strong model.

## How a chat runs

Each Antigravity chat has **one agy session**. LearnHarness's base prompt is appended when the session is created. After that, LearnHarness sends only the new learner message, plus a short `[LearnHarness]` brief when the lesson phase changes. It **never replays history** into agy; agy keeps its own conversation.

- **Tools.** agy reaches LearnHarness's tools for the current phase through an MCP server bound to `127.0.0.1` and protected by a per-start bearer token. Permission requests are allowed only for those tools. agy's built-in tools (files, shell, web) are refused.
- **Questions.** When agy poses a question to the learner, the turn ends. The answer arrives as the next message, as it does with other models.
- **Steering.** A steer sent during a turn cancels agy's running prompt and sends again with the steer. If a question was already posed, the turn still ends and the steer waits for the next one.
- **Retry.** Retry sends a `[LearnHarness]` note asking agy to answer again. It does not rewind agy's session.
- **Compaction.** agy compacts its own context. LearnHarness compaction is off for these chats, so the LearnHarness record stays whole.

## Model rules

- Antigravity models run **only the conversation** of a chat. They cannot fill a model slot or a role; settings refuse them there.
- A chat can move to Antigravity **only from the start of a new chat**, before another model has answered. Otherwise the chat reports `Antigravity can only be used from the start of a new chat.`
- A chat can **leave** Antigravity for another model at any time. It continues from the LearnHarness record, and its agy session and session folder are deleted.
- Side questions use a separate, non-agy model (see setup step 6).
- Plugins cannot use Antigravity models.

## Restarts and idle

An agy process stops after **10 minutes** idle. The next turn starts a new process and resumes the same session with `session/load`, agy's own persistence. The same applies after a LearnHarness server restart: the endpoint and token change, the MCP config is rewritten, and the session is resumed, not replayed.

## Data on disk

Each Antigravity chat has a folder `data/antigravity/<chatId>/` holding agy's own conversation store, logs, a `workspace/` working directory, and `config/mcp_config.json` with the loopback MCP URL and its bearer token. `data/antigravity/_catalog/` caches the model list.

A chat's folder is deleted when the chat is deleted or leaves Antigravity. At server start, LearnHarness also removes folders whose chat is gone or no longer on Antigravity; `_catalog` is kept.

## Terms of service

LearnHarness drives agy only through its documented ACP interface. It does not extract agy's credentials, call agy's backend directly, or use agy as a raw model proxy for other providers. Use under your Antigravity account remains subject to that account's terms, and you are responsible for following them. These design boundaries are **not legal advice or a provider-policy certification**.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `agy` not found | Install agy, or put it in the server's `PATH` / the installer's default location; desktop launch environments may differ from terminals. |
| `Status could not be checked` | Press **Refresh models**. If it persists, run `agy` in a terminal under the server's OS user. |
| `Installed · models not read yet` or a model is missing | Press **Refresh models**; check the account's model access in agy itself. |
| `Antigravity can only be used from the start of a new chat.` | Expected: start a new chat on an Antigravity model. |
| Frequent "Retrying" during tool calls | agy's model sent arguments that failed tool schema validation; agy retries on its own. |
| A turn starts a new agy process | Expected after the idle stop, a server restart, or a phase change with a different tool set. |

## Maintainer entry points

[`src/agent/antigravity/`](../src/agent/antigravity/) contains the ACP client (`acp-client.ts`), binary discovery (`binary.ts`), per-chat processes and folders (`sessions.ts`), the MCP server and permission rule (`mcp-server.ts`), the turn engine (`agy-agent.ts`), stream adaptation (`delta.ts`), prompts (`prompt.ts`), the provider and catalog (`provider.ts`, `catalog.ts`), and constants. The server wiring is [`server/antigravity-runtime.ts`](../src/server/antigravity-runtime.ts); settings are in [`server/antigravity-config.ts`](../src/server/antigravity-config.ts).

The `tests/antigravity-*.test.*` suites use synthetic agy processes and MCP requests. They cover the adapter contract, not live account eligibility, billing, or lesson quality.
