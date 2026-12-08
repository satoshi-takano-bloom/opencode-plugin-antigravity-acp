import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { DEFAULT_AGY_ARGS } from '../process/process.ts';

import { createAgyRuntime } from './runtime.ts';

import type { AgyCatalog } from '../../opencode/models/models.types.ts';
import type { AgyRuntime, RequestPermission } from './runtime.types.ts';

const FAKE_AGY = fileURLToPath(new URL('../../../tests/fixtures/fake-agy.ts', import.meta.url));

const DIRECTORY = realpathSync(tmpdir());

const refuse: RequestPermission = () => Promise.resolve({ outcome: { outcome: 'cancelled' } });

let runtime: AgyRuntime | undefined;

afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
});

function createRuntime(command: string, args: readonly string[], idleTimeout = 0): { agy: AgyRuntime; logs: string[] } {
  const logs: string[] = [];

  runtime = createAgyRuntime({
    process: { command, args, cwd: DIRECTORY },
    log: (message) => logs.push(message),
    idleTimeout,
  });

  return { agy: runtime, logs };
}

describe('createAgyRuntime edge cases', () => {
  it('clears failed connection, catalog and session state when agy cannot start', async () => {
    const { agy, logs } = createRuntime('/nonexistent/agy', [...DEFAULT_AGY_ARGS]);

    await expect(agy.catalog()).rejects.toThrow(/ENOENT|closed/);
    await expect(agy.session('ses_fail', DIRECTORY, refuse)).rejects.toThrow(/ENOENT|closed/);

    expect(agy.existing('ses_fail')).toBeUndefined();
    expect(logs).toContain('agy acp could not start');
  });

  it('disposes cleanly even while a failing start is in flight', async () => {
    const { agy } = createRuntime(process.execPath, ['-e', 'process.exit(1)']);
    const pending = agy.catalog();

    await agy.dispose();
    await expect(pending).rejects.toThrow(/closed|Connection/);
  });

  it('forgets open and unknown sessions, and skips redundant configure calls', async () => {
    const { agy } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS], 5_000);

    // Forgetting an unknown session or when no connection exists is a no-op.
    await agy.forget('ses_missing');

    const [first] = await Promise.all([agy.session('ses_1', DIRECTORY, refuse), agy.session('ses_2', DIRECTORY, refuse)]);

    // Configuring with the value the session already has is a no-op.
    await first.configure('model', 'gemini-4-neon');

    expect(agy.existing('ses_1')).toBeDefined();

    await agy.forget('ses_1');
    expect(agy.existing('ses_1')).toBeUndefined();

    // Forgetting a session that is no longer open is a no-op.
    await agy.forget('ses_1');
    await agy.forget('ses_2');
  });

  it('resets state when agy exits unexpectedly and handles updates/permissions without an owner', async () => {
    const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk');

    // A tiny inline ACP server that exercises non-select configOptions, omitted configOptions, a failing session/new,
    // overlapping prompts, a permission request for an unknown session, and an unexpected exit.
    const inlineServer = `
      import { Readable, Writable } from 'node:stream';
      import { agent, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkUrl)};

      const stream = ndJsonStream(
        Writable.toWeb(process.stdout),
        Readable.toWeb(process.stdin),
      );

      let newCalls = 0;
      let promptCalls = 0;

      agent()
        .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION }))
        .onRequest('session/new', () => {
          newCalls += 1;

          if (newCalls === 1) {
            return {
              sessionId: 'inline-1',
              configOptions: [{ id: 'flag', name: 'Flag', type: 'boolean', currentValue: false }],
            };
          }

          if (newCalls === 2) {
            return { sessionId: 'inline-2' };
          }

          throw new Error('session/new rejected');
        })
        .onRequest('session/prompt', async ({ client }) => {
          promptCalls += 1;

          if (promptCalls === 1) {
            await new Promise((resolve) => setTimeout(resolve, 40));
            return { stopReason: 'end_turn' };
          }

          if (promptCalls === 2) {
            return { stopReason: 'end_turn' };
          }

          const outcome = await client.request('session/request_permission', {
            sessionId: 'unknown-session',
            toolCall: { toolCallId: 't1', title: 'orphan' },
            options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
          });
          setTimeout(() => process.exit(0), 20);
          return { stopReason: outcome.outcome.outcome === 'cancelled' ? 'end_turn' : 'refusal' };
        })
        .connect(stream);
    `;

    const { agy, logs } = createRuntime(process.execPath, ['--input-type=module', '-e', inlineServer]);
    const first = await agy.session('ses_inline_1', DIRECTORY, refuse);
    const second = await agy.session('ses_inline_2', DIRECTORY, refuse);

    // session/new failing after connect removes the failed promise from the sessions map.
    await expect(agy.session('ses_inline_fail', DIRECTORY, refuse)).rejects.toThrow('Internal error');
    expect(agy.existing('ses_inline_fail')).toBeUndefined();

    // Overlapping prompts on the same session: the second replaces the listener before the first finishes.
    const [p1, p2] = await Promise.all([
      first.prompt([{ type: 'text', text: 'slow' }], () => {}),
      first.prompt([{ type: 'text', text: 'fast' }], () => {}),
    ]);

    expect(p1.stopReason).toBe('end_turn');
    expect(p2.stopReason).toBe('end_turn');

    // A `session/close` agy refuses (this server has none) is logged; the session is forgotten all the same.
    await agy.forget('ses_inline_1');

    expect(agy.existing('ses_inline_1')).toBeUndefined();
    expect(logs).toContain('could not close the agy session');

    const response = await second.prompt([{ type: 'text', text: 'go' }], () => {});

    expect(response.stopReason).toBe('end_turn');

    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(agy.existing('ses_inline_2')).toBeUndefined();
    expect(logs).toContain('agy acp exited');
  });

  it('reads session titles from session/list and forwards session_info_update notifications to watchTitles', async () => {
    const { agy } = createRuntime(process.execPath, [FAKE_AGY]);

    const seen: Array<{ sessionID: string; title: string }> = [];
    const stop = agy.watchTitles((sessionID, title) => {
      seen.push({ sessionID, title });
    });

    const session = await agy.session('ses_title', DIRECTORY, refuse);

    expect(await session.title()).toBeUndefined();

    await session.prompt([{ type: 'text', text: 'blank-title ignored' }], () => {});
    expect(seen).toEqual([]);

    await session.prompt([{ type: 'text', text: 'push-title hello' }], () => {});

    expect(seen).toEqual([{ sessionID: 'ses_title', title: 'Agy: push-title hello' }]);
    expect(await session.title()).toBe('Agy: push-title hello');

    stop();

    const second = await agy.session('ses_title_2', DIRECTORY, refuse);

    await second.prompt([{ type: 'text', text: 'push-title again' }], () => {});

    expect(seen).toHaveLength(1);
    expect(await second.title()).toBe('Agy: push-title again');
  });

  it('skips unsupported model options after model switches and does not overwrite the catalog on resume', async () => {
    const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk');

    const inlineServer = `
      import { Readable, Writable } from 'node:stream';
      import { agent, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkUrl)};

      const stream = ndJsonStream(
        Writable.toWeb(process.stdout),
        Readable.toWeb(process.stdin),
      );

      const models = [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ];

      function optionsFor(model, thoughtLevel) {
        const base = [{ id: 'model', name: 'Model', type: 'select', currentValue: model, options: models }];

        if (model === 'gemini-pro-orchestrator-neon') {
          return base;
        }

        const levels =
          model === 'gemini-4-carbon'
            ? [{ value: 'low', name: 'Low' }]
            : [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ];

        return [
          ...base,
          { id: 'thought_level', name: 'Thinking Level', type: 'select', currentValue: thoughtLevel, options: levels },
        ];
      }

      const activeModel = new Map();
      const activeThought = new Map();

      let sessions = 0;

      agent()
        .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION }))
        .onRequest('session/new', () => {
          sessions += 1;

          if (sessions === 2) {
            return { sessionId: 'no-options' };
          }

          const sessionId = 'session-' + String(sessions);

          activeModel.set(sessionId, 'gemini-4-neon');
          activeThought.set(sessionId, 'high');

          return {
            sessionId,
            configOptions: optionsFor('gemini-4-neon', 'high'),
          };
        })
        .onRequest('session/resume', ({ params }) => ({
          configOptions: optionsFor('gemini-pro-orchestrator-neon', 'high'),
          _meta: { resumed: params.sessionId },
        }))
        .onRequest('session/set_config_option', ({ params }) => {
          if (params.sessionId === 'no-options') {
            return { configOptions: [] };
          }

          if (params.configId === 'model') {
            activeModel.set(params.sessionId, params.value);

            const nextThought = params.value === 'gemini-4-carbon' ? 'low' : 'high';

            activeThought.set(params.sessionId, nextThought);

            return { configOptions: optionsFor(params.value, nextThought) };
          }

          const model = activeModel.get(params.sessionId);

          if (model === 'gemini-pro-orchestrator-neon') {
            throw new Error('Thinking level "' + params.value + '" is not offered for model "Orchestrator (Neon)"');
          }

          if (model === 'gemini-4-carbon' && params.value !== 'low') {
            throw new Error('Thinking level "' + params.value + '" is not offered for model "Gemini 4 Carbon"');
          }

          activeThought.set(params.sessionId, params.value);

          return { configOptions: optionsFor(model, params.value) };
        })
        .connect(stream);
    `;

    const { agy } = createRuntime(process.execPath, ['--input-type=module', '-e', inlineServer]);
    const catalogs: AgyCatalog[] = [];

    agy.watchCatalog((catalog) => catalogs.push(catalog));

    const first = await agy.session('ses_first', DIRECTORY, refuse);

    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]?.thoughtLevels).toEqual(['low', 'high']);

    await first.configure('model', 'gemini-pro-orchestrator-neon');
    await first.configure('thought_level', 'low');
    await first.configure('thought_level', 'high');

    await first.configure('model', 'gemini-4-carbon');
    await first.configure('thought_level', 'high');
    await first.configure('thought_level', 'low');

    await first.configure('model', 'gemini-4-neon');
    await first.configure('thought_level', 'low');

    const noOptions = await agy.session('ses_no_options', DIRECTORY, refuse);

    await noOptions.configure('thought_level', 'low');

    const resumed = await agy.session('ses_resumed', DIRECTORY, refuse, 'saved-orchestrator-id');

    await resumed.configure('model', 'gemini-pro-orchestrator-neon');
    await resumed.configure('thought_level', 'high');

    expect(catalogs).toHaveLength(1);
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A permission handler that records its `name` in `asked` each time `agy` asks it, and selects `optionId`.
 */
