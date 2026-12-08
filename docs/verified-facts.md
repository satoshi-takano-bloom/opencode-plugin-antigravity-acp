# Verified facts about `agy` and OpenCode

What was checked by running the real binaries, with the version and date of each check. Recheck a fact before
relying on it after an upgrade; the `aisdk` hooks are not in OpenCode's public plugin docs. How to check without
spending quota: `node scripts/smoke-agy.ts --session` for `agy`, and the built plugin in `opencode run --standalone`
against `tests/fixtures/fake-agy.ts` for OpenCode (see "Testing against OpenCode" below). A check with the real model
costs about 20k tokens of `gemini-4-neon` per turn.

## `agy acp`

### Protocol, sessions and models

- ACP protocol version 1; `agentInfo.name` is `Antigravity ACP Server` (1.5.16, 2026-11-24).
- Capabilities: `loadSession`; sessions `resume`, `close`, `load`, `list`, `additionalDirectories`; prompts with images
  and embedded context, no audio; `_meta.antigravity.systemPrompt.append`. No MCP http/sse unless
  `--process-per-session` (1.5.16). 1.5.25 adds `autoReview` to `agentCapabilities._meta.antigravity`.
- `session/new` returns config options `model`, `thought_level` (`low`, `medium`, `high`, `xhigh`) and `mode`
  (`default`, `accept-edits`, `auto`, `plan`) (1.5.16). Models offered to this client in 1.5.20 and 1.5.25:
  `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, three `gemini-pro-orchestrator*`, `claude-opus-5-5` and
  `claude-sonnet-5-5` (GPT-OSS, offered in 1.5.16, is gone). 1.3.0 offered Claude only to clients whose
  `clientInfo.name` was on an allowlist (Zed, Xcode, JetBrains; antigravity-cli issue #1318).
- `thought_level` is model-specific (1.5.25, 2026-12-08): `gemini-4-neon` and `gemini-4-hydrogen` offer `low`, `medium`,
  `high` and `xhigh`; `gemini-4-carbon`, `claude-opus-5-5` and `claude-sonnet-5-5` offer `low`, `medium` and `high`;
  the three `gemini-pro-orchestrator*` models omit `thought_level` completely, and sending `session/set_config_option`
  for `thought_level` while one is active rejects with `-32602` (`Thinking level "…" is not offered for model …`). Both
  `session/set_config_option` (`model`) and `session/resume` return only the active model's current options.
- `session/new` also returns the plan in `_meta.antigravity.tier` (`{ name, id, upgradeUri }`), and each session sends
  `usage_update` with `used` and the context window `size` (1,048,576). Nothing in ACP reports remaining quota.
- Sessions persist on disk: a new `agy` process lists them (`session/list` by `cwd`) and reopens them with
  `session/resume`.

### Turns, usage and compaction

- `session/prompt` answers with `usage` (unstable in ACP, missing from the SDK's stable types): per-turn counts where
  `inputTokens` excludes `cachedReadTokens`, `outputTokens` includes `thoughtTokens`, and on a single-step turn
  `totalTokens` equals the turn's last `usage_update.used`. On multi-step turns (with tool calls), `usage` sums every
  internal model call and can exceed the context window, while `usage_update.used` tracks the actual context occupancy.
  The `usage_update` arrives before the response. Resuming a session sends none.
- `agy` compacts a session on its own at a server-chosen threshold: about 512k tokens on 1M models (1.5.25 and
  1.5.26, 2026-12-08: of 15 `CHECKPOINT` steps in session transcripts, 11 ran at 512k to 519k of input plus cache
  read). The context after one is 20k to 35k, and `usage_update.used` follows it. A leading `/compact` prompt over
  ACP runs the compaction: the turn ends `end_turn` with no text.
- `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`700000`, `800K`, `80%`) shows in the TUI's `/context` (`Auto-compact at 400.0k
  tokens (overridden by AGY_CLI_AUTO_COMPACT_OVERRIDE=400K)`; `Auto-compact at server default` without it) but did
  **not** move the threshold over ACP (1.5.26, 2026-12-08, `gemini-pro-orchestrator-neon`): with `60K`, `150K` and
  `400K`, sessions grew to 93k, 377k and 497k of context with no checkpoint. `/context` is not among the commands
  `agy` announces over ACP.
- A prompt whose text starts with one of the commands `agy` announces (`available_commands_update`, right after
  `session/new`: its own and the user's skills) runs that command. OpenCode passes `/schedule …` and the like through
  as plain text.
- Files in the prompt: text resources and images are read; a `resource` with a `blob` (a PDF) is ignored. A
  `resource_link` to a `file://` path is read with `agy`'s `read` tool, also outside the workspace and without a
  permission request.

