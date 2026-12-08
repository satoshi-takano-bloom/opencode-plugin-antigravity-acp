import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { DEFAULT_AGY_ARGS } from '../../agy/process/process.ts';
import { createAgyRuntime } from '../../agy/runtime/runtime.ts';
import { createPendingStore } from '../pending/pending.ts';
import { answerPermission } from '../permission/permission.ts';
import { TOOLS_PROMPT, TOOLS_RULES } from '../tools/tools.types.ts';
import { createTurnRunner } from '../turn-runner/turn-runner.ts';

import { createLanguageModel } from './language-model.ts';
import { SESSION_HEADER, VARIANT_HEADER } from './language-model.types.ts';

import type { AgyRuntime, RequestPermission } from '../../agy/runtime/runtime.types.ts';
import type { CallOptions, StreamPart } from '../ai-sdk/ai-sdk.types.ts';
import type { AgyCatalog } from '../models/models.types.ts';
import type { RegistryTool, ToolRegistry } from '../tools/tools.types.ts';
import type { LanguageModelContext } from './language-model.types.ts';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';

const FAKE_AGY = fileURLToPath(new URL('../../../tests/fixtures/fake-agy.ts', import.meta.url));
const MCP_BRIDGE = fileURLToPath(new URL('../../../tests/fixtures/mcp-bridge.ts', import.meta.url));

const DIRECTORY = realpathSync(tmpdir());

let runtime: AgyRuntime | undefined;

afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
});

function startRuntime(
  overrides: {
    idleTimeout?: number;
    log?: (message: string, detail?: unknown) => void;
    bridge?: boolean;
    toolsPrompt?: boolean | string;
    catalogLimit?: number;
    extraEnv?: Record<string, string>;
  } = {},
): AgyRuntime {
  runtime = createAgyRuntime({
    process: {
      command: process.execPath,
      args: [FAKE_AGY, ...DEFAULT_AGY_ARGS],
      cwd: DIRECTORY,
      ...(overrides.extraEnv === undefined ? {} : { extraEnv: overrides.extraEnv }),
    },
    ...(overrides.toolsPrompt === undefined ? {} : { toolsPrompt: overrides.toolsPrompt }),
    ...(overrides.catalogLimit === undefined ? {} : { catalogLimit: overrides.catalogLimit }),
    log: overrides.log ?? (() => {}),
    ...(overrides.idleTimeout === undefined ? {} : { idleTimeout: overrides.idleTimeout }),
    ...(overrides.bridge ? { bridge: { command: process.execPath, args: [MCP_BRIDGE] }, turns: { settle: 50 } } : {}),
  });

  return runtime;
}

const slowPermission: RequestPermission = async () => {
  await new Promise((resolve) => setTimeout(resolve, 200));

  return { outcome: { outcome: 'selected', optionId: 'yes' } };
};

function permissions(decide: (request: RequestPermissionRequest, sessionID: string) => boolean): RequestPermission {
  return (request, sessionID) => {
    const optionId = decide(request, sessionID) ? 'yes' : 'no';

    return Promise.resolve({ outcome: { outcome: 'selected', optionId } });
  };
}

function modelContext(agy: AgyRuntime, overrides: Partial<LanguageModelContext> = {}): LanguageModelContext {
  return {
    runtime: agy,
    directory: DIRECTORY,
    tools: false,
    requestPermission: permissions(() => false),
    stageFile: () => Promise.reject(new Error('nothing should be staged')),
    onContextWindow: () => {},
    ...overrides,
  };
}

function call(text: string, headers: Record<string, string>): CallOptions {
  return { prompt: [{ role: 'user', content: [{ type: 'text', text }] }], headers };
}

async function collect(stream: ReadableStream<StreamPart>): Promise<StreamPart[]> {
  const parts: StreamPart[] = [];

  for await (const part of stream) {
    parts.push(part);
  }

  return parts;
}

function text(parts: readonly StreamPart[]): string {
  return parts.map((part) => (part.type === 'text-delta' ? part.delta : '')).join('');
}

