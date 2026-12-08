import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

import { SESSION_HEADER, VARIANT_HEADER } from '../../opencode/language-model/language-model.types.ts';
import { TOOLS_PROMPT } from '../../opencode/tools/tools.types.ts';

import { createSetup } from './setup.ts';

import type { CallOptions, LanguageModel, StreamPart } from '../../opencode/ai-sdk/ai-sdk.types.ts';
import type { RegisteredHooks, SetupEvent } from './setup.types.ts';
import type { Plugin } from '@opencode/plugin';
import type { AISDKHooks } from '@opencode/plugin/promise/aisdk';
import type { SessionHooks } from '@opencode/plugin/promise/session';
import type { ToolHooks } from '@opencode/plugin/promise/tool';

const FAKE_AGY = fileURLToPath(new URL('../../../tests/fixtures/fake-agy.ts', import.meta.url));
const SDK_URL = import.meta.resolve('@agentclientprotocol/sdk');
const MCP_BRIDGE = fileURLToPath(new URL('../../../tests/fixtures/mcp-bridge.ts', import.meta.url));

const setup = createSetup(MCP_BRIDGE);

const DIRECTORY = realpathSync(tmpdir());
const BIN_DIR = mkdtempSync(join(DIRECTORY, 'opencode-setup-test-'));

function makeExecutable(name: string, script: string): string {
  const path = join(BIN_DIR, name);

  writeFileSync(path, script, 'utf8');
  chmodSync(path, 0o755);

  return path;
}

const FAKE_AGY_BIN = makeExecutable(
  'fake-agy',
  `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_AGY)} "$@"\n`,
);

const QUIET_AGY_SCRIPT = join(BIN_DIR, 'quiet-agy.mjs');

writeFileSync(
  QUIET_AGY_SCRIPT,
  `import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(SDK_URL)};

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));

agent()
  .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION }))
  .onRequest('session/new', () => ({ sessionId: 'quiet-1', configOptions: [] }))
  .onRequest('session/resume', () => ({ configOptions: [] }))
  .onRequest('session/close', () => ({}))
  .onRequest('session/set_config_option', () => ({ configOptions: [] }))
  .onRequest('session/prompt', async ({ params, client }) => {
    await client.notify('session/update', {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'usage_update', used: 10, size: 1000 },
    });
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
`,
  'utf8',
);

const QUIET_AGY_BIN = makeExecutable(
  'quiet-agy',
  `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(QUIET_AGY_SCRIPT)} "$@"\n`,
);

afterAll(() => {
  rmSync(BIN_DIR, { recursive: true, force: true });
});

const cleanups: Array<() => Promise<void>> = [];

/**
 * Silences `console.warn`, which the plugin logs through: what tests expect (a refused permission, agy's stderr) and
 * what lands after a test (agy's exit, once its process is killed). Tests that check a log spy on it again.
 */
function silenceWarnings(): void {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

beforeAll(silenceWarnings);

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();

    await cleanup?.();
  }

  vi.restoreAllMocks();
  silenceWarnings();
});