### The process

- Closing `agy acp` leaves no child process behind (checked with an open session and after turns).
- Each `agy` process listens on two loopback ports of its own (one HTTPS, one HTTP) and starts the MCP servers of the
  user's Antigravity configuration as children; that is the weight of each process, not the plugin.

## MCP servers in `agy` (1.5.20, 2026-12-01, unless noted)

Checked with a dependency-free stdio MCP server whose one tool answers after a set delay, one turn per check, model
`gemini-4-neon`.

- A stdio server in `session/new` `mcpServers` is started per session (`initialize`, `tools/list`) and gets `SIGTERM`
  on `session/close`. The model sees each tool directly as `mcp_<server>_<tool>`.
- 1.5.26 (2026-12-08, `gemini-pro-orchestrator-neon`): the model reaches a `session/new` server's tool through the
  generic `call_mcp_tool` instead, after reading the tool's schema from
  `~/.gemini/antigravity-cli/mcp/<server>/<tool>.json`. The permission request's `toolCall`, the `tool_call` and
  every `tool_call_update` carry `name: call_mcp_tool`, `kind: execute`, the title `MCP Tool <tool>` and `rawInput`
  `{ ServerName, ToolName, Arguments }`, from the first `tool_call` on; `ServerName` is `opencode`, or
  `opencode_<8hex>` when sessions share the process. The call stays `in_progress` until the server answers. The
  server gets a `server/discover` request before `initialize`.
- Before each `tools/call`, `agy` sends `session/request_permission` (`allow` / `deny`) for the call, and reports it as
  a `tool_call` (`kind: other`) whose `rawInput` adds a `toolSummary` that the MCP arguments do not carry.
- Each `tools/call` carries `_meta` with `antigravity.google/conversation_id` (the ACP session ID),
  `antigravity.google/root_conversation_id`, `antigravity.google/artifacts_dir` and a `progressToken`.
- Every MCP tool call is cut after **3 minutes**: the call fails with `MCP tool call to server "<name>" timed out after
  3m0s: context deadline exceeded`, the server gets `notifications/cancelled` (`requestId`), and the turn goes on
  (`end_turn`, the model reports the error). `notifications/progress` every 30 s does not reset it, and `agy` does not
  relay progress over ACP. `_meta.timeoutSeconds` on an ACP `mcpServers` entry is ignored, and so is an entry of the
  same name in `mcp_config.json` that holds only `timeoutSeconds` (no `command`): the ACP server still stops at 3
  minutes.
- `session/cancel` during a call ends the turn `cancelled`, marks the call `failed` and sends the server
  `notifications/cancelled` (`reason: "context canceled"`) at once.
