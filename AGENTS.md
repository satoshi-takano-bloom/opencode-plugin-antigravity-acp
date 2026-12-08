# opencode-plugin-antigravity-acp

An OpenCode plugin that uses a Google Antigravity subscription through the official `agy acp` server, the Agent
Client Protocol (ACP) server that Antigravity CLI ships. The plugin is an ACP **client**, like Zed: it starts
`agy acp` as a subprocess and speaks JSON-RPC over its stdio.

Two documents hold what only some tasks need:

- **`docs/tools-bridge.md`**: read it before changing `src/mcp/`, `src/opencode/turn-runner/`, `src/opencode/tools/`,
  or how `src/agy/runtime/` opens sessions: how OpenCode's tools reach `agy`, park and resume, what `agy` is told
  about the tools, and the edge cases as built.
- **`docs/verified-facts.md`**: read it before relying on how `agy` or OpenCode behaves (a protocol detail, a hook, a
  limit), and add to it what you verify by running them, with the version and date.

## Boundaries that do not move

- The plugin never contacts Google or Antigravity itself. Every request to them is made by `agy`. The lint rule
  `eslint/no-restricted-imports` in `vite.config.ts` rejects network modules (`http`, `https`, `http2`, `dgram`,
  `tls`, `undici`) everywhere, and `net` outside `src/mcp/bridge/` and `src/mcp/server/`, whose only socket is the
  tools bridge's local Unix socket; do not loosen it.
- `mcpServers` holds at most the tools bridge (`opencode`); every other ACP call passes `[]`.
- Never read, copy or reuse `agy`'s credentials, and never call its backend (Cloud Code) directly. Sign-in goes
  through ACP `authenticate` or `agy acp --login`.
- `clientInfo` names this plugin (`CLIENT_INFO` in `src/acp/client/client.types.ts`). Never impersonate another
  editor to unlock models or features.
- Never change `--cloud_code_endpoint`. Default arguments are `DEFAULT_AGY_ARGS` in `src/agy/process/process.ts`.
- Advertise an ACP client capability only once it is implemented (`fs` follows its handlers; `terminal` is `false`).

## Terms of service: the path this plugin stays on

The plugin is an ACP client of the unmodified `agy acp` and stays on the allowed side of Antigravity's terms as long
as `agy` keeps the agent loop:

- **OpenCode's tools reach `agy` only as the `opencode` MCP server, inside `agy`'s own loop.** `agy` keeps the
  conversation and decides every call; OpenCode runs the tool under its own permissions and hands the result back.
  Never send OpenCode's conversation or system prompt to `agy`, and never let OpenCode's loop drive `agy` turn by
  turn. What the plugin tells `agy` about the tools never asks it to hand its work to OpenCode. Tools `agy` has its
  own of are not bridged (`AGY_OWN_TOOLS`).
- **The plugin is for OpenCode only**: it names no other plugin's tools (OpenChamber's or anyone's) in code or tests;
  what such a plugin needs belongs to that plugin. Leaving tools out stays generic: the `excludeTools` option
  (`toolMatcher` in `src/opencode/tools/`), or the other plugin's own session `context` hook scoped to
  `{ providerID: 'antigravity' }`.
- **Gemini models only by default** when signed in with `oauth-personal`. The `models` option (`ModelScope` in
  `src/opencode/models/`) keeps `gemini` as the default; `all` lists and runs every model `agy` offers, at the user's
  own risk and under that model's terms, and the README says so. The runtime's catalog holds every model; `setup`
  limits it (`limitCatalog`, also for the saved catalog) and `doStream` refuses a model outside the scope, also one
  named by hand in OpenCode's config.
- **Interactive turns only.** `agy` answers the user's own turns. Never route OpenCode's background calls to it:
  titles, summaries, automatic compaction, subagents, scheduled or automated runs; there `agy` would be a plain
  inference backend. A compaction the user asks for (`session.compaction.started` with reason `manual`) runs `agy`'s
  own `/compact`, like typing `/compact` in `agy`; any other compaction is answered locally. A user message that
  starts with one of `agy`'s background commands (`BACKGROUND_COMMANDS`: `/schedule`, `/goal`, `/teamwork`,
  `/boost`, `/swarm`, `/chief-of-staff`, `/claude-handoff`) is refused before it reaches `agy`, since they run outside
  the turn; skills and other commands run within the turn and pass. OpenCode never retries an `antigravity` turn: a
  retry is a turn the user did not send.
- **API key is different.** With `gemini-api-key` the FAQ's recommended path for third-party agents applies; these
  limits are about the subscription sign-in.