function createHarness(
  overrides: {
    options?: Record<string, unknown>;
    initialStorage?: Record<string, unknown>;
    failStorageGet?: boolean;
    failStorageSet?: boolean;
    failTransform?: boolean;
    failReload?: boolean;
    registered?: unknown[];
  } = {},
) {
  const storage = new Map<string, unknown>(Object.entries(overrides.initialStorage ?? {}));
  const addedProviders: unknown[] = [];
  const aisdkHooks: RegisteredHooks<AISDKHooks> = {};

  const sessionHooks: RegisteredHooks<SessionHooks, 'model.request' | 'title' | 'compaction'> = {};

  const toolHooks: RegisteredHooks<ToolHooks> = {};

  let allowPermission = true;
  let parentID: string | undefined;
  let sessionTitle: string | undefined;
  let failSessionUpdate = false;
  let sessionMessages: Array<{ type: string; text?: string }> | Error = [];
  let reloads = 0;

  const updatedTitles: Array<{ sessionID: string; title: string | undefined }> = [];

  const eventQueue: SetupEvent[] = [];

  let subscribed: ReadonlySet<string> = new Set();
  let nextEvent: ((result: IteratorResult<SetupEvent>) => void) | undefined;
  let rejectEvent: ((error: Error) => void) | undefined;

  const context = {
    options: {
      command: FAKE_AGY_BIN,
      args: [],
      idleTimeout: 0,
      ...overrides.options,
    },
    location: { directory: DIRECTORY },
    storage: {
      get: (key: string) =>
        overrides.failStorageGet ? Promise.reject(new Error('storage get failed')) : Promise.resolve(storage.get(key)),
      set: (key: string, value: unknown) => {
        if (overrides.failStorageSet) {
          return Promise.reject(new Error('storage set failed'));
        }

        storage.set(key, value);

        return Promise.resolve();
      },
    },
    permission: {
      assert: () => (allowPermission ? Promise.resolve() : Promise.reject(new Error('denied'))),
    },
    provider: {
      transform: async (fn: (editor: { add: (provider: unknown) => void }) => void) => {
        if (overrides.failTransform) {
          throw new Error('transform failed');
        }

        fn({ add: (provider) => addedProviders.push(provider) });
      },
      reload: () => {
        if (overrides.failReload) {
          return Promise.reject(new Error('reload failed'));
        }

        reloads += 1;

        return Promise.resolve();
      },
    },
    tool: {
      hook: (name: 'execute.after', callback: (event: ToolHooks['execute.after']) => void) => {
        toolHooks[name] = callback;
      },
      list: () => Promise.resolve(overrides.registered ?? []),
    },
    aisdk: {
      hook: <Name extends keyof AISDKHooks>(name: Name, callback: NonNullable<(typeof aisdkHooks)[Name]>) => {
        aisdkHooks[name] = callback;

        return Promise.resolve();
      },
    },
    session: {
      hook: <Name extends keyof SessionHooks>(name: Name, callback: NonNullable<(typeof sessionHooks)[Name]>) => {
        sessionHooks[name] = callback;

        return Promise.resolve();
      },
      get: () => Promise.resolve({ parentID, title: sessionTitle }),
      update: (input: { sessionID: string; title?: string }) => {
        if (failSessionUpdate) {
          return Promise.reject(new Error('update failed'));
        }

        sessionTitle = input.title;
        updatedTitles.push({ sessionID: input.sessionID, title: input.title });

        return Promise.resolve();
      },
      context: () => (sessionMessages instanceof Error ? Promise.reject(sessionMessages) : Promise.resolve(sessionMessages)),
    },
    event: {
      subscribe: ({ signal, types }: { signal: AbortSignal; types: string[] }) => {
        subscribed = new Set(types);

        return {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              if (signal.aborted) {
                return Promise.reject(new Error('aborted'));
              }

              const queued = eventQueue.shift();

              if (queued) {
                return Promise.resolve({ value: queued, done: false });
              }

              return new Promise<IteratorResult<SetupEvent>>((resolve, reject) => {
                const onAbort = () => {
                  nextEvent = undefined;
                  rejectEvent = undefined;
                  reject(new Error('aborted'));
                };

                signal.addEventListener('abort', onAbort, { once: true });

                nextEvent = (result) => {
                  signal.removeEventListener('abort', onAbort);
                  resolve(result);
                };

                rejectEvent = (error) => {
                  signal.removeEventListener('abort', onAbort);
                  reject(error);
                };
              });
            },
          }),
        };
      },
    },
  } as unknown as Plugin.Context;

  return {
    context,
    storage,
    get reloads() {
      return reloads;
    },
    addedProviders,
    aisdkHooks,
    sessionHooks,
    toolHooks,
    emitEvent: (event: SetupEvent) => {
      if (!subscribed.has(event.type)) {
        return;
      }

      if (nextEvent) {
        const resolve = nextEvent;

        nextEvent = undefined;
        rejectEvent = undefined;
        resolve({ value: event, done: false });
      } else {
        eventQueue.push(event);
      }
    },
    failEvents: (error: Error) => {
      const reject = rejectEvent;

      nextEvent = undefined;
      rejectEvent = undefined;
      reject?.(error);
    },
    setPermissionResult: (allow: boolean) => {
      allowPermission = allow;
    },
    setSessionParent: (next: typeof parentID) => {
      parentID = next;
    },
    setSessionTitle: (next: typeof sessionTitle) => {
      sessionTitle = next;
    },
    setFailSessionUpdate: (fail: boolean) => {
      failSessionUpdate = fail;
    },
    updatedTitles,
    setSessionMessages: (messages: typeof sessionMessages) => {
      sessionMessages = messages;
    },
  };
}

async function collect(stream: ReadableStream<StreamPart>): Promise<StreamPart[]> {
  const parts: StreamPart[] = [];

  for await (const part of stream) {
    parts.push(part);
  }

  return parts;
}

const SKILL_TOOL = {
  type: 'function',
  name: 'skill',
  description: 'Load a skill',
  inputSchema: {
    type: 'object',
  },
} as const;

function textOf(parts: readonly StreamPart[]): string {
  return parts.map((part) => (part.type === 'text-delta' ? part.delta : '')).join('');
}

function languageModelOf(harness: ReturnType<typeof createHarness>): LanguageModel | undefined {
  const input = { model: { id: 'gemini-4-neon' } } as AISDKHooks['language'];

  harness.aisdkHooks.language?.(input);

  return input.language;
}

async function streamText(harness: ReturnType<typeof createHarness>, sessionID: string, text: string): Promise<string> {
  const model = languageModelOf(harness);

  if (!model) {
    throw new Error('missing language model');
  }

  const turn = await model.doStream({
    headers: { [SESSION_HEADER]: sessionID },
    prompt: [{ role: 'user', content: [{ type: 'text', text }] }],
  });

  return textOf(await collect(turn.stream));
}

const checkpoint = '<conversation-checkpoint><recent-context>old private text</recent-context></conversation-checkpoint>';

