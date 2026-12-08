import { homedir } from 'node:os';

import { acquireAgyRuntime } from '../../agy/pool/pool.ts';
import { DEFAULT_AGY_ARGS } from '../../agy/process/process.ts';
import { createAttachments } from '../../opencode/attachments/attachments.ts';
import { compactAgySession, createCompactionReasons } from '../../opencode/compaction/compaction.ts';
import { toProviderId } from '../../opencode/ids/ids.ts';
import { createLanguageModel } from '../../opencode/language-model/language-model.ts';
import { SESSION_HEADER, VARIANT_HEADER } from '../../opencode/language-model/language-model.types.ts';
import {
  keepContextWindows,
  limitCatalog,
  parseCatalog,
  toModelInfo,
  withContextWindow,
} from '../../opencode/models/models.ts';
import { PROVIDER_ID } from '../../opencode/models/models.types.ts';
import { createPendingStore } from '../../opencode/pending/pending.ts';
import { answerPermission, permissionCheckFor } from '../../opencode/permission/permission.ts';
import { parseSessionMapping, rememberSession } from '../../opencode/sessions/sessions.ts';
import { isBridgedToolName, toHookToolResult, toolMatcher, toRegistryTool } from '../../opencode/tools/tools.ts';
import { BRIDGED_CALL_PREFIX } from '../../opencode/tools/tools.types.ts';
import { readOptions } from '../options/options.ts';

import type { AgySession, RequestPermission } from '../../agy/runtime/runtime.types.ts';
import type { BridgeLaunch } from '../../mcp/bridge/bridge.types.ts';
import type { LanguageModel } from '../../opencode/ai-sdk/ai-sdk.types.ts';
import type { AgyCatalog } from '../../opencode/models/models.types.ts';
import type { SessionMessages } from './setup.types.ts';
import type { Model, Plugin } from '@opencode/plugin';
import type { AISDKHooks } from '@opencode/plugin/promise/aisdk';
import type { ProviderEditor } from '@opencode/plugin/promise/provider';
import type { SessionHooks } from '@opencode/plugin/promise/session';
import type { ToolHooks } from '@opencode/plugin/promise/tool';

/**
 * The provider package OpenCode is told about. The `aisdk:` prefix routes it through the AI SDK hooks, where this
 * plugin supplies the language model, so nothing is ever installed under this name.
 */
const PROVIDER_PACKAGE = 'aisdk:opencode-plugin-antigravity-acp';

/**
 * The compaction recorded when OpenCode compacts on its own: `agy` keeps the conversation's context in its session
 * and compacts it itself near its threshold, so nothing runs in `agy`.
 */
const COMPACTION_SUMMARY = 'Antigravity keeps the context of this conversation in its own session and compacts it itself.';

/**
 * The compaction recorded once `agy` compacted its session on the user's request.
 */
const AGY_COMPACTION_SUMMARY = 'Antigravity compacted this conversation in its own session.';

/**
 * How long the compaction hook waits for the event that says why it runs, in milliseconds. The event arrives within
 * milliseconds; without it the compaction stays local.
 */
const COMPACTION_REASON_TIMEOUT = 2_000;

/**
 * The variable that sets `agy`'s auto-compaction threshold (agy 1.5.16).
 */
const AUTO_COMPACT_ENV = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';

/**
 * The longest title taken from the first user message, in characters.
 */
const TITLE_LENGTH = 60;

/**
 * The default title when no user message is found in the session.
 */
const FALLBACK_TITLE = 'Antigravity session';

/**
 * The plugin-storage key of the last catalog `agy` sent, registered at once on the next start.
 */
const CATALOG_KEY = 'catalog';

/**
 * The plugin-storage key of the OpenCode-to-ACP session ID mapping, used to reopen conversations with `session/resume`.
 */
const SESSIONS_KEY = 'sessions';

/**
 * How long the first start, with no saved catalog, waits for `agy` to list its models before going on without them,
 * in milliseconds. The read carries on in the background and registers them when it ends.
 */
const FIRST_DISCOVERY_TIMEOUT = 20_000;

/**
 * The events that tell a manual compaction from one OpenCode starts on its own, and when it is over.
 */
const COMPACTION_EVENTS = ['session.compaction.started', 'session.compaction.ended', 'session.compaction.failed'] as const;