function answering(asked: string[], name: string, optionId: string): RequestPermission {
  return () => {
    asked.push(name);

    return Promise.resolve({ outcome: { outcome: 'selected', optionId } });
  };
}

/**
 * The turn's updates are not what these tests look at.
 */
function ignoreUpdates(): void {}

describe('createAgyRuntime permission handler', () => {
  it('asks the handler of the latest call for a session that is already open', async () => {
    const { agy } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS]);

    const asked: string[] = [];

    // OpenCode reloads its config and sets the plugin up again: the session stays open in the shared runtime, and the
    // new plugin instance asks for it with its own handler.
    const opened = await agy.session('ses_reloaded', DIRECTORY, answering(asked, 'before the reload', 'no'));
    const session = await agy.session('ses_reloaded', DIRECTORY, answering(asked, 'after the reload', 'yes'));

    expect(session.id).toBe(opened.id);

    await session.prompt([{ type: 'text', text: 'permission' }], ignoreUpdates);

    expect(asked).toEqual(['after the reload']);
  });

  it('asks the handler of the latest call for a session that is still opening', async () => {
    const { agy } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS]);

    const asked: string[] = [];

    const [, session] = await Promise.all([
      agy.session('ses_opening', DIRECTORY, answering(asked, 'first', 'no')),
      agy.session('ses_opening', DIRECTORY, answering(asked, 'second', 'yes')),
    ]);

    await session.prompt([{ type: 'text', text: 'permission' }], ignoreUpdates);

    expect(asked).toEqual(['second']);
  });

  it('asks the handler of the call that reopens a session while it is closing', async () => {
    const { agy } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS]);

    const asked: string[] = [];

    await agy.session('ses_reopened', DIRECTORY, answering(asked, 'closed', 'no'));

    const forgotten = agy.forget('ses_reopened');
    const session = await agy.session('ses_reopened', DIRECTORY, answering(asked, 'reopened', 'yes'));

    await forgotten;
    await session.prompt([{ type: 'text', text: 'permission' }], ignoreUpdates);

    expect(asked).toEqual(['reopened']);
  });
});