describe('setup after auto compaction', () => {
  it.each(['synchronous', 'precomputed'])('recovers only delivered input for a %s checkpoint', async (mode) => {
    const harness = createHarness({ options: { tools: false } });
    const sessionID = 'ses_recovery';
    const inboxID = 'message';

    cleanups.push(await setup(harness.context));
    expect(harness.toolHooks['execute.after']).toBeUndefined();
    harness.sessionHooks.prompt?.({ sessionID, messageID: inboxID, delivery: 'steer' } as SessionHooks['prompt']);

    if (mode === 'synchronous') {
      harness.emitEvent({ type: 'session.compaction.started', data: { sessionID, reason: 'auto' } });
      await harness.sessionHooks.compaction?.({ sessionID } as SessionHooks['compaction']);
    }

    const response = streamText(harness, sessionID, checkpoint);

    await new Promise((resolve) => setTimeout(resolve, 2));
    harness.emitEvent({
      type: 'session.inbox.enqueued',
      data: {
        sessionID,
        inboxID,
        item: {
          type: 'user',
          delivery: 'steer',
          payload: {
            text: 'inspect these',
            skills: [{ id: 'guide', name: 'guide', text: 'skill instructions' }],
            files: [
              { mime: 'image/png', source: { type: 'inline' }, data: Buffer.from([1, 2]).toString('base64') },
              {
                name: 'a.pdf',
                mime: 'application/pdf',
                source: { type: 'inline' },
                data: Buffer.from('%PDF').toString('base64'),
              },
              { name: 'a.txt', mime: 'text/plain', source: { type: 'inline' }, data: Buffer.from('note').toString('base64') },
            ],
          },
        },
      },
    });
    harness.emitEvent({ type: 'session.inbox.delivered', data: { sessionID, inboxID } });

    const answer = await response;

    expect(answer).toContain('echo: skill instructions inspect these [image] [resource_link] [resource]');
    expect(answer).not.toContain('old private text');
    await expect(streamText(harness, sessionID, checkpoint)).rejects.toThrow('this request has none');
  });

  it('ignores late events for direct input and retains only queued items across execution end', async () => {
    const harness = createHarness();
    const sessionID = 'ses_direct';

    cleanups.push(await setup(harness.context));
    harness.sessionHooks.prompt?.({ sessionID, messageID: 'direct', delivery: 'steer' } as SessionHooks['prompt']);
    harness.emitEvent({
      type: 'session.inbox.enqueued',
      data: {
        sessionID,
        inboxID: 'later',
        item: {
          type: 'synthetic',
          delivery: 'queue',
          payload: { text: 'next queued' },
        },
      },
    });
    expect(await streamText(harness, sessionID, 'direct')).toContain('echo: direct');

    harness.emitEvent({
      type: 'session.inbox.enqueued',
      data: {
        sessionID,
        inboxID: 'direct',
        item: {
          type: 'user',
          delivery: 'steer',
          payload: { text: 'direct' },
        },
      },
    });
    harness.emitEvent({ type: 'session.inbox.delivered', data: { sessionID, inboxID: 'direct' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(streamText(harness, sessionID, checkpoint)).rejects.toThrow('this request has none');

    harness.emitEvent({ type: 'session.execution.succeeded', data: { sessionID } });
    harness.emitEvent({ type: 'session.inbox.delivered', data: { sessionID, inboxID: 'later' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await streamText(harness, sessionID, checkpoint)).toContain('echo: next queued');
  });

  it('recovers a queued prompt whose enqueue follows a steer turn and whose delivery follows the checkpoint', async () => {
    const harness = createHarness();
    const sessionID = 'ses_queue';
    const inboxID = 'later';

    cleanups.push(await setup(harness.context));
    harness.sessionHooks.prompt?.({ sessionID, messageID: inboxID, delivery: 'queue' } as SessionHooks['prompt']);
    harness.sessionHooks.prompt?.({ sessionID, messageID: 'now', delivery: 'steer' } as SessionHooks['prompt']);
    expect(await streamText(harness, sessionID, 'steer input')).toContain('echo: steer input');

    harness.emitEvent({
      type: 'session.inbox.enqueued',
      data: { sessionID, inboxID, item: { type: 'user', delivery: 'queue', payload: { text: 'queued input' } } },
    });
    harness.emitEvent({ type: 'session.execution.succeeded', data: { sessionID } });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const promoted = streamText(harness, sessionID, checkpoint);

    setImmediate(() => harness.emitEvent({ type: 'session.inbox.delivered', data: { sessionID, inboxID } }));
    await expect(promoted).resolves.toContain('echo: queued input');
    await expect(streamText(harness, sessionID, checkpoint)).rejects.toThrow('this request has none');
  });

  it('does not forward other sessions, cancelled inputs, deleted queues or background commands', async () => {
    const harness = createHarness();
    const sessionID = 'ses_deleted';

    cleanups.push(await setup(harness.context));
    harness.emitEvent({ type: 'session.synthetic', data: { sessionID: 'other-provider', text: 'private' } });
    harness.emitEvent({
      type: 'session.inbox.enqueued',
      data: {
        sessionID,
        inboxID: 'control',
        item: {
          type: 'compaction',
          delivery: 'queue',
          payload: {},
        },
      },
    });
    harness.emitEvent({ type: 'session.inbox.cancelled', data: { sessionID, inboxID: 'control' } });
    harness.emitEvent({
      type: 'session.inbox.enqueued',
      data: {
        sessionID,
        inboxID: 'obsolete',
        item: {
          type: 'user',
          delivery: 'queue',
          payload: { text: 'deleted' },
        },
      },
    });
    harness.emitEvent({ type: 'session.deleted', data: { sessionID } });
    harness.emitEvent({ type: 'session.inbox.delivered', data: { sessionID, inboxID: 'obsolete' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(streamText(harness, sessionID, checkpoint)).rejects.toThrow('this request has none');
    expect(harness.storage.get('sessions')).toBeUndefined();

    harness.emitEvent({ type: 'session.skill.activated', data: { sessionID, id: 'job', name: 'job', text: '/schedule job' } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(streamText(harness, sessionID, checkpoint)).rejects.toThrow('runs outside your turn');
  });

  it('resumes a parked ACP turn with its own hook result instead of starting another prompt', async () => {
    const harness = createHarness();
    const sessionID = 'ses_parked';

    cleanups.push(await setup(harness.context));
    const model = languageModelOf(harness);
    const parked = await model?.doStream({
      headers: { [SESSION_HEADER]: sessionID },
      tools: [SKILL_TOOL],
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'use-opencode:skill' }] }],
    });
    const call = (parked ? await collect(parked.stream) : []).find((part) => part.type === 'tool-call');

    expect(call?.toolCallId).toMatch(/^opencode-/);
    harness.toolHooks['execute.after']?.({
      sessionID,
      id: 'foreign',
      status: 'completed',
      result: { content: 'private' },
    } as ToolHooks['execute.after']);
    await expect(streamText(harness, sessionID, checkpoint)).rejects.toThrow('this request has none');

    harness.emitEvent({ type: 'session.synthetic', data: { sessionID, text: 'next input' } });
    harness.toolHooks['execute.after']?.({
      sessionID,
      id: call?.toolCallId,
      status: 'completed',
      result: { content: 'skill loaded' },
    } as ToolHooks['execute.after']);

    expect(await streamText(harness, sessionID, checkpoint)).toContain('tool result: skill loaded');
    expect(await streamText(harness, sessionID, checkpoint)).toContain('echo: next input');
    await expect(streamText(harness, sessionID, checkpoint)).rejects.toThrow('this request has none');
  });
});

describe('setup', () => {
  it('discovers models on first start, wires all hooks, runs turns with permissions and compacts', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const harness = createHarness({ options: { autoCompact: '80%' } });
    const cleanup = await setup(harness.context);

    cleanups.push(cleanup);

    expect(harness.addedProviders).toHaveLength(1);
    expect(harness.reloads).toBe(1);

    expect(harness.storage.get('catalog')).toMatchObject({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      ],
      thoughtLevels: ['low', 'high'],
    });

    // sdk and language hooks return the same cached LanguageModel instance.
    const sdkInput = {} as AISDKHooks['sdk'];

    harness.aisdkHooks.sdk?.(sdkInput);

    const modelA = sdkInput.sdk?.languageModel('gemini-4-neon');
    const langInput = { model: { id: 'gemini-4-neon' } } as AISDKHooks['language'];

    harness.aisdkHooks.language?.(langInput);

    expect(modelA).toBeDefined();
    expect(langInput.language).toBe(modelA);

    // model.request hook: refuses generate and subagents, sets session and valid variant headers.
    await expect(
      harness.sessionHooks['model.request']?.({
        kind: 'generate',
        sessionID: 'ses_1',
        headers: {},
        model: {},
      } as unknown as SessionHooks['model.request']),
    ).rejects.toThrow('background generation');

    harness.setSessionParent('ses_parent');

    await expect(
      harness.sessionHooks['model.request']?.({
        kind: 'primary',
        sessionID: 'ses_sub',
        headers: {},
        model: {},
      } as unknown as SessionHooks['model.request']),
    ).rejects.toThrow('subagents');

    harness.setSessionParent(undefined);

    const primaryEvent = {
      kind: 'primary',
      sessionID: 'ses_1',
      headers: {},
      model: { variant: 'high' },
    } as unknown as SessionHooks['model.request'];

    await harness.sessionHooks['model.request']?.(primaryEvent);
    expect(primaryEvent.headers).toEqual({ [SESSION_HEADER]: 'ses_1', [VARIANT_HEADER]: 'high' });

    const titleRequestEvent = {
      kind: 'title',
      sessionID: 'ses_1',
      headers: {},
      model: { variant: 'default' },
    } as unknown as SessionHooks['model.request'];

    await harness.sessionHooks['model.request']?.(titleRequestEvent);
    expect(titleRequestEvent.headers).toEqual({ [SESSION_HEADER]: 'ses_1' });

    // retry hook disables automatic retries.
    const retryEvent = {} as SessionHooks['retry'];

    harness.sessionHooks.retry?.(retryEvent);
    expect(retryEvent.decision).toEqual({ retry: false });

    // title hook: short message, long truncated message, fallback when empty, and error fallback.
    harness.setSessionMessages([
      { type: 'assistant', text: 'ignored' },
      { type: 'user', text: '   ' },
      { type: 'user', text: '  Fix the tests  ' },
    ]);

    const shortTitle = { sessionID: 'ses_1' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(shortTitle);
    expect(shortTitle.result).toBe('Fix the tests');

    harness.setSessionMessages([{ type: 'user', text: 'A'.repeat(80) }]);

    const longTitle = { sessionID: 'ses_1' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(longTitle);
    expect(longTitle.result).toBe(`${'A'.repeat(59)}…`);

    harness.setSessionMessages([]);

    const emptyTitle = { sessionID: 'ses_1' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(emptyTitle);
    expect(emptyTitle.result).toBe('Antigravity session');

    harness.setSessionMessages(new Error('cannot read'));

    const failedTitle = { sessionID: 'ses_1' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(failedTitle);
    expect(failedTitle.result).toBe('Antigravity session');

    // Run a turn with permission allowed, then a turn with permission denied (covers both branches + learnContextWindow + learnSessionId).
    const firstTurn = await modelA?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'needs permission' }] }],
      headers: { [SESSION_HEADER]: 'ses_1' },
    });

    if (firstTurn) {
      await collect(firstTurn.stream);
    }

    harness.setPermissionResult(false);

    const secondTurn = await modelA?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'needs permission' }] }],
      headers: { [SESSION_HEADER]: 'ses_1' },
    });

    if (secondTurn) {
      await collect(secondTurn.stream);
    }

    // Compaction hook: auto stays local; manual on unknown session stays local; manual on active session runs /compact.
    harness.emitEvent({ type: 'session.compaction.started', data: { sessionID: 'ses_1', reason: 'auto' } });

    const autoCompact = { sessionID: 'ses_1' } as SessionHooks['compaction'];

    await harness.sessionHooks.compaction?.(autoCompact);
    expect(autoCompact.result?.summary).toContain('keeps the context');

    harness.emitEvent({ type: 'session.compaction.started', data: { sessionID: 'ses_unknown', reason: 'manual' } });

    const unknownCompact = { sessionID: 'ses_unknown' } as SessionHooks['compaction'];

    await harness.sessionHooks.compaction?.(unknownCompact);
    expect(unknownCompact.result?.summary).toContain('keeps the context');

    harness.emitEvent({ type: 'session.compaction.started', data: { sessionID: 'ses_1', reason: 'manual' } });

    const manualCompact = { sessionID: 'ses_1' } as SessionHooks['compaction'];

    await harness.sessionHooks.compaction?.(manualCompact);
    expect(manualCompact.result?.summary).toContain('Conversation compacted.');

    harness.emitEvent({ type: 'session.compaction.ended', data: { sessionID: 'ses_1', reason: 'manual', text: '' } });
  });

  it("allows agy's calls to the session's bridged tools at once, and asks OpenCode for any other tool", async () => {
    const harness = createHarness();

    cleanups.push(await setup(harness.context));
    harness.setPermissionResult(false);

    const model = languageModelOf(harness);

    const ask = async (text: string) => {
      const turn = await model?.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text }] }],
        headers: { [SESSION_HEADER]: 'ses_bridge' },
        tools: [
          SKILL_TOOL,
          { type: 'function', name: 'subagent', description: 'Spawn a subagent', inputSchema: { type: 'object' } },
        ],
      });

      return textOf(turn ? await collect(turn.stream) : []);
    };

    expect(await ask('bridged-permission')).toContain('permission: yes.');
    expect(await ask('bridged-permission 8becbc18_subagent')).toContain('permission: yes.');
    // agy 1.5.26 asks for its generic `call_mcp_tool`; the server and the tool are in the call's input.
    expect(await ask('bridged-permission generic:opencode_794f80cc:subagent')).toContain('permission: yes.');
    expect(await ask('bridged-permission generic:github:subagent')).toContain('permission: no.');
    // `mcp_opencode_db_query` comes from another server (say `opencode_db`): OpenCode's rules decide.
    expect(await ask('bridged-permission db_query')).toContain('permission: no.');

    // No turn is parked: the interruption changes nothing, and the session runs its next turn.
    harness.emitEvent({ type: 'session.execution.interrupted', data: { sessionID: 'ses_bridge', reason: 'user' } });

    expect(await ask('again')).toContain('echo: again');
  });

  it('asks OpenCode for a bridge-named tool when the session has no bridge', async () => {
    const harness = createHarness();

    cleanups.push(await setup(harness.context));
    harness.setPermissionResult(false);

    const turn = await languageModelOf(harness)?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'bridged-permission' }] }],
      headers: { [SESSION_HEADER]: 'ses_plain' },
    });

    expect(textOf(turn ? await collect(turn.stream) : [])).toContain('permission: no.');
  });

  it('cancels a turn parked on an OpenCode tool before it runs a compaction the user asked for', async () => {
    const harness = createHarness();

    cleanups.push(await setup(harness.context));

    const model = languageModelOf(harness);
    const first: CallOptions = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'use-opencode:skill' }] }],
      headers: { [SESSION_HEADER]: 'ses_compact' },
      tools: [SKILL_TOOL],
    };

    const parked = await model?.doStream(first);
    const toolCall = (parked ? await collect(parked.stream) : []).find((part) => part.type === 'tool-call');
    const toolCallId = toolCall?.type === 'tool-call' ? toolCall.toolCallId : '';

    expect(toolCallId).toMatch(/^opencode-/);

    harness.emitEvent({ type: 'session.compaction.started', data: { sessionID: 'ses_compact', reason: 'manual' } });

    const compaction = { sessionID: 'ses_compact' } as SessionHooks['compaction'];

    await harness.sessionHooks.compaction?.(compaction);

    expect(compaction.result?.summary).toContain('Conversation compacted.');

    // The parked turn is gone: its late result continues nothing.
    const late = await model?.doStream({
      ...first,
      prompt: [
        ...first.prompt,
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'skill', input: {} }] },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId, toolName: 'skill', output: { type: 'text', value: 'x' } }],
        },
      ],
    });

    expect((late ? await collect(late.stream) : []).map((part) => part.type)).toEqual(['stream-start', 'finish']);
  });

  it('ends the parked turn of a deleted session, closes its agy session and drops its saved ACP session ID', async () => {
    const harness = createHarness();

    cleanups.push(await setup(harness.context));

    const model = languageModelOf(harness);

    const first: CallOptions = {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'use-opencode:skill' }] }],
      headers: { [SESSION_HEADER]: 'ses_deleted' },
      tools: [SKILL_TOOL],
    };

    const parked = await model?.doStream(first);
    const toolCall = (parked ? await collect(parked.stream) : []).find((part) => part.type === 'tool-call');
    const toolCallId = toolCall?.type === 'tool-call' ? toolCall.toolCallId : '';

    await vi.waitFor(() => expect(harness.storage.get('sessions')).toHaveProperty('ses_deleted'));

    // An unknown session is deleted as well: nothing of it is saved or open.
    harness.emitEvent({ type: 'session.deleted', data: { sessionID: 'ses_unknown' } });
    harness.emitEvent({ type: 'session.deleted', data: { sessionID: 'ses_deleted' } });

    await vi.waitFor(() => expect(harness.storage.get('sessions')).not.toHaveProperty('ses_deleted'));

    // The parked turn is gone: its late result continues nothing.
    const late = await model?.doStream({
      ...first,
      prompt: [
        ...first.prompt,
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'skill', input: {} }] },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId, toolName: 'skill', output: { type: 'text', value: 'x' } }],
        },
      ],
    });

    expect((late ? await collect(late.stream) : []).map((part) => part.type)).toEqual(['stream-start', 'finish']);
  });

  it('passes the toolsPrompt option to the sessions it opens with the bridge', async () => {
    const harness = createHarness({ options: { toolsPrompt: '  Ask me with question.  ' } });

    cleanups.push(await setup(harness.context));

    const turn = await languageModelOf(harness)?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'show-append' }] }],
      headers: { [SESSION_HEADER]: 'ses_prompt' },
      tools: [SKILL_TOOL],
    });

    expect(textOf(turn ? await collect(turn.stream) : [])).toBe('append: Ask me with question.');
  });

  it('registers and runs only Gemini models by default, and every model agy offers with models set to all', async () => {
    const gemini = createHarness();

    cleanups.push(await setup(gemini.context));

    const claudeInput = { model: { id: 'claude-opus-5-5' } } as AISDKHooks['language'];

    gemini.aisdkHooks.language?.(claudeInput);

    await expect(
      claudeInput.language?.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        headers: { [SESSION_HEADER]: 'ses_claude' },
      }),
    ).rejects.toThrow('`models` option is "all"');

    const all = createHarness({ options: { models: 'all' } });

    cleanups.push(await setup(all.context));

    expect(all.storage.get('catalog')).toMatchObject({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      ],
    });
  });

  it('reads OpenCode’s tool registry for the Code Mode catalog in execute’s description, bounded by catalogLimit', async () => {
    for (const [catalogLimit, expected] of [
      [undefined, `${TOOLS_PROMPT.codemode}\n- example_ns_lookup — Look a thing up.`],
      [10, `${TOOLS_PROMPT.codemode}\n- …and 1 more groups`],
    ] as const) {
      const harness = createHarness({
        ...(catalogLimit === undefined ? {} : { options: { catalogLimit } }),
        registered: [
          {
            id: 'example_ns_lookup',
            name: 'lookup',
            description: 'Look a thing up. More.',
            options: {
              namespace: 'example_ns',
              codemode: true,
            },
          },
        ],
      });

      cleanups.push(await setup(harness.context));

      const turn = await languageModelOf(harness)?.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'show-tools' }] }],
        headers: { [SESSION_HEADER]: `ses_registry_${catalogLimit ?? 'default'}` },
        tools: [SKILL_TOOL, { type: 'function', name: 'execute', description: 'Run code.', inputSchema: { type: 'object' } }],
      });

      expect(textOf(turn ? await collect(turn.stream) : [])).toContain(`mcp_opencode_execute: Run code.\n\n${expected}`);
    }
  });

  it('leaves the tools excludeTools matches out of the bridge and of the Code Mode catalog', async () => {
    const harness = createHarness({
      options: { excludeTools: ['review_*', 'example_ns'] },
      registered: [
        {
          id: 'example_ns_lookup',
          name: 'lookup',
          description: 'Look a thing up. More.',
          options: {
            namespace: 'example_ns',
            codemode: true,
          },
        },
      ],
    });

    cleanups.push(await setup(harness.context));

    const turn = await languageModelOf(harness)?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'show-tools' }] }],
      headers: { [SESSION_HEADER]: 'ses_excluded' },
      tools: [
        SKILL_TOOL,
        { type: 'function', name: 'review_submit', description: 'Submit a review.', inputSchema: { type: 'object' } },
        { type: 'function', name: 'execute', description: 'Run code.', inputSchema: { type: 'object' } },
      ],
    });
    const text = textOf(turn ? await collect(turn.stream) : []);

    expect(text).toBe('tools: mcp_opencode_skill: Load a skill || mcp_opencode_execute: Run code.');
    expect(text).not.toContain('review_submit');
    expect(text).not.toContain('example_ns');
  });

  it('runs turns with the tools bridge off', async () => {
    const harness = createHarness({ options: { tools: false } });

    cleanups.push(await setup(harness.context));

    const turn = await languageModelOf(harness)?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }],
      headers: { [SESSION_HEADER]: 'ses_plain' },
      tools: [{ type: 'function', name: 'skill', inputSchema: { type: 'object' } }],
    });

    expect(textOf(turn ? await collect(turn.stream) : [])).toContain('echo: plain');
  });

  it('uses a saved catalog without starting agy, resumes saved sessions for manual compaction, and logs errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const harness = createHarness({
      initialStorage: {
        catalog: {
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 1_048_576 }],
          thoughtLevels: ['low', 'high'],
        },
        sessions: { ses_saved: 'fake-session-99999-1' },
      },
      failStorageSet: true,
      failReload: true,
    });

    const cleanup = await setup(harness.context);

    cleanups.push(cleanup);

    // Saved catalog skips discovery on startup.
    expect(harness.reloads).toBe(0);

    // Manual compaction on a session not yet in runtime resumes it via savedSessionId.
    harness.emitEvent({ type: 'session.compaction.started', data: { sessionID: 'ses_saved', reason: 'manual' } });

    const resumedCompact = { sessionID: 'ses_saved' } as SessionHooks['compaction'];

    await harness.sessionHooks.compaction?.(resumedCompact);
    expect(resumedCompact.result?.summary).toContain('Conversation compacted.');

    // Triggering a session mapping save error and catalog reload error logs without throwing.
    const langInput = { model: { id: 'gemini-4-neon' } } as AISDKHooks['language'];

    harness.aisdkHooks.language?.(langInput);

    const turn = await langInput.language?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      headers: { [SESSION_HEADER]: 'ses_new' },
    });

    if (turn) {
      await collect(turn.stream);
    }

    // Failing the event stream while not aborted logs the error.
    harness.failEvents(new Error('stream dropped'));

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stopped following session events'), expect.any(Error));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not save the agy session mapping'), expect.any(Error));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not register the models agy offers'), expect.any(Error));
  });

  it('cleans up when registration fails, and logs when first discovery fails or returns empty compaction text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Registration failure cleans up and rethrows.
    const failingReg = createHarness({ failTransform: true });

    await expect(setup(failingReg.context)).rejects.toThrow('transform failed');

    // First discovery failure (bad command + failing storage.get) logs without failing setup.
    const failingDiscovery = createHarness({
      options: { command: '/nonexistent/agy', args: [] },
      failStorageGet: true,
    });

    const cleanupBad = await setup(failingDiscovery.context);

    cleanups.push(cleanupBad);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read the models agy offers'), expect.any(Error));

    const quiet = createHarness({
      options: { command: QUIET_AGY_BIN, args: [], idleTimeout: '50ms' },
      initialStorage: { sessions: { ses_quiet: 'quiet-1' } },
    });

    const cleanupQuiet = await setup(quiet.context);

    cleanups.push(cleanupQuiet);

    // Run a turn while catalog has no models so learnContextWindow returns undefined.
    const langInput = { model: { id: 'gemini-4-neon' } } as AISDKHooks['language'];

    quiet.aisdkHooks.language?.(langInput);

    const turn = await langInput.language?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      headers: { [SESSION_HEADER]: 'ses_quiet' },
    });

    if (turn) {
      await collect(turn.stream);
    }

    // Manual compaction with empty text uses AGY_COMPACTION_SUMMARY directly.
    quiet.emitEvent({ type: 'session.compaction.started', data: { sessionID: 'ses_quiet', reason: 'manual' } });

    const quietCompact = { sessionID: 'ses_quiet' } as SessionHooks['compaction'];

    await quiet.sessionHooks.compaction?.(quietCompact);
    expect(quietCompact.result?.summary).toBe('Antigravity compacted this conversation in its own session.');

    // Let idleTimeout fire so `log` is also exercised without a `detail` argument.
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(warn).toHaveBeenCalledWith('[antigravity] agy acp idle; closing process', '');
  });

  it('syncs session titles from agy without overwriting manual renames', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const harness = createHarness();
    const cleanup = await setup(harness.context);

    cleanups.push(cleanup);

    const langInput = { model: { id: 'gemini-4-neon' } } as AISDKHooks['language'];

    harness.aisdkHooks.language?.(langInput);

    const model = langInput.language;

    // 1. Provisional title set first, then agy generates a title read via session/list on turn end.
    harness.setSessionMessages([{ type: 'user', text: 'first prompt' }]);

    const provisional = { sessionID: 'ses_sync' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(provisional);
    harness.setSessionTitle(provisional.result);

    const turn1 = await model?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'first prompt' }] }],
      headers: { [SESSION_HEADER]: 'ses_sync' },
    });

    if (turn1) {
      await collect(turn1.stream);
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(harness.updatedTitles).toEqual([{ sessionID: 'ses_sync', title: 'Agy: first prompt' }]);

    // A later push-title or title hook on an already-synced session does nothing extra.
    const turn1b = await model?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'push-title second' }] }],
      headers: { [SESSION_HEADER]: 'ses_sync' },
    });

    if (turn1b) {
      await collect(turn1b.stream);
    }

    const repeatTitle = { sessionID: 'ses_sync' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(repeatTitle);
    expect(harness.updatedTitles).toHaveLength(1);

    // A turn where agy has not set a title yet leaves the provisional title alone.
    harness.setSessionMessages([{ type: 'user', text: 'blank title turn' }]);

    const blankProvisional = { sessionID: 'ses_blank' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(blankProvisional);
    harness.setSessionTitle(blankProvisional.result);

    const turnBlank = await model?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'blank-title' }] }],
      headers: { [SESSION_HEADER]: 'ses_blank' },
    });

    if (turnBlank) {
      await collect(turnBlank.stream);
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(harness.updatedTitles).toHaveLength(1);

    // 2. Push title arrives before title hook: title hook returns agy's title directly.
    const turn2 = await model?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'push-title early' }] }],
      headers: { [SESSION_HEADER]: 'ses_push' },
    });

    if (turn2) {
      await collect(turn2.stream);
    }

    const fromAgy = { sessionID: 'ses_push' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(fromAgy);
    expect(fromAgy.result).toBe('Agy: push-title early');

    // 3. Manual rename is never overwritten by agy's title.
    harness.setSessionMessages([{ type: 'user', text: 'rename test' }]);

    const renamed = { sessionID: 'ses_manual' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(renamed);
    harness.setSessionTitle('My custom title');

    const turn3 = await model?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'push-title rename' }] }],
      headers: { [SESSION_HEADER]: 'ses_manual' },
    });

    if (turn3) {
      await collect(turn3.stream);
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(harness.updatedTitles).toHaveLength(1);

    // 4. Failed session.update logs without throwing.
    harness.setFailSessionUpdate(true);
    harness.setSessionMessages([{ type: 'user', text: 'fail update' }]);

    const failProvisional = { sessionID: 'ses_fail_update' } as SessionHooks['title'];

    await harness.sessionHooks.title?.(failProvisional);
    harness.setSessionTitle(failProvisional.result);

    const turn4 = await model?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'fail update' }] }],
      headers: { [SESSION_HEADER]: 'ses_fail_update' },
    });

    if (turn4) {
      await collect(turn4.stream);
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not update the session title from agy'),
      expect.any(Error),
    );

    // 5. Failed session/list read (quiet agy has no session/list handler) logs without throwing.
    const quiet = createHarness({ options: { command: QUIET_AGY_BIN, args: [], idleTimeout: 0 } });
    const cleanupQuiet = await setup(quiet.context);

    cleanups.push(cleanupQuiet);

    const quietLang = { model: { id: 'gemini-4-neon' } } as AISDKHooks['language'];

    quiet.aisdkHooks.language?.(quietLang);
    quiet.setSessionMessages([{ type: 'user', text: 'no list' }]);

    const quietTitle = { sessionID: 'ses_no_list' } as SessionHooks['title'];

    await quiet.sessionHooks.title?.(quietTitle);
    quiet.setSessionTitle(quietTitle.result);

    const quietTurn = await quietLang.language?.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'no list' }] }],
      headers: { [SESSION_HEADER]: 'ses_no_list' },
    });

    if (quietTurn) {
      await collect(quietTurn.stream);
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read the session title from agy'), expect.any(Error));
  });
});
