# Tools bridge

How OpenCode's tools reach `agy` (decided 2026-12-02; the terms-of-service rules in `AGENTS.md` bound all of it). The
code is `src/mcp/` (the wire), `src/opencode/turn-runner/` (park and resume), `src/opencode/tools/` (what is bridged
and what `agy` is told), and the wiring in `src/agy/runtime/` and `src/plugin/setup/`.

## The server

With the `tools` option on (the default), an ACP session opened by a request with bridgeable tools gets one MCP
server, `opencode`, configured only by its command line (`BRIDGE_FLAG` and `*_ARG` in
`src/mcp/bridge/bridge.types.ts`, read with `parseArgs` from `node:util`, strict, no positionals):

```text
node <bundle> --antigravity-acp-bridge --socket <path> --session <OpenCode session> --token <hex>
```

`agy` resolves `node` from `PATH`, like the plugin's own `agy`; the bridge needs nothing but Node 26.13.1 APIs and the
entry has no `env`. `src/index.ts` passes the bundle's path to `createSetup`. Arguments that do not parse, or a missing
value, leave the server answering `initialize` with no tools and failing calls, with a line on stderr. An error on its
stdout (`EPIPE` once `agy` is gone) stops it quietly.

The token is random per runtime and the plugin drops a socket connection whose messages lack it. In argv it is visible
to other local users through `/proc/<pid>/cmdline`; that is acceptable because the socket's directory is 0700, so only
this user can connect, and it is never inherited by `agy`'s other children. The server never runs a tool.

## A call, step by step

1. `tools/list` returns the session's bridgeable tools; every request records them again (also when empty), and a
   call for a tool the session's latest request does not offer is refused with an MCP error result. `agy` reads the
   list once, at server start (`listChanged` is `false`), so a session opened by a request with nothing to bridge
   never gets the bridge in that `agy` process.
2. `agy`'s permission request for `mcp_opencode_<tool>` (or `mcp_opencode_<8hex>_<tool>`, when multiple sessions
   share one `agy acp` process and `agy` suffixes the `opencode` server name with an 8-digit lowercase hex hash),
   with `<tool>` bridged for that session, is allowed at once, and its `tool_call` updates are not streamed: OpenCode
   applies its own rules and shows the call when it runs the tool. Any other name (`mcp_opencode_db_query` from a
   server `opencode_db`) goes through OpenCode's rules and is streamed. `agy` 1.5.26 calls the bridge through its
   generic `call_mcp_tool` instead: that call is the bridge's when its input names the server `opencode` (or
   `opencode_<8hex>`) and a tool bridged for the session (`isBridgedCall` in `src/opencode/tools/`), and `agy`'s own
   for any other server. Telling them apart matters beyond the display: a call taken for `agy`'s own keeps the turn
   from parking (step 3) until it has its result, which the bridge gives only once the turn is parked, so `agy` cuts
   it after 3 minutes and the turn ends `cancelled`.
3. A `tools/call` **parks** the turn: the model call gets a plain `tool-call` and, after a 300 ms settle window
   (`PARK_SETTLE`, for calls made together) and once `agy`'s own tool calls of the step have their results,
   `finish` with `tool-calls`. The ACP prompt stays open.
4. The next `doStream` whose prompt ends with those `tool-result`s answers the MCP calls (a call of that step with no
   result is answered with an error) and streams the rest of the turn, starting with the updates buffered while
   parked.

## What `agy` is told about the tools (the mixed mode, decided 2026-12-05)