/**
 * Starts a turn that waits on its permission request until `allow` runs: it keeps `agy` busy, so only sessions go idle.
 */
async function busyTurn(agy: AgyRuntime): Promise<{ allow: () => void; turn: Promise<unknown> }> {
  let answer: (() => void) | undefined;

  const waiting: RequestPermission = () =>
    new Promise((resolve) => {
      answer = () => resolve({ outcome: { outcome: 'cancelled' } });
    });

  const session = await agy.session('ses_busy', DIRECTORY, waiting);
  const turn = session.prompt([{ type: 'text', text: 'permission' }], () => {});

  await vi.waitFor(() => expect(answer).toBeDefined());

  return { allow: () => answer?.(), turn };
}

describe('createAgyRuntime session lifetime', () => {
  it('closes a session idle on its own while agy runs another, and resumes it on its next turn', async () => {
    const { agy, logs } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS], 200);

    const idle = await agy.session('ses_idle', DIRECTORY, refuse);

    await idle.prompt([{ type: 'text', text: 'push-title idle' }], () => {});
    expect(await idle.title()).toBe('Agy: push-title idle');

    const { allow, turn } = await busyTurn(agy);

    await vi.waitFor(() => expect(agy.existing('ses_idle')).toBeUndefined(), { timeout: 2_000 });

    expect(logs).toContain('agy session idle; closing it');
    expect(agy.existing('ses_busy')).toBeDefined();

    allow();
    await turn;

    const resumed = await agy.session('ses_idle', DIRECTORY, refuse);

    expect(resumed.id).toBe(idle.id);

    // `session/close` reached agy: the resumed session has lost the title the closed one had in this process.
    expect(await resumed.title()).toBeUndefined();
    expect(logs).not.toContain('agy acp idle; closing process');
  });

  it('restarts the idle close of a session each time a turn asks for it', async () => {
    const { agy } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS], 300);

    const { allow, turn } = await busyTurn(agy);

    await agy.session('ses_watched', DIRECTORY, refuse);
    await sleep(200);

    await agy.session('ses_watched', DIRECTORY, refuse);
    await sleep(200);

    // Without the second request it would have closed 300 ms after it opened.
    expect(agy.existing('ses_watched')).toBeDefined();

    await vi.waitFor(() => expect(agy.existing('ses_watched')).toBeUndefined(), { timeout: 2_000 });

    allow();
    await turn;
  });

  it('closes a session forgotten twice once, and reopens it as a new session after the close', async () => {
    const { agy } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS]);

    const first = await agy.session('ses_gone', DIRECTORY, refuse);
    const forgotten = Promise.all([agy.forget('ses_gone'), agy.forget('ses_gone')]);
    const reopened = await agy.session('ses_gone', DIRECTORY, refuse);

    await forgotten;

    expect(reopened.id).not.toBe(first.id);
    expect(agy.existing('ses_gone')).toBeDefined();

    // Forgotten again while it is still closing and reopening: each close ends, and the last one leaves it closed.
    const closingAgain = agy.forget('ses_gone');
    const reopening = agy.session('ses_gone', DIRECTORY, refuse);
    const closingLast = agy.forget('ses_gone');

    await Promise.all([closingAgain, reopening, closingLast]);

    expect(agy.existing('ses_gone')).toBeUndefined();

    // The in-flight open did not re-record its ID after the forget: opening again starts a fresh session.
    const fresh = await agy.session('ses_gone', DIRECTORY, refuse);

    expect(fresh.id).not.toBe((await reopening).id);
  });

  it('does not arm an idle close for a call on a closed session handle', async () => {
    const { agy, logs } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS], 150);

    const { allow, turn } = await busyTurn(agy);
    const closed = await agy.session('ses_stale', DIRECTORY, refuse);

    await agy.forget('ses_stale');
    await closed.title();

    await sleep(250);

    expect(logs).not.toContain('agy session idle; closing it');

    allow();
    await turn;
  });

  it('logs nothing for a close cut short by agy ending', async () => {
    const { agy, logs } = createRuntime(process.execPath, [FAKE_AGY, ...DEFAULT_AGY_ARGS]);

    await agy.session('ses_cut', DIRECTORY, refuse);

    const forgotten = agy.forget('ses_cut');

    await agy.dispose();
    await forgotten;

    expect(logs).not.toContain('could not close the agy session');
  });
});