describe('createAgyRuntime', () => {
  it('reads every model agy offers and the thinking levels; the plugin limits them', async () => {
    await expect(startRuntime().catalog()).resolves.toEqual({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      ],
      thoughtLevels: ['low', 'high'],
    });
  });

  it('keeps one ACP session per OpenCode session', async () => {
    const agy = startRuntime();

    const [first, again, other] = await Promise.all([
      agy.session(
        'ses_a',
        DIRECTORY,
        permissions(() => false),
      ),
      agy.session(
        'ses_a',
        DIRECTORY,
        permissions(() => false),
      ),
      agy.session(
        'ses_b',
        DIRECTORY,
        permissions(() => false),
      ),
    ]);

    expect(again.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
  });

  it('announces the catalog each new session carries to its watchers', async () => {
    const agy = startRuntime();
    const heard: AgyCatalog[] = [];

    const stop = agy.watchCatalog((catalog) => heard.push(catalog));

    await agy.session(
      'ses_watch',
      DIRECTORY,
      permissions(() => false),
    );
    stop();
    await agy.session(
      'ses_after',
      DIRECTORY,
      permissions(() => false),
    );

    expect(heard).toHaveLength(1);

    expect(heard[0]?.models.map(({ id }) => id)).toEqual([
      'gemini-4-neon',
      'gemini-3.8-flash',
      'claude-opus-5-5',
      'gpt-oss-120b-medium',
    ]);
  });

  it('closes agy when idle and resumes the same ACP session on the next call', async () => {
    const logs: string[] = [];
    const agy = startRuntime({
      idleTimeout: 100,
      log: (message, detail) => logs.push(`${message}:${String(detail ?? '')}`),
    });

    const first = await agy.session(
      'ses_idle',
      DIRECTORY,
      permissions(() => false),
    );

    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(agy.existing('ses_idle')).toBeUndefined();
    expect(logs.some((entry) => entry.startsWith('agy acp idle; closing process:'))).toBe(true);

    const resumed = await agy.session(
      'ses_idle',
      DIRECTORY,
      permissions(() => false),
    );

    expect(resumed.id).toBe(first.id);
    expect(logs.filter((entry) => entry.includes('fake-agy started with:')).length).toBe(2);
  });

  it('does not close agy while a turn is waiting for permission', async () => {
    const logs: string[] = [];
    const agy = startRuntime({
      idleTimeout: 80,
      log: (message) => logs.push(message),
    });

    const session = await agy.session('ses_busy', DIRECTORY, slowPermission);
    const response = await session.prompt([{ type: 'text', text: 'needs permission' }], () => {});

    expect(response.stopReason).toBe('end_turn');
    expect(logs).not.toContain('agy acp idle; closing process');
  });

  it('resumes a persisted session ID and falls back to a new session when resuming fails', async () => {
    const agy = startRuntime();
    const persisted = 'fake-session-99999-1';

    const resumed = await agy.session(
      'ses_persisted',
      DIRECTORY,
      permissions(() => false),
      persisted,
    );

    expect(resumed.id).toBe(persisted);

    const fallback = await agy.session(
      'ses_missing',
      DIRECTORY,
      permissions(() => false),
      'missing-session',
    );

    expect(fallback.id).not.toBe('missing-session');
    expect(fallback.id).toMatch(/^fake-session-/);
  });
});

