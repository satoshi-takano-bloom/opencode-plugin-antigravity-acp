import { connectAgyClient } from '../../acp/client/client.ts';
import { createToolBridge } from '../../mcp/bridge/bridge.ts';
import { readCatalog, selectOptionsOf } from '../../opencode/models/models.ts';
import { MODEL_OPTION_ID } from '../../opencode/models/models.types.ts';
import { withCodemodeCatalog } from '../../opencode/tools/tools.ts';
import { CATALOG_LIMIT, TOOLS_RULES } from '../../opencode/tools/tools.types.ts';
import { createTurnRunner } from '../../opencode/turn-runner/turn-runner.ts';
import { spawnAgy } from '../process/process.ts';

import type { AgyClient } from '../../acp/client/client.types.ts';
import type { BridgeTool } from '../../mcp/bridge/bridge.types.ts';
import type { AgyCatalog } from '../../opencode/models/models.types.ts';
import type { RegistryTool, ToolRegistry } from '../../opencode/tools/tools.types.ts';
import type {
  AgyConnection,
  AgyRuntime,
  AgyRuntimeOptions,
  AgySession,
  RequestPermission,
  SessionActivity,
} from './runtime.types.ts';
import type {
  InitializeResponse,
  McpServer,
  NewSessionRequest,
  SessionConfigOption,
  SessionUpdate,
} from '@agentclientprotocol/sdk';

/**
 * How long listing a session's tools waits for OpenCode's tool registry before it builds the Code Mode catalog without
 * its groups, in milliseconds.
 */
const REGISTRY_TIMEOUT = 2_000;

/**
 * No tools bridged.
 */
const NONE: ReadonlySet<string> = new Set();

/**
 * Creates the runtime. Nothing starts until the first call that needs `agy`.
 *
 * @param options How to start `agy acp` and where its diagnostics go.
 *
 * @returns The runtime.
 */
