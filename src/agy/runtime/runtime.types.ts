import type { AgyClient } from '../../acp/client/client.types.ts';
import type { BridgeLaunch, BridgeTool } from '../../mcp/bridge/bridge.types.ts';
import type { AgyCatalog } from '../../opencode/models/models.types.ts';
import type { ToolRegistry } from '../../opencode/tools/tools.types.ts';
import type { TurnRunner, TurnRunnerOptions } from '../../opencode/turn-runner/turn-runner.types.ts';
import type { AgyProcess, AgyProcessOptions } from '../process/process.types.ts';
import type {
  ContentBlock,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from '@agentclientprotocol/sdk';

/**
 * Decides a permission request from `agy`, on behalf of the OpenCode session whose turn asked. Each OpenCode
 * session registers its own when its ACP session opens, so one `agy` process can serve several OpenCode locations.
 *
 * @param request The `session/request_permission` request.
 * @param sessionID The OpenCode session the ACP session belongs to.
 * @param signal Aborts when the turn is cancelled.
 *
 * @returns The selected option, or `cancelled`.
 *
 * @example
 * ```ts
 * const requestPermission: RequestPermission = async (request, sessionID) => {
 *   const check = permissionCheckFor(request);
 *
 *   try {
 *     await ctx.permission.assert({ sessionID, action: check.action, resources: [...check.resources] });
 *
 *     return answerPermission(request.options, true);
 *   } catch {
 *     return answerPermission(request.options, false);
 *   }
 * };
 * ```
 */
export type RequestPermission = (
  request: RequestPermissionRequest,
  sessionID: string,
  signal: AbortSignal,
) => Promise<RequestPermissionResponse>;

/**
 * How the runtime starts `agy acp` and where its diagnostics go.
 */
export type AgyRuntimeOptions = {
  /**
   * How to start the process: the executable, its arguments, working directory and environment. Its stderr goes to
   * `log`. The working directory only matters to `agy` itself: every ACP session names its own.
   */
  readonly process: Omit<AgyProcessOptions, 'onStderr'>;
  /**
   * Receives diagnostics: `agy`'s stderr, process exits and failures that do not reach a turn.
   *
   * @param message What happened.
   * @param detail The error or extra data, when there is one.
   *
   * @example
   * ```ts
   * log: (message, detail) => console.warn(`[antigravity] ${message}`, detail ?? ''),
   * ```
   */
  readonly log: (message: string, detail?: unknown) => void;
  /**
   * How long `agy acp` stays running with no active operations before the runtime closes it, in milliseconds, and how
   * long one ACP session stays open with none of its own (no turn, parked or streaming, and no configure or title
   * read) before the runtime closes that session alone, which stops its tools bridge server; the next turn resumes
   * it. `0` or omitted disables both and keeps `agy` and its sessions open until `dispose()`.
   */
  readonly idleTimeout?: number;
  /**
   * How `agy` starts the bridge's MCP server, which offers OpenCode's tools to `agy`. Omitted when the `tools` option
   * is off: every session then gets `mcpServers: []` and no turn parks.
   */
  readonly bridge?: BridgeLaunch;
  /**
   * What `agy` is told about OpenCode's tools. What a new ACP session with the bridge appends to `agy`'s system
   * prompt, when `agy` takes it: `true` the fixed rules (`TOOLS_RULES`), a string that text instead, `false` or omitted
   * nothing; sent only on `session/new`, never on `session/resume` (it would add a second copy). Unless `false` or
   * omitted, `execute`'s description in `tools/list` also gets the Code Mode catalog (`codemodeCatalog`).
   */
  readonly toolsPrompt?: boolean | string;
  /**
   * The most characters of the Code Mode catalog (the `catalogLimit` option). Omitted: `CATALOG_LIMIT`.
   */
  readonly catalogLimit?: number;
  /**
   * The turn runner's timings; tests shorten them. The defaults suit production.
   */
  readonly turns?: TurnRunnerOptions;
};

/**
 * One ACP session, bound to one OpenCode session.
 */
export type AgySession = {
  /**
   * The ACP session ID `agy` returned from `session/new`.
   */
  readonly id: string;
  /**
   * Sets a session config option, such as the model or the thinking level, when it differs from its current value.
   * Setting the current value again sends nothing.
   *
   * @param configId The option ID (`model`, `thought_level`).
   * @param value The value to select (`gemini-4-neon`, `high`).
   *
   * @returns Resolves once `agy` has applied it.
   *
   * @example
   * ```ts
   * await session.configure('model', 'gemini-4-neon');
   * ```
   */
  readonly configure: (configId: string, value: string) => Promise<void>;
  /**
   * Runs one turn and passes its updates to `onUpdate` while it runs.
   *
   * @param prompt The user's content blocks.
   * @param onUpdate Receives each `session/update` of the turn, in order.
   * @param signal Cancels the turn when aborted (`session/cancel`).
   *
   * @returns The `session/prompt` response, with the turn's `stopReason`.
   *
   * @example
   * ```ts
   * const translator = createTurnTranslator();
   * const response = await session.prompt(blocks, (update) => emit(translator.update(update)), signal);
   * ```
   */
  readonly prompt: (
    prompt: readonly ContentBlock[],
    onUpdate: (update: SessionUpdate) => void,
    signal?: AbortSignal,
  ) => Promise<PromptResponse>;
  /**
   * Reads the title `agy` generated for this session via `session/list`, without sending a prompt.
   *
   * @returns The trimmed title, or `undefined` when `agy` has not named the session yet.
   *
   * @example
   * ```ts
   * const title = await session.title();
   * ```
   */
  readonly title: () => Promise<string | undefined>;
};

/**
 * The `agy acp` process this plugin talks to, started on first use and restarted after it exits.
 */
export type AgyRuntime = {
  /**
   * Reads what `agy` offers this client by opening and closing a session; no prompt, so no quota is spent. The
   * answer is kept; a failed read is retried on the next call. Listeners of `watchCatalog` hear it too.
   *
   * @returns Every model `agy` offers this client and the thinking levels; the plugin limits the models to its `models` option.
   *
   * @example
   * ```ts
   * const { models, thoughtLevels } = await runtime.catalog();
   * ```
   */
  readonly catalog: () => Promise<AgyCatalog>;
  /**
   * Follows the catalog: the listener hears it each time `agy` sends it, from `catalog()` or from any new session's
   * config options, so a saved catalog is refreshed by the first real session without a separate read.
   *
   * @param listener Receives the catalog, never with an empty model list.
   *
   * @returns A function that stops the listener; safe to call more than once.
   *
   * @example
   * ```ts
   * const stop = runtime.watchCatalog((catalog) => saveAndRegister(catalog));
   * ```
   */
  readonly watchCatalog: (listener: (catalog: AgyCatalog) => void) => () => void;
  /**
   * Follows session titles `agy` announces in `session_info_update` notifications, both during and after turns.
   *
   * @param listener Receives the OpenCode `sessionID` and the trimmed non-empty title.
   *
   * @returns A function that stops the listener; safe to call more than once.
   *
   * @example
   * ```ts
   * const stop = runtime.watchTitles((sessionID, title) => syncTitle(sessionID, title));
   * ```
   */
  readonly watchTitles: (listener: (sessionID: string, title: string) => void) => () => void;
  /**
   * The ACP session of an OpenCode session, created on first use in `cwd` or resumed with `session/resume` when an
   * earlier ACP session ID is known (either from this runtime before an idle shutdown or exit, or from `resumeId`).
   * Concurrent calls for the same OpenCode session share one open. If resuming fails, a new session is created.
   *
   * @param sessionID The OpenCode session ID.
   * @param cwd The absolute directory the session works in.
   * @param requestPermission Decides the session's permission requests; every call records it for the session, so the
   * latest call's handler answers, also for a session an earlier plugin instance opened.
   * @param resumeId Optional ACP session ID persisted from an earlier run, used when this runtime has none in memory.
   * @param tools The OpenCode tools the request offers `agy` through the bridge; empty or omitted for none. Every call
   * records them as the session's bridged tools; only the call that opens the ACP session decides whether it gets the
   * bridge (`mcpServers`), and only when the runtime has a `bridge` that started. A session opened without it never
   * gets it in this `agy` process.
   * @param registry Reads OpenCode's tool registry for the Code Mode catalog in `execute`'s description; every call
   * records it for the session, and it is called each time the bridge's MCP server lists the session's tools, at most
   * 2 s waited for. Omitted: the catalog leaves out the groups.
   *
   * @returns The ACP session.
   *
   * @example
   * ```ts
   * const session = await runtime.session(sessionID, ctx.location.directory, requestPermission, savedId);
   * ```
   */
  readonly session: (
    sessionID: string,
    cwd: string,
    requestPermission: RequestPermission,
    resumeId?: string,
    tools?: readonly BridgeTool[],
    registry?: ToolRegistry,
  ) => Promise<AgySession>;
  /**
   * The ACP session of an OpenCode session, only when one was already opened in the current `agy` process. Unlike
   * `session`, it never opens one: for work that only makes sense on the existing conversation, such as compaction.
   *
   * @param sessionID The OpenCode session ID.
   *
   * @returns The ACP session, or `undefined` when the OpenCode session has none.
   *
   * @example
   * ```ts
   * const session = runtime.existing(event.sessionID);
   *
   * if (session) {
   *   await compactAgySession(await session);
   * }
   * ```
   */
  readonly existing: (sessionID: string) => Promise<AgySession> | undefined;
  /**
   * The names of the tools bridged for an OpenCode session: its latest request's bridgeable tools, when its ACP
   * session got the bridge; empty otherwise.
   *
   * @param sessionID The OpenCode session.
   *
   * @returns The tool names.
   *
   * @example
   * ```ts
   * if (isBridgedToolName(request.toolCall.name, runtime.offered(sessionID))) {
   *   return answerPermission(request.options, true);
   * }
   * ```
   */
  readonly offered: (sessionID: string) => ReadonlySet<string>;
  /**
   * Runs the turns of this runtime's sessions across model calls, parking them while OpenCode runs bridged tools.
   */
  readonly turns: TurnRunner;
  /**
   * Closes the ACP session of an OpenCode session, if it has one, and forgets its ACP session ID and tool registry, so
   * a later turn of that OpenCode session starts a new ACP session instead of resuming it. For a deleted OpenCode
   * session. Safe to call for unknown sessions and more than once. A failed `session/close` is logged, not thrown.
   *
   * @param sessionID The OpenCode session ID.
   *
   * @returns Resolves once `agy` has closed it, or the close failed.
   *
   * @example
   * ```ts
   * await runtime.forget(event.data.sessionID);
   * ```
   */
  readonly forget: (sessionID: string) => Promise<void>;
  /**
   * Ends the `agy` process and forgets every session and catalog listener. Safe to call more than once.
   *
   * @returns Resolves once the process has been told to stop.
   *
   * @example
   * ```ts
   * await runtime.dispose();
   * ```
   */
  readonly dispose: () => Promise<void>;
};

/**
 * A running `agy acp` process and the ACP client connected to it.
 */
export type AgyConnection = {
  /**
   * The process: its exit and the way to stop it.
   */
  readonly agy: AgyProcess;
  /**
   * The initialized ACP client on the process's stdio.
   */
  readonly client: AgyClient;
};

/**
 * The operations one OpenCode session's ACP session has in flight, and the timer that closes it once it has none for
 * `idleTimeout`. The runtime holds one per open session and drops it when the session closes.
 */
export type SessionActivity = {
  /**
   * How many of the session's operations (opening it, configure, prompt, title) are running. A turn parked on a
   * bridged tool counts: its prompt stays open.
   */
  active: number;
  /**
   * The pending idle close, or `undefined` while an operation runs or idle closing is off.
   */
  timer: ReturnType<typeof setTimeout> | undefined;
};