describe('createLanguageModel', () => {
  it('streams a turn: reasoning, agy’s tool, text and the finish, with the model and variant selected', async () => {
    const windows: string[] = [];

    const model = createLanguageModel(
      'gemini-3.8-flash',
      modelContext(startRuntime(), { onContextWindow: (id, size) => windows.push(`${id}: ${size}`) }),
    );

    const { stream } = await model.doStream(call('hello', { [SESSION_HEADER]: 'ses_a', [VARIANT_HEADER]: 'low' }));

    const parts = await collect(stream);

    expect(parts.map((part) => part.type)).toEqual([
      'stream-start',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'tool-call',
      'tool-result',
      'text-start',
      'text-delta',
      'text-delta',
      'text-end',
      'finish',
    ]);

    expect(text(parts)).toBe('echo: hello ({"model":"gemini-3.8-flash","thought_level":"low"})');

    expect(parts).toContainEqual(expect.objectContaining({ type: 'tool-call', toolName: 'execute', providerExecuted: true }));

    expect(parts.at(-1)).toMatchObject({
      type: 'finish',
      usage: { inputTokens: { total: 1200, noCache: 1000, cacheRead: 200 }, outputTokens: { total: 34, reasoning: 30 } },
    });

    expect(windows).toEqual(['gemini-3.8-flash: 1048576']);
  });

  it('asks the location that opened the session, when locations share one runtime', async () => {
    const asked: string[] = [];
    const agy = startRuntime();

    const record = (location: string, answer: boolean) =>
      permissions((request, sessionID) => {
        asked.push(`${location} ${sessionID}: ${request.toolCall.title ?? ''}`);

        return answer;
      });

    const allowing = createLanguageModel('gemini-4-neon', modelContext(agy, { requestPermission: record('a', true) }));
    const refusing = createLanguageModel('gemini-4-neon', modelContext(agy, { requestPermission: record('b', false) }));

    const first = await allowing.doStream(call('needs permission', { [SESSION_HEADER]: 'ses_a' }));
    const firstText = text(await collect(first.stream));
    const second = await refusing.doStream(call('needs permission', { [SESSION_HEADER]: 'ses_b' }));
    const secondText = text(await collect(second.stream));

    expect(firstText).toContain('permission: yes.');
    expect(secondText).toContain('permission: no.');
    expect(asked).toEqual(['a ses_a: Run rm -rf build', 'b ses_b: Run rm -rf build']);
  });

  it('refuses a call without the OpenCode session, or without new user input', async () => {
    const model = createLanguageModel('gemini-4-neon', modelContext(startRuntime()));

    await expect(model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })).rejects.toThrow(
      SESSION_HEADER,
    );

    await expect(model.doStream(call('hello', {}))).rejects.toThrow(SESSION_HEADER);

    await expect(
      model.doStream(call('<conversation-checkpoint>not user input</conversation-checkpoint>', { [SESSION_HEADER]: 's' })),
    ).rejects.toThrow('new user input');

    await expect(
      model.doStream({
        prompt: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }],
        headers: { [SESSION_HEADER]: 's' },
      }),
    ).rejects.toThrow('new user input');
  });

  it('refuses a prompt that starts with a background command of agy, and lets skills through', async () => {
    const model = createLanguageModel('gemini-4-neon', modelContext(startRuntime()));

    await expect(model.doStream(call('/schedule every 5m say hi', { [SESSION_HEADER]: 'ses_a' }))).rejects.toThrow(
      '/schedule runs outside your turn',
    );

    const { stream } = await model.doStream(call('/papita do it', { [SESSION_HEADER]: 'ses_a' }));

    expect(text(await collect(stream))).toContain('echo: /papita do it');
  });

  it('does not offer doGenerate', async () => {
    const model = createLanguageModel('gemini-4-neon', modelContext(startRuntime()));

    await expect(model.doGenerate(call('hello', { [SESSION_HEADER]: 's' }))).rejects.toThrow('doStream');
  });

  it('uses savedSessionId to resume and reports the session ID through onSessionId', async () => {
    const saved = new Map<string, string>([['ses_resume', 'fake-session-12345-1']]);
    const recorded: string[] = [];

    const model = createLanguageModel(
      'gemini-4-neon',
      modelContext(startRuntime(), {
        savedSessionId: (sessionID) => saved.get(sessionID),
        onSessionId: (sessionID, agySessionId) => recorded.push(`${sessionID}=${agySessionId}`),
      }),
    );

    const { stream } = await model.doStream(call('continue', { [SESSION_HEADER]: 'ses_resume' }));

    await collect(stream);

    expect(recorded).toEqual(['ses_resume=fake-session-12345-1']);
  });

  it('emits an error part when session.prompt rejects, and cancels cleanly on abort or stream cancel', async () => {
    let promptSignal: AbortSignal | undefined;

    const failingRuntime: AgyRuntime = {
      catalog: () => Promise.resolve({ models: [], thoughtLevels: [] }),
      watchCatalog: () => () => {},
      watchTitles: () => () => {},
      existing: () => undefined,
      forget: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
      turns: createTurnRunner(),
      offered: () => new Set(),
      session: () =>
        Promise.resolve({
          id: 'agy-err',
          configure: () => Promise.resolve(),
          prompt: () => Promise.reject(new Error('boom')),
          title: () => Promise.resolve(undefined),
        }),
    };

    const failingModel = createLanguageModel('gemini-4-neon', modelContext(failingRuntime));
    const failed = await failingModel.doStream(call('hi', { [SESSION_HEADER]: 'ses_err' }));

    await expect(collect(failed.stream)).resolves.toContainEqual({ type: 'error', error: new Error('boom') });

    const cancellingRuntime: AgyRuntime = {
      catalog: () => Promise.resolve({ models: [], thoughtLevels: [] }),
      watchCatalog: () => () => {},
      watchTitles: () => () => {},
      existing: () => undefined,
      forget: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
      turns: createTurnRunner(),
      offered: () => new Set(),
      session: () =>
        Promise.resolve({
          id: 'agy-cancel',
          configure: () => Promise.resolve(),
          prompt: (_blocks, onUpdate, signal) => {
            promptSignal = signal;

            return new Promise((resolve) => {
              signal?.addEventListener('abort', () => {
                // Emitting after stream cancel should be ignored without throwing.
                onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } });
                resolve({ stopReason: 'cancelled' });
              });
            });
          },
          title: () => Promise.resolve(undefined),
        }),
    };

    const controller = new AbortController();
    const abortModel = createLanguageModel('gemini-4-neon', modelContext(cancellingRuntime));

    const aborted = await abortModel.doStream({
      ...call('hi', { [SESSION_HEADER]: 'ses_abort' }),
      abortSignal: controller.signal,
    });

    controller.abort();

    const abortedParts = await collect(aborted.stream);

    expect(promptSignal?.aborted).toBe(true);
    expect(abortedParts.at(-1)).toMatchObject({ type: 'finish', finishReason: { raw: 'cancelled' } });

    const cancelled = await abortModel.doStream(call('hi', { [SESSION_HEADER]: 'ses_cancel' }));
    const reader = cancelled.stream.getReader();

    await reader.cancel();

    expect(promptSignal?.aborted).toBe(true);
  });
});