export function createAgyRuntime(options: AgyRuntimeOptions): AgyRuntime {
  /**
   * Turn listeners by ACP session ID, and the OpenCode session each belongs to.
   */
  const listeners = new Map<string, (update: SessionUpdate) => void>();
  const owners = new Map<string, string>();

  /**
   * Each OpenCode session's permission handler: the one of the latest call for the session, kept while the session is
   * open or opening. OpenCode sets the plugin up again when it reloads its config, while the session stays open here;
   * the handler of the earlier setup stops answering then.
   */
  const permissions = new Map<string, RequestPermission>();
  const sessions = new Map<string, Promise<AgySession>>();
  const knownSessions = new Map<string, string>();
  const catalogListeners = new Set<(catalog: AgyCatalog) => void>();
  const titleListeners = new Set<(sessionID: string, title: string) => void>();

  const idleTimeout = options.idleTimeout ?? 0;

  // OpenCode sessions whose ACP session got the bridge in this `agy` process: only theirs are bridged calls.
  const bridgedSessions = new Set<string>();

  // Each OpenCode session's tool registry reader (its location's), for the Code Mode catalog.
  const registries = new Map<string, ToolRegistry>();

  // Each open session's operations in flight and its idle close, by OpenCode session.
  const activity = new Map<string, SessionActivity>();

  // ACP sessions being closed, by OpenCode session: reopening one waits for its `session/close` first.
  const closing = new Map<string, Promise<void>>();

  // Turns outlive a model call when `agy` calls OpenCode's tools through the bridge; without `bridge`, none is offered.
  const turns = createTurnRunner({ ...options.turns, offered });

  const bridge =
    options.bridge &&
    createToolBridge({
      launch: options.bridge,
      onCall: (call) => turns.call(call.sessionID, call),
      describe,
      log: options.log,
    });

  // Whether the bridge listens; when it cannot start, `agy` runs without it.
  let bridgeReady = false;

  let connection: Promise<AgyConnection> | undefined;
  let catalog: Promise<AgyCatalog> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let activeOperations = 0;

  // Which process the current state belongs to, so the exit of an older one does not clear it.
  let generation = 0;

  function clearIdleTimer(): void {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  function scheduleIdle(): void {
    clearIdleTimer();

    const current = connection;

    if (idleTimeout <= 0 || activeOperations > 0 || !current) {
      return;
    }

    idleTimer = setTimeout(() => {
      idleTimer = undefined;

      void closeIdle(current);
    }, idleTimeout);

    idleTimer.unref();
  }

  async function track<T>(operation: () => Promise<T>): Promise<T> {
    activeOperations += 1;
    clearIdleTimer();

    try {
      return await operation();
    } finally {
      activeOperations -= 1;
      scheduleIdle();
    }
  }

  function activityOf(sessionID: string): SessionActivity {
    let state = activity.get(sessionID);

    if (!state) {
      state = { active: 0, timer: undefined };
      activity.set(sessionID, state);
    }

    return state;
  }

  function clearActivity(sessionID: string): void {
    clearTimeout(activity.get(sessionID)?.timer);
    activity.delete(sessionID);
  }

  // Arms the session's idle close once nothing of it runs; a state no longer current (its session closed) stays off.
  function scheduleSessionIdle(sessionID: string, state: SessionActivity): void {
    clearTimeout(state.timer);

    state.timer = undefined;

    if (state.active > 0 || activity.get(sessionID) !== state) {
      return;
    }

    if (!sessions.has(sessionID)) {
      activity.delete(sessionID);

      return;
    }

    if (idleTimeout <= 0) {
      return;
    }

    state.timer = setTimeout(() => {
      state.timer = undefined;
      options.log('agy session idle; closing it', sessionID);

      void release(sessionID);
    }, idleTimeout);

    state.timer.unref();
  }

  // An operation of one session: it keeps both the session and `agy` from closing while it runs.
  async function busy<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
    const state = activityOf(sessionID);

    state.active += 1;
    clearTimeout(state.timer);
    state.timer = undefined;

    try {
      return await track(operation);
    } finally {
      state.active -= 1;
      scheduleSessionIdle(sessionID, state);
    }
  }

  // Closes the session's ACP session, which stops its bridge server, and keeps its ACP ID so the next turn resumes it.
  // Not an operation of `agy`: closing an idle session never delays closing an idle process.
  function release(sessionID: string): Promise<void> {
    const session = sessions.get(sessionID);
    const current = connection;

    clearActivity(sessionID);

    // Dropped now, not once `session/close` ends: a call that reopens the session meanwhile records its own handler.
    permissions.delete(sessionID);

    if (!session || !current) {
      return closing.get(sessionID) ?? Promise.resolve();
    }

    sessions.delete(sessionID);
    bridgedSessions.delete(sessionID);

    const closeAcp = async () => {
      try {
        const [{ client }, { id }] = await Promise.all([current, session]);

        owners.delete(id);
        listeners.delete(id);

        await client.closeSession({ sessionId: id });
      } catch (error: unknown) {
        // Once `agy` itself is gone (idle, exited, disposed), so is the session: nothing to report.
        if (connection === current) {
          options.log('could not close the agy session', error);
        }
      }
    };

    const closed = closeAcp().finally(() => {
      if (closing.get(sessionID) === closed) {
        closing.delete(sessionID);
      }
    });

    closing.set(sessionID, closed);

    return closed;
  }

  function reset(): void {
    clearIdleTimer();
    connection = undefined;
    listeners.clear();

    // Only the sessions that were open: one still opening keeps its handler for the `agy` it opens in.
    for (const sessionID of owners.values()) {
      permissions.delete(sessionID);
    }

    owners.clear();
    sessions.clear();
    bridgedSessions.clear();

    for (const state of activity.values()) {
      clearTimeout(state.timer);
    }

    activity.clear();
  }

  function appendText(): string | undefined {
    const setting = options.toolsPrompt ?? false;

    if (typeof setting === 'string') {
      return setting;
    }

    return setting ? TOOLS_RULES : undefined;
  }

  // What `agy` reads in `tools/list`, each time it starts the bridge's server for a session: `execute`'s description
  // carries the Code Mode catalog, so a session resumed later or in another process sees the tools registered since.
  async function describe(sessionID: string, tools: readonly BridgeTool[]): Promise<readonly BridgeTool[]> {
    if ((options.toolsPrompt ?? false) === false || !tools.some((tool) => tool.name === 'execute')) {
      return tools;
    }

    return withCodemodeCatalog(tools, await readRegistry(registries.get(sessionID)), options.catalogLimit ?? CATALOG_LIMIT);
  }

  // The registry is read each time (plugins register late), within `REGISTRY_TIMEOUT`; without it the catalog leaves
  // out the groups.
  async function readRegistry(registry: ToolRegistry | undefined): Promise<readonly RegistryTool[] | undefined> {
    if (!registry) {
      return undefined;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), REGISTRY_TIMEOUT);
    });

    try {
      return await Promise.race([registry(), timeout]);
    } catch (error: unknown) {
      options.log('could not read OpenCode tool registry; the Code Mode catalog leaves out its groups', error);

      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  function offered(sessionID: string): ReadonlySet<string> {
    return bridge && bridgedSessions.has(sessionID) ? bridge.offered(sessionID) : NONE;
  }

  async function closeIdle(current: Promise<AgyConnection>): Promise<void> {
    generation += 1;
    reset();

    options.log('agy acp idle; closing process');

    const { agy, client } = await current;

    client.close();
    agy.kill();
  }

  function announce(configOptions: readonly SessionConfigOption[] | null | undefined): AgyCatalog {
    const read = readCatalog(configOptions);

    if (read.models.length > 0) {
      for (const listener of catalogListeners) {
        listener(read);
      }
    }

    return read;
  }

  async function start(): Promise<AgyConnection> {
    try {
      await bridge?.start();

      bridgeReady = bridge !== undefined;
    } catch (error: unknown) {
      bridgeReady = false;
      options.log('the tools bridge could not start; agy runs without OpenCode tools', error);
    }

    const agy = spawnAgy({
      ...options.process,
      onStderr: (text) => options.log('agy stderr', text.trimEnd()),
    });

    generation += 1;

    const started = generation;

    const watchExit = async () => {
      try {
        options.log('agy acp exited', await agy.exited);
      } catch (error: unknown) {
        options.log('agy acp could not start', error);
      }

      if (generation === started) {
        reset();
      }
    };

    void watchExit();

    try {
      const client = await connectAgyClient(agy.stream, {
        onSessionUpdate: ({ sessionId, update }) => {
          if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string') {
            const title = update.title.trim();
            const owner = owners.get(sessionId);

            if (title.length > 0 && owner !== undefined) {
              for (const listener of titleListeners) {
                listener(owner, title);
              }
            }
          }

          listeners.get(sessionId)?.(update);
        },
        requestPermission: (request, signal) => {
          const owner = owners.get(request.sessionId);
          const decide = owner === undefined ? undefined : permissions.get(owner);

          // An ACP session this runtime no longer has, or one that is closing, has nobody to decide for it.
          if (owner === undefined || !decide) {
            return Promise.resolve({ outcome: { outcome: 'cancelled' } });
          }

          return decide(request, owner, signal);
        },
      });

      return { agy, client };
    } catch (error: unknown) {
      agy.kill();

      throw error;
    }
  }

  function connect(): Promise<AgyConnection> {
    connection ??= start().catch((error: unknown) => {
      reset();

      throw error;
    });

    return connection;
  }

  function bind(
    client: AgyClient,
    sessionID: string,
    id: string,
    cwd: string,
    configOptions: readonly SessionConfigOption[] | null | undefined,
  ) {
    const values = new Map<string, string>();
    const offeredOptions = new Map<string, ReadonlySet<string>>();

    function syncOptions(next: readonly SessionConfigOption[] | null | undefined): void {
      values.clear();
      offeredOptions.clear();

      for (const option of next ?? []) {
        if (option.type === 'select') {
          values.set(option.id, option.currentValue);
          offeredOptions.set(option.id, new Set(selectOptionsOf(option).map((entry) => entry.value)));
        }
      }
    }

    syncOptions(configOptions);

    const session: AgySession = {
      id,
      configure: (configId, value) =>
        busy(sessionID, async () => {
          if (values.get(configId) === value) {
            return;
          }

          if (configId !== MODEL_OPTION_ID && offeredOptions.size > 0 && !offeredOptions.get(configId)?.has(value)) {
            return;
          }

          const updated = await client.setConfigOption({ sessionId: id, configId, value });

          if (updated.configOptions.length > 0) {
            syncOptions(updated.configOptions);
          } else {
            values.set(configId, value);
          }
        }),
      prompt: (prompt, onUpdate, signal) =>
        busy(sessionID, async () => {
          listeners.set(id, onUpdate);

          try {
            return await client.prompt({ sessionId: id, prompt: [...prompt] }, signal);
          } finally {
            if (listeners.get(id) === onUpdate) {
              listeners.delete(id);
            }
          }
        }),
      title: () =>
        busy(sessionID, async () => {
          const { sessions: listed } = await client.listSessions({ cwd });

          const match = listed.find((entry) => entry.sessionId === id);
          const trimmed = match?.title?.trim();

          return trimmed && trimmed.length > 0 ? trimmed : undefined;
        }),
    };

    return session;
  }

  async function open(
    sessionID: string,
    cwd: string,
    resumeId: string | undefined,
    tools: readonly BridgeTool[],
    isCurrent: () => boolean,
  ): Promise<AgySession> {
    return busy(sessionID, async () => {
      // A session closed a moment ago (idle) is resumed only once `agy` has closed it.
      await closing.get(sessionID);

      const { client } = await connect();

      const savedId = knownSessions.get(sessionID) ?? resumeId;
      const mcpServers: McpServer[] = bridge && bridgeReady && tools.length > 0 ? [bridge.server(sessionID)] : [];

      // A new session with the bridge gets the tools' rules at the end of `agy`'s system prompt. Only on `session/new`:
      // the session keeps the text, and `session/resume` with it would add a second copy (agy 1.5.20).
      const append = mcpServers.length > 0 && appendsSystemPrompt(client.agent) ? appendText() : undefined;

      const created: Omit<NewSessionRequest, 'cwd'> = {
        mcpServers,
        ...(append === undefined ? {} : { _meta: { antigravity: { systemPrompt: { append } } } }),
      };

      let id: string;
      let configOptions: readonly SessionConfigOption[] | null | undefined;
      let isNewSession = false;

      if (savedId) {
        try {
          const resumed = await client.resumeSession({ sessionId: savedId, cwd, mcpServers });

          id = savedId;
          configOptions = resumed.configOptions;
        } catch (error: unknown) {
          options.log('could not resume agy session; starting a new one', error);

          const opened = await client.newSession({ cwd, ...created });

          id = opened.sessionId;
          configOptions = opened.configOptions;
          isNewSession = true;
        }
      } else {
        const opened = await client.newSession({ cwd, ...created });

        id = opened.sessionId;
        configOptions = opened.configOptions;
        isNewSession = true;
      }

      if (isCurrent()) {
        knownSessions.set(sessionID, id);
        owners.set(id, sessionID);

        if (mcpServers.length > 0) {
          bridgedSessions.add(sessionID);
        }
      }

      // Only a fresh session lists the default model's full option catalog; a resumed session carries only its active model's options.
      if (isNewSession) {
        announce(configOptions);
      }

      return bind(client, sessionID, id, cwd, configOptions);
    });
  }

  async function readAgyCatalog(): Promise<AgyCatalog> {
    return track(async () => {
      const { client } = await connect();

      const created = await client.newSession({ cwd: options.process.cwd, mcpServers: [] });

      await client.closeSession({ sessionId: created.sessionId });

      return announce(created.configOptions);
    });
  }

  return {
    catalog: () => {
      catalog ??= readAgyCatalog().catch((error: unknown) => {
        catalog = undefined;

        throw error;
      });

      return catalog;
    },
    watchCatalog: (listener) => {
      catalogListeners.add(listener);

      return () => {
        catalogListeners.delete(listener);
      };
    },
    watchTitles: (listener) => {
      titleListeners.add(listener);

      return () => {
        titleListeners.delete(listener);
      };
    },
    session: (sessionID, cwd, requestPermission, resumeId, tools = [], registry) => {
      bridge?.setTools(sessionID, tools);
      permissions.set(sessionID, requestPermission);

      if (registry) {
        registries.set(sessionID, registry);
      }

      let session = sessions.get(sessionID);

      // Asking for an open session restarts its idle close: the turn that asked configures and prompts it next.
      const state = activity.get(sessionID);

      if (session && state) {
        scheduleSessionIdle(sessionID, state);
      }

      if (!session) {
        let opened: Promise<AgySession> | undefined;

        const isCurrent = () => sessions.get(sessionID) === opened;

        opened = open(sessionID, cwd, resumeId, tools, isCurrent);

        session = opened;
        sessions.set(sessionID, opened);

        opened.catch(() => {
          if (isCurrent()) {
            sessions.delete(sessionID);
            permissions.delete(sessionID);
            clearActivity(sessionID);
          }
        });
      }

      return session;
    },
    existing: (sessionID) => {
      return sessions.get(sessionID);
    },
    offered,
    turns,
    forget: async (sessionID) => {
      knownSessions.delete(sessionID);
      registries.delete(sessionID);

      await release(sessionID);
    },
    dispose: async () => {
      const current = connection;

      reset();
      generation += 1;
      catalog = undefined;

      knownSessions.clear();
      catalogListeners.clear();
      titleListeners.clear();

      turns.dispose();

      if (current) {
        const { agy, client } = await current.catch(() => ({ agy: undefined, client: undefined }));

        client?.close();
        agy?.kill();
      }

      await bridge?.dispose();
    },
  };
}

/**
 * Whether `agy` takes `_meta.antigravity.systemPrompt.append` on `session/new`: it says so in `initialize`
 * (`agentCapabilities._meta.antigravity.systemPrompt.append`, agy 1.5.20).
 */
function appendsSystemPrompt(agent: InitializeResponse): boolean {
  return fieldOf(fieldOf(fieldOf(agent.agentCapabilities?._meta, 'antigravity'), 'systemPrompt'), 'append') === true;
}

function fieldOf(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}