/**
 * The events that say OpenCode stopped running a session: a turn parked on a bridged tool is then cancelled, since no
 * model call will bring the tool's result back.
 */
const EXECUTION_EVENTS = ['session.execution.interrupted', 'session.execution.failed', 'session.execution.succeeded'] as const;

/**
 * The event that says an OpenCode session is gone: its ACP session closes, which stops its tools bridge server, and
 * its saved ACP session ID is dropped.
 */
const DELETION_EVENTS = ['session.deleted'] as const;

/**
 * Live inputs that can disappear from the model prompt after an automatic compaction.
 */
const INPUT_EVENTS = [
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.inbox.cancelled',
  'session.synthetic',
  'session.skill.activated',
] as const;

/**
 * Scopes model hooks to Antigravity. The model-independent inbox and tool hooks only record local state.
 */
const HOOK_OPTIONS = {
  providerID: PROVIDER_ID,
} as const;

/**
 * Creates the plugin's `setup` for a bridge entry: the script `agy` runs with `node` from `PATH` as the tools bridge's
 * MCP server. Plugins themselves run inside the OpenCode binary (on Bun), so the bridge names `node` explicitly rather
 * than `process.execPath`. `src/index.ts` passes the bundle's own path; tests pass `tests/fixtures/mcp-bridge.ts`.
 *
 * @param bridgeEntry The absolute path of the script that runs the bridge's MCP server.
 *
 * @returns The `setup` of the OpenCode server plugin.
 */
export function createSetup(bridgeEntry: string): (context: Plugin.Context) => Promise<() => Promise<void>> {
  const bridge: BridgeLaunch = {
    command: 'node',
    args: [bridgeEntry],
  };

  return (context) => setup(context, bridge);
}

/**
 * Sets the plugin up in one OpenCode location: the `antigravity` provider, the language models behind it, and the
 * session hooks that keep `agy` to interactive turns (see the terms-of-service section of AGENTS.md).
 */