- Servers in the user's `~/.gemini/config/mcp_config.json` (`{ "mcpServers": { "<name>": { "command", "args", "env",
  "timeoutSeconds" } } }`) start in **every** `agy` process. `timeoutSeconds` bounds their tool calls (`10` cut a 30 s
  call at 10 s), and `-1` removes the bound (a 240 s call completed). Unless marked `tools.eager`, the model reaches
  them through the generic `call_mcp_tool` (`ServerName`, `ToolName`, `Arguments`, `kind: execute`). Only the user
  edits that file: the plugin must not write it.

### What reaches the model

- The model never sees a server's `instructions` (checked 2026-12-03 in the `initialize` result and in the
  `server/discover` result).
- `session/new` `_meta.antigravity.systemPrompt.append` (`agentCapabilities._meta.antigravity.systemPrompt.append` is
  `true`) reaches the model at the end of its system prompt, after `</user_information>`. The session keeps it: a new
  `agy` process that resumes the session (`session/resume` without `_meta`) still shows it to the model. Sending it
  again in `session/resume` `_meta` **adds** to it (the model saw both texts), so send it only in `session/new`.
- No length limit showed up for either channel (1.5.25, 2026-12-05, one turn): an append of 19,982 characters and an
  MCP tool description of 7,966 characters reached the model whole (it reported code words placed at the start, the
  middle and the end of each; 18,770 input tokens for the turn). `CATALOG_LIMIT` is the plugin's own budget.
- The mixed mode end to end (1.5.25 with the built plugin in OpenCode 2.4.5, 2026-12-05, one turn): asked without
  hints, the model listed the 11 Code Mode groups exactly as `execute`'s description names them, said to find unlisted
  tools with `await search("<words>")`, and called `tools.opencode.worktree_list({})` through `mcp_opencode_execute`
  with the right path (the result came back).

## OpenCode (2.4.1 on 2026-11-24, unless noted)

### The provider and `doStream`

- A provider whose `package` starts with `aisdk:` goes through the AI SDK route. OpenCode runs the `aisdk` `sdk`
  hooks and fails with "No AISDK provider plugin returned an SDK" when none sets `input.sdk`; then the `language`
  hooks, using `input.language ?? sdk.languageModel(id)`. Nothing is installed for the package name. Still so in 2.4.5.
- `doStream` receives the headers set in the `model.request` hook, OpenCode's own `x-opencode-session-id`, and the
  `context` hook's extra `options` under `providerOptions[providerID]`.
- Tool calls with `providerExecuted: true`, followed by their `tool-result`, show as completed tools.
- A `tool-call` part without `providerExecuted`, then `finish` with `tool-calls`, makes OpenCode run the tool and call
  `doStream` again with the prompt ending `assistant[tool-call] | tool[tool-result]` (2.4.3; `execute` with
  `return 1 + 1` brought `2` back to `agy`, and `return 40 + 2` brought `42` in 2.4.5). A tool that fails (invalid
  arguments) comes back as `text` holding `{"error":{"type":"tool.execution","message":…},"content":[]}`.
  `options.tools` holds the tools as `{ type: 'function', name, description, inputSchema }`; standalone offers edit,
  glob, grep, question, read, shell, skill, subagent, webfetch, websearch, write and execute.
- With no variant chosen, `event.model.variant` is `default`: pass only `agy`'s own thinking levels.
- A message's recorded input is the `finish` usage's `inputTokens.noCache`, not `total`; its output is
  `outputTokens.total` minus `reasoning`. With `noCache` missing the session shows 0 tokens and 0% context.
- OpenCode retries a request whose `doStream` throws a plain `Error` (11 attempts seen). The `retry` session hook
  decides: `event.decision = { retry: false }`.
- OpenCode drops attachments whose kind (`pdf`, `audio`, `video`, `image`) is missing from the model's
  `capabilities.input` ("this model does not support pdf input"); other files pass.
- Models registered after setup (`ctx.provider.reload()`) may come too late for a request made right at start:
  setup waits for the first discovery when no catalog is saved. With a saved catalog setup starts nothing.

### Session hooks

- The `title` and `compaction` hooks skip the model call when they set `result`; `model.request` still runs for them
  (with `kind` `title` or `compaction`), so it must not reject those kinds. `event.messages` in the `title` hook holds
  OpenCode's title prompt, not the conversation: read `ctx.session.context` for the user's first message.
- The `compaction` hook does not say why it runs. `session.compaction.started` (`reason` `manual` or `auto`) is
  published just before the hook, but reaches a plugin's `ctx.event.subscribe` a few milliseconds after the hook
  starts: wait for it in the hook. `opencode api session.compact --param sessionID=… -d '{}'` starts a manual one.
- After a compaction, the next request starts with a user message holding the summary in
  `<conversation-checkpoint>…</conversation-checkpoint>`.
- OpenCode 2.4.5 (2026-12-08): auto compaction immediately before a model call records the checkpoint **after** the
  triggering user message. `doStream` gets only the checkpoint as user input; its `<recent-context>` renders
  attachments as text placeholders. With background compaction, the compaction hook ran at idle, **not** when the
  next prompt reused its result. Checked in the same server with `experimental.background_compaction: true` and with
  the 2.4.5 schema's `compaction.background: true`. In both modes the recovered PDF reached fake `agy` as a `resource_link`.
- A `context` hook scoped to `{ providerID: 'antigravity' }` removes tools from `event.tools` before they reach
  `doStream`, for that provider only (2.4.3, 2026-12-03; still so in 2.4.5). It does not reach Code Mode.
- Permission actions are V2 names: commands are `shell` (V1's `bash`). A rule with no match means `ask`; a `deny`
  rule rejects `ctx.permission.assert` even under `opencode run --auto`.

### Tools and Code Mode

- `context.tool.list()` returns each tool as `{ id, name, description, options }`, with `options.namespace`
  (`opencode.session`) and `options.codemode` (`true` = only inside `execute`, `{ pinned: true }` = directly and inside
  `execute`). Plugins register late: 22 tools at setup, 55 after 20 s. `execute` itself is never in the list (2.4.3,
  2026-12-03).
- The Code Mode catalog is partial (2.4.5, 2026-12-05): it sits in OpenCode's system prompt with a global
  `search(...)`, and `execute`'s description says only the catalog's tools and those `search` returns are callable.
  The catalog is not in that description, so `agy` learns of Code Mode tools only from the plugin (the catalog it adds
  to `execute`'s description).

### Plugins

- Plugins run inside the OpenCode binary, on Bun (`process.execPath` is `/usr/bin/opencode`), so the tools bridge
  names `node` as its command instead of `process.execPath`. An imported plugin's `import.meta.main` is `false` (2.4.3).
- OpenCode runs `setup` once per location (project directory) in the same server process: per-instance state there
  multiplies, which is why `agy` is pooled.
- A single plugin file dropped into `~/.config/opencode/plugins/` loads with the default options (0.1.0). Plugin paths
  in a config must be directories; a file path is skipped with "configured plugin path must be a directory" (2.4.5).
- Two copies of the plugin with the same `id` (2.4.5, 2026-12-05, each copy wrapped to record its `setup`): OpenCode
  imports both ("loading plugin" for each, no duplicate warning) but runs `setup` only for the first, with that
  entry's `options`; the other never registers anything. First means: the global config
  (`~/.config/opencode/opencode.json`) and the global plugins folder (`~/.config/opencode/plugins/`) come before the
  config named by `OPENCODE_CONFIG`, which comes before both `OPENCODE_CONFIG_CONTENT` and the project's
  `opencode.json` (`OPENCODE_CONFIG_CONTENT` against the project's config was not checked). So a copy the user lists
  globally, with its options, wins over one a host hands OpenCode through `OPENCODE_CONFIG` or
  `OPENCODE_CONFIG_CONTENT`; one in the project config loses to one in `OPENCODE_CONFIG`.

### Testing against OpenCode

- Run OpenCode under `env -i` with temporary `XDG_*` directories: inherited `OPENCODE_CONFIG` and `OPENCODE_CLIENT`
  otherwise load the parent instance's configuration and plugins. Point the config at a directory holding the built
  `dist/index.js` and a `package.json` with `exports`, and set the plugin's `command` option to a script that runs
  `tests/fixtures/fake-agy.ts`.