function resumeWith(first: CallOptions, toolCallId: string, value: string, sessionID: string): CallOptions {
  return {
    ...first,
    headers: { [SESSION_HEADER]: sessionID },
    prompt: [
      ...first.prompt,
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'skill', input: { name: 'tdd' } }] },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId, toolName: 'skill', output: { type: 'text', value } }],
      },
    ],
  };
}

function bridgedCall(parts: readonly StreamPart[]): Extract<StreamPart, { type: 'tool-call' }> | undefined {
  return parts.find(
    (part): part is Extract<StreamPart, { type: 'tool-call' }> => part.type === 'tool-call' && !part.providerExecuted,
  );
}

const allowAll: RequestPermission = (request) => Promise.resolve(answerPermission(request.options, true));

describe('the tools bridge', () => {
  const tools: NonNullable<CallOptions['tools']> = [
    { type: 'function', name: 'read', description: 'Read a file', inputSchema: { type: 'object' } },
    { type: 'function', name: 'skill', description: 'Load a skill', inputSchema: { type: 'object' } },
  ];

  function withTools(text: string, sessionID: string, offered: CallOptions['tools'] = tools): CallOptions {
    return { ...call(text, { [SESSION_HEADER]: sessionID }), tools: offered };
  }

  it('lets agy call an OpenCode tool: the model call parks on it and the next one continues the turn', async () => {
    const pending = createPendingStore();

    const model = createLanguageModel(
      'gemini-4-neon',
      modelContext(startRuntime({ bridge: true }), { tools: true, requestPermission: allowAll, pending }),
    );

    const first = withTools('use-opencode:skill {"name":"tdd"}', 'ses_bridge');
    const parked = await collect((await model.doStream(first)).stream);
    const toolCall = bridgedCall(parked);

    expect(toolCall).toMatchObject({ type: 'tool-call', toolName: 'skill', input: '{"name":"tdd"}' });
    expect(toolCall).not.toHaveProperty('providerExecuted');
    expect(parked.filter((part) => part.type === 'tool-call')).toHaveLength(1);
    expect(parked.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' } });

    pending.recordToolResult('ses_bridge', { toolCallId: String(toolCall?.toolCallId), result: { content: [] } });
    pending.addDelivered('ses_bridge', { kind: 'text', text: 'next input' });

    const resumed = await collect(
      (await model.doStream(resumeWith(first, String(toolCall?.toolCallId), 'skill loaded', 'ses_bridge'))).stream,
    );

    expect(text(resumed)).toBe('tool result: skill loaded');
    expect(resumed.some((part) => part.type === 'tool-call')).toBe(false);
    expect(resumed.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'stop' } });

    const checkpoint = call('<conversation-checkpoint>summary</conversation-checkpoint>', { [SESSION_HEADER]: 'ses_bridge' });

    expect(text(await collect((await model.doStream(checkpoint)).stream))).toContain('echo: next input');
    await expect(model.doStream(checkpoint)).rejects.toThrow('new user input');
  });

  it('parks twice in one turn when agy makes two calls one after the other', async () => {
    const model = createLanguageModel(
      'gemini-4-neon',
      modelContext(startRuntime({ bridge: true }), { tools: true, requestPermission: allowAll }),
    );

    const first = withTools('use-opencode:skill twice', 'ses_twice');
    const one = bridgedCall(await collect((await model.doStream(first)).stream));
    const secondCall = resumeWith(first, String(one?.toolCallId), 'one', 'ses_twice');
    const parkedAgain = await collect((await model.doStream(secondCall)).stream);
    const two = bridgedCall(parkedAgain);

    expect(two?.toolCallId).not.toBe(one?.toolCallId);
    expect(parkedAgain.at(-1)).toMatchObject({ finishReason: { unified: 'tool-calls' } });

    const done = await collect(
      (await model.doStream(resumeWith(secondCall, String(two?.toolCallId), 'two', 'ses_twice'))).stream,
    );

    expect(text(done)).toBe('tool result: one | two');
    expect(done.at(-1)).toMatchObject({ finishReason: { unified: 'stop' } });
  });

  it('offers nothing to a server started like one from mcp_config.json (manual mode is not supported)', async () => {
    const model = createLanguageModel(
      'gemini-4-neon',
      modelContext(startRuntime({ bridge: true }), { tools: true, requestPermission: allowAll }),
    );

    expect(text(await collect((await model.doStream(withTools('use-opencode:skill manual-mcp', 'ses_manual'))).stream))).toBe(
      'tool not offered: skill',
    );
  });

  it('cancels the turn when agy cuts a parked call, and the late result gets the rest and the finish', async () => {
    const model = createLanguageModel(
      'gemini-4-neon',
      modelContext(startRuntime({ bridge: true }), { tools: true, requestPermission: allowAll }),
    );

    const first = withTools('use-opencode:skill mcp-timeout:300', 'ses_timeout');
    const toolCall = bridgedCall(await collect((await model.doStream(first)).stream));

    await new Promise((resolve) => setTimeout(resolve, 700));

    const rest = await collect(
      (await model.doStream(resumeWith(first, String(toolCall?.toolCallId), 'too late', 'ses_timeout'))).stream,
    );

    expect(rest.map((part) => part.type)).toEqual(['stream-start', 'finish']);
    expect(rest.at(-1)).toMatchObject({ finishReason: { raw: 'cancelled' } });
  });

  it("refuses a call for a tool the session's latest request no longer offers", async () => {
    const model = createLanguageModel(
      'gemini-4-neon',
      modelContext(startRuntime({ bridge: true }), { tools: true, requestPermission: allowAll }),
    );

    // Waits for the server's tool list, read while `skill` is offered.
    await collect((await model.doStream(withTools('use-opencode:nothing', 'ses_changed'))).stream);

    // agy listed `skill` when the server started; this request offers nothing to bridge.
    const parts = await collect(
      (await model.doStream(withTools('use-opencode:skill', 'ses_changed', tools.slice(0, 1)))).stream,
    );

    expect(text(parts)).toBe('tool error: OpenCode does not offer this tool in this session.');
  });

  it('runs agy without the bridge when it cannot start', async () => {
    const logged: string[] = [];

    vi.stubEnv('TMPDIR', '/nonexistent/antigravity-test');

    const agy = startRuntime({ bridge: true, log: (message) => logged.push(message) });
    const model = createLanguageModel('gemini-4-neon', modelContext(agy, { tools: true, requestPermission: allowAll }));
    const parts = await collect((await model.doStream(withTools('use-opencode:skill', 'ses_nobridge'))).stream);

    vi.unstubAllEnvs();

    expect(text(parts)).toBe('tool not offered: skill');
    expect(logged).toContain('the tools bridge could not start; agy runs without OpenCode tools');
  });

  it('offers no MCP server when the tools option is off or the request has nothing to bridge', async () => {
    const agy = startRuntime({ bridge: true });
    const off = createLanguageModel('gemini-4-neon', modelContext(agy, { tools: false, requestPermission: allowAll }));
    const on = createLanguageModel('gemini-4-neon', modelContext(agy, { tools: true, requestPermission: allowAll }));

    expect(text(await collect((await off.doStream(withTools('use-opencode:skill', 'ses_off'))).stream))).toContain(
      'tool not offered',
    );
    expect(
      text(await collect((await on.doStream(withTools('use-opencode:skill', 'ses_none', tools.slice(0, 1)))).stream)),
    ).toContain('tool not offered');

    await expect(off.doStream(resumeWith(withTools('x', 'ses_off'), 'c1', 'v', 'ses_off'))).rejects.toThrow('new user input');

    // With tools on, results no live turn issued get an empty finish rather than an error.
    expect(
      (await collect((await on.doStream(resumeWith(withTools('x', 'ses_on'), 'c1', 'v', 'ses_on'))).stream)).map(
        (part) => part.type,
      ),
    ).toEqual(['stream-start', 'finish']);
  });

  it('rejects the model call when the session cannot be configured, with the tools bridge on or off', async () => {
    const failing: AgyRuntime = {
      catalog: () => Promise.resolve({ models: [], thoughtLevels: [] }),
      watchCatalog: () => () => {},
      watchTitles: () => () => {},
      existing: () => undefined,
      forget: () => Promise.resolve(),
      dispose: () => Promise.resolve(),
      turns: createTurnRunner(),
      offered: () => new Set(),
      session: () =>
        Promise.resolve({
          id: 'agy-config',
          configure: () => Promise.reject(new Error('unknown model')),
          prompt: () => Promise.reject(new Error('never prompted')),
          title: () => Promise.resolve(undefined),
        }),
    };

    for (const tools of [false, true]) {
      const model = createLanguageModel('gemini-4-neon', modelContext(failing, { tools }));

      await expect(model.doStream(withTools('hi', 'ses_config'))).rejects.toThrow('unknown model');
    }
  });
});