async function setup(context: Plugin.Context, bridge: BridgeLaunch): Promise<() => Promise<void>> {
  const options = readOptions(context.options);

  // Every location of this OpenCode server shares one `agy`: its sessions name their own directories.
  const lease = acquireAgyRuntime({
    process: {
      command: options.command,
      args: [...DEFAULT_AGY_ARGS, ...options.args],
      cwd: homedir(),
      ...(options.autoCompact === undefined ? {} : { extraEnv: { [AUTO_COMPACT_ENV]: options.autoCompact } }),
    },
    log,
    idleTimeout: options.idleTimeout,
    ...(options.tools ? { bridge, toolsPrompt: options.toolsPrompt, catalogLimit: options.catalogLimit } : {}),
  });

  const { runtime } = lease;

  const requestPermission: RequestPermission = async (request, sessionID) => {
    // A call to the bridge only hands the tool to OpenCode, which applies its own rules when it runs it.
    if (isBridgedToolName(request.toolCall.name, runtime.offered(sessionID))) {
      return answerPermission(request.options, true);
    }

    const check = permissionCheckFor(request);

    try {
      await context.permission.assert({
        sessionID,
        action: check.action,
        resources: [...check.resources],
        metadata: { ...check.metadata },
      });

      return answerPermission(request.options, true);
    } catch (error: unknown) {
      log(`${check.action} refused`, error);

      return answerPermission(request.options, false);
    }
  };

  const excludedTool = toolMatcher(options.excludeTools);

  // Read when a new session gets the bridge, not now: plugins register their tools late.
  const toolRegistry = async () => (await context.tool.list()).map(toRegistryTool).filter((tool) => !excludedTool(tool));

  const attachments = createAttachments();
  const pending = createPendingStore();
  const languageModels = new Map<string, LanguageModel>();
  const savedSessions = parseSessionMapping(await context.storage.get(SESSIONS_KEY).catch(() => undefined));
  const provisionalTitles = new Map<string, string>();
  const knownAgyTitles = new Map<string, string>();
  const syncedTitles = new Set<string>();

  // Session mapping saves apply one at a time, so an older write never overwrites a newer one.
  let savingSessions = Promise.resolve();

  function savedSessionId(sessionID: string): string | undefined {
    return savedSessions.get(sessionID);
  }

  function learnSessionId(sessionID: string, agySessionId: string): void {
    if (rememberSession(savedSessions, sessionID, agySessionId)) {
      saveSessions();
    }
  }

  function saveSessions(): void {
    const snapshot = Object.fromEntries(savedSessions);

    const write = async () => {
      try {
        await context.storage.set(SESSIONS_KEY, snapshot);
      } catch (error: unknown) {
        log('could not save the agy session mapping', error);
      }
    };

    savingSessions = savingSessions.then(write);
  }

  const languageModel = (modelId: string): LanguageModel => {
    let model = languageModels.get(modelId);

    if (!model) {
      model = createLanguageModel(modelId, {
        runtime,
        pending,
        directory: context.location.directory,
        tools: options.tools,
        models: options.models,
        toolRegistry,
        excludedTool,
        requestPermission,
        stageFile: attachments.write,
        onContextWindow: learnContextWindow,
        savedSessionId,
        onSessionId: learnSessionId,
        onTurnEnd: readAgyTitle,
      });
      languageModels.set(modelId, model);
    }

    return model;
  };

  const saved = parseCatalog(await context.storage.get(CATALOG_KEY).catch(() => undefined), options.models);

  let catalog = saved;
  let models: readonly Model.Info[] = saved ? toModels(saved) : [];

  const compactionReasons = createCompactionReasons();

  // OpenCode sends `default` when no variant is chosen: only `agy`'s own levels are passed on.
  let thoughtLevels = new Set(saved?.thoughtLevels);

  // Catalog changes apply one at a time, so a slower reload or save never overwrites a newer one.
  let applying = Promise.resolve();

  function apply(next: AgyCatalog): Promise<void> {
    const changed = JSON.stringify(next) !== JSON.stringify(catalog);

    catalog = next;

    if (!changed) {
      return applying;
    }

    const write = async () => {
      models = toModels(next);
      thoughtLevels = new Set(next.thoughtLevels);

      try {
        await context.provider.reload();
        await context.storage.set(CATALOG_KEY, {
          models: next.models.map((model) => ({ ...model })),
          thoughtLevels: [...next.thoughtLevels],
        });
      } catch (error: unknown) {
        log('could not register the models agy offers', error);
      }
    };

    applying = applying.then(write);

    return applying;
  }

  function learnCatalog(next: AgyCatalog): void {
    void apply(keepContextWindows(limitCatalog(next, options.models), catalog));
  }

  function learnContextWindow(modelId: string, contextWindow: number): void {
    const next = catalog && withContextWindow(catalog, modelId, contextWindow);

    if (next) {
      void apply(next);
    }
  }

  function sdkCallback(input: AISDKHooks['sdk']): void {
    input.sdk = { languageModel };
  }

  function languageCallback(input: AISDKHooks['language']): void {
    input.language = languageModel(input.model.id);
  }

  function promptCallback(event: SessionHooks['prompt']): void {
    if (event.delivery !== 'queue') {
      pending.expectPrompt(event.sessionID, event.messageID);
    }
  }

  function toolExecuteAfterCallback(event: ToolHooks['execute.after']): void {
    if (event.id.startsWith(BRIDGED_CALL_PREFIX)) {
      pending.recordToolResult(event.sessionID, { toolCallId: event.id, result: toHookToolResult(event) });
    }
  }

  async function modelRequestCallback(event: SessionHooks['model.request']): Promise<void> {
    if (event.kind === 'generate') {
      throw new Error('Antigravity serves your own turns only, not background generation');
    }

    if (event.kind === 'primary') {
      const session = await context.session.get({ sessionID: event.sessionID });

      if (session.parentID) {
        throw new Error('Antigravity serves your own turns only, not subagents');
      }
    }

    event.headers[SESSION_HEADER] = event.sessionID;

    if (event.model.variant && thoughtLevels.has(event.model.variant)) {
      event.headers[VARIANT_HEADER] = event.model.variant;
    }
  }

  async function syncTitle(sessionID: string, title: string): Promise<void> {
    if (syncedTitles.has(sessionID)) {
      return;
    }

    const provisional = provisionalTitles.get(sessionID);

    if (provisional === undefined) {
      knownAgyTitles.set(sessionID, title);

      return;
    }

    syncedTitles.add(sessionID);

    try {
      const current = await context.session.get({ sessionID });
      const currentTitle = current.title?.trim() ?? '';

      if (currentTitle.length > 0 && currentTitle !== provisional && currentTitle !== FALLBACK_TITLE) {
        provisionalTitles.delete(sessionID);

        return;
      }

      await context.session.update({ sessionID, title });

      provisionalTitles.delete(sessionID);
    } catch (error: unknown) {
      syncedTitles.delete(sessionID);
      log('could not update the session title from agy', error);
    }
  }

  function learnTitle(sessionID: string, title: string): void {
    void syncTitle(sessionID, title);
  }

  function readAgyTitle(sessionID: string, session: AgySession): void {
    if (syncedTitles.has(sessionID) || !provisionalTitles.has(sessionID)) {
      return;
    }

    const fetchTitle = async () => {
      try {
        const title = await session.title();

        if (title) {
          await syncTitle(sessionID, title);
        }
      } catch (error: unknown) {
        log('could not read the session title from agy', error);
      }
    };

    void fetchTitle();
  }

  async function titleCallback(event: SessionHooks['title']): Promise<void> {
    const agyTitle = knownAgyTitles.get(event.sessionID);

    if (agyTitle) {
      knownAgyTitles.delete(event.sessionID);
      syncedTitles.add(event.sessionID);
      event.result = agyTitle;

      return;
    }

    // `event.messages` holds OpenCode's title prompt, not the conversation: read the session's own messages.
    const messages = await context.session.context({ sessionID: event.sessionID }).catch((error: unknown) => {
      log('could not read the session for its title', error);

      return [];
    });

    const title = titleFrom(messages);

    if (!syncedTitles.has(event.sessionID)) {
      provisionalTitles.set(event.sessionID, title);
    }

    event.result = title;
  }

  async function compactionCallback(event: SessionHooks['compaction']): Promise<void> {
    // Only a compaction the user asked for runs in `agy`: one OpenCode starts on its own, or one whose reason never
    // arrives, is answered here.
    const reason = await compactionReasons.reasonFor(event.sessionID, COMPACTION_REASON_TIMEOUT);

    if (reason === 'manual') {
      pending.clearTurn(event.sessionID);
    }

    const savedId = reason === 'manual' ? savedSessionId(event.sessionID) : undefined;

    const session =
      reason === 'manual'
        ? (runtime.existing(event.sessionID) ??
          (savedId ? runtime.session(event.sessionID, context.location.directory, requestPermission, savedId) : undefined))
        : undefined;

    if (!session) {
      event.result = { summary: COMPACTION_SUMMARY };

      return;
    }

    const resolved = await session;

    learnSessionId(event.sessionID, resolved.id);

    // A turn parked on an OpenCode tool ends first: `/compact` runs as a turn of its own.
    await runtime.turns.close(event.sessionID);

    const compaction = await compactAgySession(resolved);

    event.result = {
      summary: compaction.text.length > 0 ? `${AGY_COMPACTION_SUMMARY}\n\n${compaction.text}` : AGY_COMPACTION_SUMMARY,
      metadata: { antigravity: { compacted: true, contextTokens: compaction.contextTokens } },
    };
  }

  async function forgetSession(sessionID: string): Promise<void> {
    pending.clear(sessionID);
    provisionalTitles.delete(sessionID);
    knownAgyTitles.delete(sessionID);
    syncedTitles.delete(sessionID);

    if (savedSessions.delete(sessionID)) {
      saveSessions();
    }

    // A turn still open (parked on a tool nobody will answer now) ends before its ACP session closes.
    await runtime.turns.close(sessionID);
    await runtime.forget(sessionID);
  }

  // OpenCode publishes why a compaction starts right before it runs the hook; the event reaches plugins just after.
  const watchEvents = async () => {
    try {
      const events = context.event.subscribe({
        types: [...COMPACTION_EVENTS, ...EXECUTION_EVENTS, ...DELETION_EVENTS, ...INPUT_EVENTS],
        signal: stopEvents.signal,
      });

      for await (const event of events) {
        if (event.type === 'session.compaction.started') {
          compactionReasons.started(event.data.sessionID, event.data.reason);
        } else if (event.type === 'session.compaction.ended' || event.type === 'session.compaction.failed') {
          compactionReasons.finished(event.data.sessionID);
        } else if (event.type === 'session.deleted') {
          void forgetSession(event.data.sessionID);
        } else if (event.type === 'session.inbox.enqueued') {
          const { sessionID, inboxID, item } = event.data;

          if (item.type === 'user') {
            const { text, skills, files } = item.payload;

            pending.enqueue(sessionID, inboxID, { kind: 'user', text, skills, files });
          } else if (item.type === 'synthetic') {
            pending.enqueue(sessionID, inboxID, { kind: 'text', text: item.payload.text });
          }
        } else if (event.type === 'session.inbox.delivered') {
          pending.deliver(event.data.sessionID, event.data.inboxID);
        } else if (event.type === 'session.inbox.cancelled') {
          pending.cancel(event.data.sessionID, event.data.inboxID);
        } else if (event.type === 'session.synthetic' || event.type === 'session.skill.activated') {
          pending.addDelivered(event.data.sessionID, { kind: 'text', text: event.data.text });
        } else {
          pending.clearTurn(event.data.sessionID);
          runtime.turns.interrupt(event.data.sessionID);
        }
      }
    } catch (error: unknown) {
      if (!stopEvents.signal.aborted) {
        log('stopped following session events; every compaction stays local', error);
      }
    }
  };

  // Every session `agy` opens sends the catalog again: a saved one is refreshed by the first real turn.
  const stopWatching = runtime.watchCatalog(learnCatalog);
  const stopWatchingTitles = runtime.watchTitles(learnTitle);

  const stopEvents = new AbortController();

  void watchEvents();

  const transform = (editor: ProviderEditor) => {
    editor.add({
      info: {
        id: toProviderId(PROVIDER_ID),
        name: 'Antigravity',
        activation: 'enabled',
        package: PROVIDER_PACKAGE,
      },
      models,
    });
  };

  try {
    await context.provider.transform(transform);
    await context.aisdk.hook('sdk', sdkCallback, HOOK_OPTIONS);
    await context.aisdk.hook('language', languageCallback, HOOK_OPTIONS);
    await context.session.hook('model.request', modelRequestCallback, HOOK_OPTIONS);
    await context.session.hook('title', titleCallback, HOOK_OPTIONS);
    await context.session.hook('compaction', compactionCallback, HOOK_OPTIONS);
    await context.session.hook('retry', retryCallback, HOOK_OPTIONS);
    await context.session.hook('prompt', promptCallback);

    if (options.tools) {
      await context.tool.hook('execute.after', toolExecuteAfterCallback);
    }
  } catch (error: unknown) {
    stopWatching();
    stopWatchingTitles();

    stopEvents.abort();
    pending.dispose();

    await Promise.all([lease.release(), attachments.dispose()]);

    throw error;
  }

  if (!saved) {
    // Nothing saved: `agy` must start now to list its models. A request made right after start would find no model,
    // so wait, within reason; the read carries on in the background and registers them when it ends.
    const discovery = runtime
      .catalog()
      .then((read) => apply(keepContextWindows(limitCatalog(read, options.models), catalog)))
      .catch((error: unknown) => log('could not read the models agy offers', error));

    await Promise.race([discovery, delay(FIRST_DISCOVERY_TIMEOUT)]);
  }

  return async () => {
    stopWatching();
    stopWatchingTitles();

    stopEvents.abort();
    pending.dispose();

    await Promise.all([lease.release(), attachments.dispose()]);
  };
}

function retryCallback(event: SessionHooks['retry']): void {
  // A retry would send the turn to agy again: one the user did not ask for, after agy may have run tools already.
  event.decision = { retry: false };
}

function toModels(catalog: AgyCatalog): readonly Model.Info[] {
  return catalog.models.map((model) => toModelInfo(model, catalog.thoughtLevels));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds).unref();
  });
}

function log(message: string, detail?: unknown): void {
  console.warn(`[antigravity] ${message}`, detail ?? '');
}

function titleFrom(messages: SessionMessages): string {
  for (const message of messages) {
    const text = message.type === 'user' ? message.text.trim() : '';

    if (text.length > 0) {
      return text.length > TITLE_LENGTH ? `${text.slice(0, TITLE_LENGTH - 1)}…` : text;
    }
  }

  return FALLBACK_TITLE;
}