The basis, as of 2026-12-05. The terms (<https://antigravity.google/terms/>, updated 2026-11-30) permit in §6
running the unmodified harness through its supported interfaces: an ACP interface, calling it as a tool or subagent,
headless use, and configuring it through "custom agents, MCP servers, skills, rules, hooks, plugins, or supported
prompt extensions", which covers the bridge and the appended text. They forbid using its OAuth tokens in third-party
software, modifying or bypassing the runtime or repurposing it as a raw model proxy (an inference backend for an
external agent loop), and sharing entitlements; a violation suspends Antigravity access only. §8 binds a user who
picks a third-party model to that model's terms (Anthropic's commercial terms). The Gemini-only default rests on
Google's forum reply (thread 197131, 2026-11-02), which called an ACP client with the plan's Gemini models compliant
and reserved other models for Google's own surfaces; the new terms neither repeat nor withdraw it, and the thread's
question about OpenCode stays unanswered. Google's Antigravity team (2026-12-01) sums up the rules for external tools:
do not modify the harness, use ACP or `agy -p`, do not use internal APIs, do not pool accounts. Revisit this section
when Google answers (<https://discuss.ai.google.dev/c/antigravity/64>) or the terms change.

## Layout

`src/` has one folder per domain (`acp`, `agy`, `mcp`, `opencode`, `plugin`) and, inside it, one folder per module
that holds the module, its `*.types.ts` and its `*.test.ts`: `src/opencode/turn/turn.ts`, `turn.types.ts`,
`turn.test.ts`. A new module gets its own folder the same way; nothing but `src/index.ts` sits directly in `src/` or
in a domain folder.

- `src/index.ts`: the package and build entry. Its default export is the OpenCode server plugin (`{ id, setup }`,
  `setup` made by `createSetup` with the bundle's own path); it exports nothing else. Its one guard runs the bridge's
  MCP server instead when the file is the main module and its arguments hold `--antigravity-acp-bridge` (never true
  when OpenCode imports it).
- `src/plugin/setup/`: registers the `antigravity` provider, supplies its language models through the `aisdk` hooks,
  and adds the session hooks that keep `agy` to interactive turns. `src/plugin/options/` reads the plugin options;
  `AntigravityOptions` in `options.types.ts` documents each one.
- `src/opencode/`: the OpenCode side. `language-model/` is the AI SDK `LanguageModelV3` whose `doStream` starts or
  resumes an ACP turn; `turn-runner/` keeps a turn across model calls (park and resume); `tools/` picks the tools to
  bridge, builds what `agy` is told about them and maps their results to MCP; `prompt/` turns OpenCode's prompt into
  ACP blocks; `turn/` turns ACP updates into stream parts; `models/` reads `agy`'s catalog; `sessions/` persists the
  OpenCode-to-ACP session ID mapping for `session/resume`; `attachments/` writes attached files `agy` must read from
  disk into a private temporary directory; `compaction/` runs `agy`'s `/compact` and pairs OpenCode's compaction hook
  with the event that says why it runs; `permission/` maps permission requests to OpenCode's rules; `ids/` types
  OpenCode's branded IDs; `ai-sdk/` derives the AI SDK types from OpenCode's.
- `src/agy/runtime/`: one `agy acp` process, started on first use: the catalog, one ACP session per OpenCode
  session, update routing, each session's permission handler (the latest location that asked for it), and the runtime's tools
  bridge and turn runner. `src/agy/pool/` shares one runtime among the plugin instances of an OpenCode server (one per
  location) through explicit leases; the last release ends `agy`. `src/agy/process/` starts `agy acp` and wraps its
  stdio as an ACP stream.
- `src/mcp/`: the tools bridge. `bridge/` is the plugin's end, a Unix socket server per runtime, and holds the wire
  contract; `server/` is the hand-written MCP stdio server `agy` starts, which forwards to that socket.
- `src/acp/client/`: the ACP client on the official SDK (`@agentclientprotocol/sdk`): `initialize`, sessions, config
  options, turns with cancellation, permission requests and file access.
- `tests/fixtures/fake-agy.ts`: an ACP server on stdio shaped like `agy` (config options, thoughts, a tool call,
  usage, a permission request on demand, the stdio `mcpServers` it gets) that stands in for `agy` in tests; its header
  lists the trigger prompts. `tests/fixtures/mcp-bridge.ts`: the bridge's MCP server without the bundle, for tests
  that let `agy` start it.
- `scripts/smoke-agy.ts`: talks to the real `agy` without prompting (no quota): `node scripts/smoke-agy.ts --session`.

## Toolchain

Vite+ (`vp`) owns formatting, linting, the type check (tsrs, no `typescript` package), tests and hooks.

- Node `>=26.13.1` and pnpm `>=12.16.1` (`engines`; pnpm downloads Node 26.13.1 when the local one does not match).
- `pnpm install` runs `prepare` (`vp config --no-agent`), which points `core.hooksPath` at `.vite-hooks/_` so the
  hooks in `.vite-hooks/` run: `pre-commit` formats what is staged and runs `vp check --no-fmt`, `pre-push` runs
  `vp test`.
- `pnpm ready`: `vp check && vp test`, with 100% coverage required. `pnpm build`: `vp pack` bundles `src/index.ts`
  into one minified ESM file, `dist/index.js`, for Node 26, with no declarations (`dts: false`: nothing imports a
  plugin's types). Keep it a single entry.
- `@opencode/plugin` is used for types only (`import type`): OpenCode provides its own modules to plugins, and
  importing a value from it would bundle Effect and OpenCode's schemas. The plugin is a plain object.
- `zod` is bundled because the ACP SDK validates with it. It cannot be swapped for `zod/mini`: the SDK imports
  `zod/v4` and its generated schemas use the chained API (`.optional()`, `.default()`, `.transform()`).
- **Every dependency is bundled.** `dist/index.js` imports nothing but Node built-ins (`deps.onlyImport: []` fails the
  build otherwise), so it runs without `node_modules`, as a single plugin file. All packages are therefore
  `devDependencies`. The file's banner carries the licenses of what it bundles (`BUNDLED_LICENSES` in
  `vite.config.ts`): add a package there when it ends up in the bundle.
- Name new scripts `<tool>:<action>`.
- CI runs per tag, never per commit: pushes to `main` run nothing. A `v*` tag runs `.github/workflows/publish.yml` on
  both hosts: on GitHub its `publish` and `release` jobs (each runs `pnpm ready` first), on the Gitea mirror its
  `ready` job only (`pnpm ready` and `pnpm build`, self-hosted runner labelled `linux`, host mode on AGAMOTTO), so
  each tag leaves one run per host and no skipped run. `.github/workflows/ci.yml` runs the same gate for pull requests
  and manual runs. Gitea reads `.github/workflows` because the repository has no `.gitea/workflows`; adding one would
  make Gitea ignore `.github/workflows`. Publishing runs on GitHub only (npm trusts GitHub's OIDC, not Gitea's).
  Actions are pinned to commit SHAs with the version in a comment; update both together.

## Releases

Every version ships as a Gitea release and on npm, in this order:

1. Bump `version` in `package.json` and write its `## <version>` section in `CHANGELOG.md` (`### Minor Changes` or
   `### Patch Changes`, one bullet per change, written for the user). Commit.
2. `GITEA_TOKEN=… pnpm release` (`scripts/release.ts`; `--dry-run` only checks): it pushes the branch and the tag
   `v<version>` and creates the Gitea release with that CHANGELOG section and `dist/index.js` attached as
   `opencode-plugin-antigravity-acp-<version>.js` (the npm scope left out). The attached file is the whole plugin.
3. `git push github main v<version>`. The tag runs `publish.yml` on GitHub, which publishes
   `@josegalre/opencode-plugin-antigravity-acp` with npm trusted publishing (OIDC: no npm token anywhere, provenance
   added; a version already on npm is skipped) and creates the GitHub release like the Gitea one. Never publish from
   a laptop. The package's trusted publisher on npmjs.com names this repository and `publish.yml` and must allow
   `npm publish` (newer configurations allow only `npm stage publish` by default). `repository.url` in
   `package.json` must stay the GitHub repository: npm checks it against the provenance.

## Code format

`vp fmt` settles spacing inside lines and import order within groups. These conventions are on top of it; follow them
in new code.

### TypeScript

- Functions and closures only; no classes. Strict TypeScript; no `any`, `enum` or non-null assertions.
- `isolatedDeclarations` is on: every export carries an explicit type (`export const CLIENT_INFO: Implementation`,
  explicit return types), not an inferred or `as const satisfies` one.
- Scripts run directly with Node (`node scripts/x.ts`): keep code erasable, and write every relative import, `import
  type` included, with its `.ts` extension.
- Call a standard API directly at the call site rather than through a one-line pass-through helper that only names
  it (such as `Object.fromEntries(map)`).

### Types and imports

- A module's contract lives in a sibling `<module>.types.ts` in its folder (`client/client.ts` →
  `client/client.types.ts`): its exported types and the constants that are part of that contract, such as
  `CLIENT_INFO`. The implementation file holds the behavior and its private constants.
- Every type lives in the `*.types.ts`, also the ones only the module uses (aliases and internal state shapes): an
  implementation or script file declares no `type`. Each type has a JSDoc, and so does each of its properties.
- Value imports never carry inline `type` modifiers. Types come in separate `import type` statements, placed after
  every value import: local `import type` first, then external ones. A value and a type from the same file are two
  statements.
- A module-level object constant is written one property per line, nested objects included.

```ts
import { client, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

import { CLIENT_INFO } from './client.types.ts';

import type { AgyClient, AgyClientHandlers } from './client.types.ts';
import type { InitializeResponse, Stream } from '@agentclientprotocol/sdk';

const CANCELLED: RequestPermissionResponse = {
  outcome: {
    outcome: 'cancelled',
  },
};
```

### OpenCode hooks

- Each hook callback is a named function, `<hook>Callback` (`sdkCallback`, `modelRequestCallback`), typed with its
  domain's hook map: `AISDKHooks['sdk']` from `@opencode/plugin/promise/aisdk`, `SessionHooks['model.request']` from
  `@opencode/plugin/promise/session`, and so on. No `unknown` and no inline arrow in the `hook(...)` call.
- A callback that uses setup state is declared inside `setup`, before the registrations; one that uses nothing sits at
  module level.
- A callback passed to a function (`session.prompt`, `subscribe`) is a named function declared before the call, and
  the call passes its reference: `session.prompt(blocks, onUpdate, signal)`, not an inline arrow.
- The registrations are one line each, sharing `HOOK_OPTIONS` (`{ providerID: PROVIDER_ID }`).

```ts
function sdkCallback(input: AISDKHooks['sdk']): void {
  input.sdk = { languageModel };
}

await context.aisdk.hook('sdk', sdkCallback, HOOK_OPTIONS);
```

### Comments

- Comments on declarations, and on entries in config objects, are `/** */` blocks on their own lines, even for a
  single sentence. No one-line `/** text */`, and no `//` there.
- An exported function's JSDoc names its parameters and result with `@param` and `@returns`, after the description
  and a blank line.
- Every exported type has a JSDoc block, and so does **every property** of it, optional ones included. Say what the
  value is, its unit or range, what `null`, `undefined` or omission means, and who sets or reads it.
- A property whose type is a function documents it like a function: what it does, `@param` for each parameter,
  `@returns` unless it returns `void`, and an `@example` with a short, realistic ` ```ts ` snippet of how it is
  implemented (handlers) or called (methods). Document when it is called, what an abort or rejection does, and
  whether calling it twice is safe.
- `//` is for notes inside a function body only.
- No file-header comments: say what a file is for in this document or in its main export's JSDoc.

```ts
/**
 * Connects to an ACP server over `stream`, runs `initialize`, and returns the client.
 *
 * @param stream The stream to connect to the ACP server.
 * @param handlers The handlers for the ACP client.
 *
 * @returns A promise that resolves to the ACP client.
 */
```

A property in a `*.types.ts` file:

````ts
export type AgyClient = {
  /**
   * Sends `session/close`: ends a session on the server and frees what it holds. Closing an unknown session
   * resolves too.
   *
   * @param request The `sessionId` to close.
   *
   * @returns Resolves once the server has closed it.
   *
   * @example
   * ```ts
   * await acp.closeSession({ sessionId });
   * ```
   */
  readonly closeSession: (request: CloseSessionRequest) => Promise<void>;
  /**
   * Settles when the connection has closed, from either side.
   */
  readonly closed: Promise<void>;
};
````

### Blank lines

Group statements into blocks separated by one blank line:

- `let` and `const` declarations are separate blocks.
- A destructuring declaration (`const { agent } = connection;`) is its own block.
- A declaration initialized by an array or object literal (`const written: string[] = [];`) is its own block.
- A declaration whose initializer spans several lines (a multi-line call, an arrow function) is its own block.
- Single-line declarations that belong together stay together (`const cancelled = deferred(); const asked = …`).
- A blank line before `throw` or `return` that follows a side-effect statement (`connection.close(error);`).
- In tests, consecutive `expect` calls about the same thing form a block; separate blocks with a blank line, and leave
  one before the closing cleanup (`acp.close();`).
- In `vite.config.ts`, no blank lines between top-level keys; the `pack` section lists its keys alphabetically.
