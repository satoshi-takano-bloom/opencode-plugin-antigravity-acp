import type { AgyRuntime, AgySession, RequestPermission } from '../../agy/runtime/runtime.types.ts';
import type { ModelScope } from '../models/models.types.ts';
import type { PendingStore } from '../pending/pending.types.ts';
import type { StageFile } from '../prompt/prompt.types.ts';
import type { ToolMatcher, ToolRegistry } from '../tools/tools.types.ts';

/**
 * The request header that carries the OpenCode session ID to `doStream`; the `model.request` hook sets it.
 */
export const SESSION_HEADER = 'x-antigravity-session';

/**
 * The request header that carries the selected variant, which is `agy`'s thinking level; the `model.request` hook
 * sets it when a variant is selected.
 */
export const VARIANT_HEADER = 'x-antigravity-variant';

/**
 * What a language model needs to run turns.
 */
export type LanguageModelContext = {
  /**
   * The runtime that owns the `agy acp` process and its sessions.
   */
  readonly runtime: AgyRuntime;
  /**
   * This location's live inputs and bridged results. Without it a checkpoint alone cannot start a turn.
   */
  readonly pending?: PendingStore;
  /**
   * The absolute directory new ACP sessions work in: the plugin's OpenCode location.
   */
  readonly directory: string;
  /**
   * Whether `agy` gets OpenCode's tools through the bridge (the `tools` option). When `false`, sessions open with no
   * MCP server and a request without new user input is refused, as before the bridge.
   */
  readonly tools: boolean;
  /**
   * Which models it runs (the `models` option): a model outside the scope is refused before anything reaches `agy`,
   * also one named by hand in OpenCode's config. Omitted: `gemini`.
   */
  readonly models?: ModelScope;
  /**
   * Reads OpenCode's tool registry (`context.tool.list()`), for the Code Mode catalog in the bridged `execute`'s
   * description. Omitted: the catalog leaves out the groups of tools `execute` reaches.
   */
  readonly toolRegistry?: ToolRegistry;
  /**
   * The `excludeTools` matcher: the request's tools it matches are not bridged. Omitted: only `agy`'s own tools are
   * left out.
   */
  readonly excludedTool?: ToolMatcher;
  /**
   * Decides the permission requests of the sessions this location opens, so a runtime shared by several locations
   * asks the right one.
   */
  readonly requestPermission: RequestPermission;
  /**
   * Writes an attached file `agy` has to read from disk (anything but text and images), and returns its path.
   *
   * @param file The attached file.
   *
   * @returns The absolute path `agy` is given a link to.
   *
   * @example
   * ```ts
   * stageFile: (file) => attachments.write(file),
   * ```
   */
  readonly stageFile: StageFile;
  /**
   * Hears the context window `agy` reports in a turn's `usage_update` (`size`), on every report.
   *
   * @param modelId The `agy` model that ran the turn (`gemini-4-neon`).
   * @param contextWindow The window in tokens (`1048576`).
   *
   * @example
   * ```ts
   * onContextWindow: (modelId, contextWindow) => learnContextWindow(modelId, contextWindow),
   * ```
   */
  readonly onContextWindow: (modelId: string, contextWindow: number) => void;
  /**
   * Looks up a persisted ACP session ID for an OpenCode session, so `agy` can reopen it with `session/resume` after a
   * restart. When omitted or returning `undefined`, a new session is opened unless the runtime still remembers one.
   *
   * @param sessionID The OpenCode session ID.
   *
   * @returns The saved `agy` session ID, or `undefined` when none was recorded.
   *
   * @example
   * ```ts
   * savedSessionId: (sessionID) => savedSessions.get(sessionID),
   * ```
   */
  readonly savedSessionId?: (sessionID: string) => string | undefined;
  /**
   * Records the ACP session ID that `agy` opened or resumed for an OpenCode session, so later restarts can resume it.
   *
   * @param sessionID The OpenCode session ID.
   * @param agySessionId The ACP session ID `agy` returned.
   *
   * @example
   * ```ts
   * onSessionId: (sessionID, agySessionId) => learnSessionId(sessionID, agySessionId),
   * ```
   */
  readonly onSessionId?: (sessionID: string, agySessionId: string) => void;
  /**
   * Called after a turn completes, so the caller can read post-turn session metadata such as `agy`'s generated title.
   *
   * @param sessionID The OpenCode session ID.
   * @param session The ACP session that ran the turn.
   *
   * @example
   * ```ts
   * onTurnEnd: (sessionID, session) => readAgyTitle(sessionID, session),
   * ```
   */
  readonly onTurnEnd?: (sessionID: string, session: AgySession) => void;
};