- **The rules**, appended to `agy`'s system prompt: a **new** ACP session that gets the bridge also gets
  `_meta.antigravity.systemPrompt.append` on `session/new`, when `agy` advertises it in `initialize`
  (`agentCapabilities._meta.antigravity.systemPrompt.append`). By default `TOOLS_RULES` in `src/opencode/tools/`,
  the same fixed text for every session: the opening (prefer these tools only where `agy` has no equivalent, keep its
  own for files, search, commands and the web; `execute`'s description lists what its code reaches) and the closing
  (agents only on request, no background or automated runs, plain-text questions given the 3-minute limit). Never on
  `session/resume` or `session/load` (the session keeps the text, and resending adds a copy), never for the catalog
  read, never without the bridge.
- **The Code Mode catalog**, added after a blank line to the bridged `execute`'s description in `tools/list`
  (`withCodemodeCatalog`, through the bridge's `describe`): `agy` learns of the tools `execute` reaches only here
  (OpenCode keeps its own catalog in its system prompt, which `agy` never gets). It is built each time `agy` starts
  the bridge's server for a session (new, resumed or loaded, in any `agy` process), so it follows the tools
  registered since; the OpenCode registry (`context.tool.list()`, each session's location's) is read then, at most
  2 s waited for. One line per group (namespace or shared ID prefix) naming its members without the prefix (at most
  8, then `+N`), or per single tool with its description's first sentence (`list()` returns no namespace
  descriptions), each line at most 160 characters; and, when `execute`'s description names its `` `search` ``
  function (OpenCode 2.4.5: its catalog is partial), the fixed line `TOOLS_PROMPT.search`, with or without the
  groups. Over `catalogLimit` (default `CATALOG_LIMIT`, 4,096 characters), lines lose their sentences from the end,
  then whole lines go from the end, counted by `- …and N more groups`; the heading and the `search` line always stay.

The `toolsPrompt` option: `true` both; a string replaces the rules (the catalog stays); `false` neither. Content rule
(terms of service): neither part asks `agy` to hand its work to OpenCode or carries anything of OpenCode's system
prompt, instructions or conversation; MCP server `instructions` do not reach the model, so these are the only
steering. Why mixed: the appended text is frozen at `session/new`, so a catalog there would miss tools that register
late (22 at setup, 55 after 20 s); the rules never change, and both channels reach the model whole (see
`docs/verified-facts.md`).

## Edge cases, as built

- A parked turn is cancelled when OpenCode publishes `session.execution.interrupted`, `.failed` or `.succeeded` for
  its session (checked with OpenCode 2.4.3: none is published between the steps of a parked turn), when new user
  input or a manual compaction arrives for the session, and after one hour (`PARK_TTL`). New input waits at most
  10 s (`PREVIOUS_TURN_TIMEOUT`) for the old turn to end, then configures the session and starts.
- `agy` cutting a call OpenCode has not answered (its 3-minute limit, `notifications/cancelled`) cancels the whole
  ACP turn (decided 2026-12-02). The late result's `doStream` streams what was buffered and the turn's `finish`
  (`cancelled`). A result no live turn issued gets a stream with only `finish` `stop`.
- `agy` starts one bridge server per ACP session and stops it on `session/close` (see `docs/verified-facts.md`), so
  the runtime keeps the number of servers to the sessions in use: an ACP session with no operation of its own (no
  turn, parked or streaming, no configure or title read) for `idleTimeout` is closed alone, and the next turn resumes
  it with the bridge (decided 2026-12-07). The close is not an operation of `agy`: it never delays the process's own
  idle close. Reopening a session that is still closing waits for the close. `session.deleted` ends the session's
  open turn, closes its ACP session and drops its saved ACP session ID (`runtime.forget`). One shared server for
  every session is not possible over ACP `mcpServers`.
- If the bridge cannot listen, `agy` starts without it (logged) and sessions get `mcpServers: []`.
- Manual mode (the bridge in the user's `mcp_config.json`, to lift the 3-minute limit) is **not supported** in v1:
  the per-runtime socket and token exist only in the arguments of the entry the plugin passes over ACP, and handing
  them over through `agy`'s environment would give them to every child of `agy`. Such a server finds no plugin: it
  lists no tools and fails calls.
- OpenCode 2.4.3 sends a failed tool as `text` holding `{"error":{"type","message"},"content":[]}`; it is answered
  with `isError`.
- With `tools` on, a request whose prompt ends in tool results and that no live turn issued gets an empty `finish`
  `stop`; with `tools` off it is refused as before ("no new user input").