describe("what agy is told about OpenCode's tools", () => {
  const offered: NonNullable<CallOptions['tools']> = [
    { type: 'function', name: 'skill', description: 'Load a skill. Then follow it.', inputSchema: { type: 'object' } },
    { type: 'function', name: 'execute', description: 'Run code that calls tools.', inputSchema: { type: 'object' } },
  ];

  const registry: RegistryTool[] = [
    { id: 'example_ns_lookup', namespace: 'example_ns', reach: 'codemode', description: 'Look a thing up. More.' },
    { id: 'example_ns_store', namespace: 'example_ns', reach: 'codemode', description: 'Store a thing.' },
  ];

  async function ask(
    agy: AgyRuntime,
    prompt: string,
    sessionID: string,
    overrides: Partial<LanguageModelContext> = {},
  ): Promise<string> {
    const model = createLanguageModel('gemini-4-neon', modelContext(agy, { tools: true, ...overrides }));

    return text(
      await collect((await model.doStream({ ...call(prompt, { [SESSION_HEADER]: sessionID }), tools: offered })).stream),
    );
  }

  function appended(agy: AgyRuntime, sessionID: string, overrides: Partial<LanguageModelContext> = {}): Promise<string> {
    return ask(agy, 'show-append', sessionID, overrides);
  }

  function listed(agy: AgyRuntime, sessionID: string, overrides: Partial<LanguageModelContext> = {}): Promise<string> {
    return ask(agy, 'show-tools', sessionID, overrides);
  }

  it('appends the fixed rules once, on a new session with the bridge', async () => {
    expect(await appended(startRuntime({ bridge: true, toolsPrompt: true }), 'ses_append')).toBe(`append: ${TOOLS_RULES}`);
  });

  it('lists execute with the Code Mode catalog, reading the registry each time agy starts the bridge for a session', async () => {
    const toolRegistry = vi.fn<ToolRegistry>(async () => registry);
    const agy = startRuntime({ bridge: true, toolsPrompt: true });

    const first = await listed(agy, 'ses_registry_1', { toolRegistry });

    expect(first).toBe(
      `tools: mcp_opencode_skill: Load a skill. Then follow it. || mcp_opencode_execute: Run code that calls tools.\n\n${TOOLS_PROMPT.codemode}\n- example_ns: lookup, store`,
    );
    expect(toolRegistry).toHaveBeenCalledTimes(1);

    await listed(agy, 'ses_registry_1', { toolRegistry });

    expect(toolRegistry).toHaveBeenCalledTimes(1);

    await listed(agy, 'ses_registry_2', { toolRegistry });

    expect(toolRegistry).toHaveBeenCalledTimes(2);
  });

  it('lists the tools registered since when a new agy process resumes the session', async () => {
    const recorded = new Map<string, string>();

    await listed(startRuntime({ bridge: true, toolsPrompt: true }), 'ses_fresh', {
      toolRegistry: async () => registry.slice(0, 1),
      onSessionId: (sessionID, agySessionId) => recorded.set(sessionID, agySessionId),
    });

    await runtime?.dispose();

    const resumed = await listed(startRuntime({ bridge: true, toolsPrompt: true }), 'ses_fresh', {
      toolRegistry: async () => registry,
      savedSessionId: (sessionID) => recorded.get(sessionID),
    });

    expect(resumed).toContain('\n- example_ns: lookup, store');
  });

  it('lists execute without the groups when the registry fails or does not answer within 2 s', async () => {
    const logged: string[] = [];
    const agy = startRuntime({ bridge: true, toolsPrompt: true, log: (message) => logged.push(message) });

    expect(await listed(agy, 'ses_registry_none')).toContain('mcp_opencode_execute: Run code that calls tools.');
    expect(await listed(agy, 'ses_registry_none')).not.toContain(TOOLS_PROMPT.codemode);

    const failed = await listed(agy, 'ses_registry_failed', {
      toolRegistry: async () => {
        throw new Error('registry down');
      },
    });

    expect(failed).toContain('mcp_opencode_execute: Run code that calls tools.');
    expect(failed).not.toContain(TOOLS_PROMPT.codemode);
    expect(logged).toContain('could not read OpenCode tool registry; the Code Mode catalog leaves out its groups');

    const started = Date.now();

    const slow = await listed(agy, 'ses_registry_slow', {
      toolRegistry: () => new Promise<RegistryTool[]>(() => {}),
    });

    expect(slow).not.toContain(TOOLS_PROMPT.codemode);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
  }, 15_000);

  it('bounds the catalog by catalogLimit', async () => {
    const reply = await listed(startRuntime({ bridge: true, toolsPrompt: true, catalogLimit: 10 }), 'ses_limit', {
      toolRegistry: async () => registry,
    });

    expect(reply).toContain(`Run code that calls tools.\n\n${TOOLS_PROMPT.codemode}\n- …and 1 more groups`);
  });

  it('does not append again when a new agy process resumes the session', async () => {
    const recorded = new Map<string, string>();

    await appended(startRuntime({ bridge: true, toolsPrompt: true }), 'ses_resumed', {
      onSessionId: (sessionID, agySessionId) => recorded.set(sessionID, agySessionId),
    });

    await runtime?.dispose();

    const reply = await appended(startRuntime({ bridge: true, toolsPrompt: true }), 'ses_resumed', {
      savedSessionId: (sessionID) => recorded.get(sessionID),
    });

    expect(reply).toBe('append: none');
  });

  it('tells nothing with the tools option off, with toolsPrompt off, or appends nothing when agy does not take it', async () => {
    expect(await appended(startRuntime({ bridge: true, toolsPrompt: true }), 'ses_off', { tools: false })).toBe('append: none');

    // One runtime at a time: `afterEach` disposes only the last.
    await runtime?.dispose();

    const off = startRuntime({ bridge: true, toolsPrompt: false });

    expect(await appended(off, 'ses_prompt_off')).toBe('append: none');
    expect(await listed(off, 'ses_prompt_off', { toolRegistry: async () => registry })).toContain(
      'mcp_opencode_execute: Run code that calls tools.',
    );
    expect(await listed(off, 'ses_prompt_off', { toolRegistry: async () => registry })).not.toContain(TOOLS_PROMPT.codemode);

    await runtime?.dispose();

    expect(
      await appended(
        startRuntime({ bridge: true, toolsPrompt: true, extraEnv: { FAKE_AGY_NO_APPEND: '1' } }),
        'ses_unsupported',
      ),
    ).toBe('append: none');
  });

  it('appends a text of its own instead when toolsPrompt is a string, and keeps the catalog', async () => {
    const agy = startRuntime({ bridge: true, toolsPrompt: 'Ask me with question.' });

    expect(await appended(agy, 'ses_custom', { toolRegistry: async () => registry })).toBe('append: Ask me with question.');
    expect(await listed(agy, 'ses_custom', { toolRegistry: async () => registry })).toContain(TOOLS_PROMPT.codemode);
  });
});
