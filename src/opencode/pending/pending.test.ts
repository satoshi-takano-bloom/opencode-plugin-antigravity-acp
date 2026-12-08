import { spawnSync } from 'node:child_process';

import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createPendingStore } from './pending.ts';

const session = 'session';
const input = {
  kind: 'text',
  text: 'next',
} as const;

const result = {
  toolCallId: 'opencode-test',
  result: {
    content: [],
  },
};

const stageFile = () => Promise.reject(new Error('unexpected attachment'));

afterEach(() => {
  vi.useRealTimers();
});

describe('pending deliveries', () => {
  it('does not wait for unknown sessions', async () => {
    vi.useFakeTimers();
    const store = createPendingStore();

    store.cancel(session, 'unknown');
    store.markPromptConsumed(session);
    store.markToolResultsConsumed(session);
    store.clearTurn(session);

    expect(store.consumeToolResults(session)).toEqual([]);
    await expect(store.consumePrompt(session, stageFile)).resolves.toEqual([]);
  });

  it('waits for promotion of a retained queue item even without a prompt hook', async () => {
    const store = createPendingStore();

    store.enqueue(session, 'later', input);
    store.clearTurn(session);

    const waiting = store.consumePrompt(session, stageFile);

    store.cancel(session, 'unrelated');
    store.deliver(session, 'later');
    await expect(waiting).resolves.toEqual([{ type: 'text', text: 'next' }]);
    await expect(store.consumePrompt(session, stageFile)).resolves.toEqual([]);
  });

  it('waits for the matching enqueue after an early delivery', async () => {
    const store = createPendingStore();

    store.deliver(session, 'early');

    const waiting = store.consumePrompt(session, stageFile);

    store.cancel(session, 'unrelated');
    store.enqueue(session, 'early', input);
    await expect(waiting).resolves.toEqual([{ type: 'text', text: 'next' }]);
    await expect(store.consumePrompt(session, stageFile)).resolves.toEqual([]);
  });

  it('does not keep an otherwise idle Node process alive until the delivery deadline', () => {
    const module = new URL('./pending.ts', import.meta.url);
    const script = `
      import { createPendingStore } from ${JSON.stringify(module.href)};
      const store = createPendingStore({ waitTimeout: 100 });
      store.expectPrompt('session', 'message');
      void store.consumePrompt('session', () => Promise.reject()).then(() => { process.exitCode = 1; });
    `;

    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { timeout: 5000 });

    expect(child.status).toBe(0);
  });

  it('acknowledges direct input even when its events arrive late, without consuming the next turn', async () => {
    vi.useFakeTimers();

    const store = createPendingStore({ waitTimeout: 20 });

    store.expectPrompt(session, 'direct');
    store.enqueue(session, 'next-turn', input);
    store.addDelivered(session, { kind: 'text', text: 'direct' });
    store.recordToolResult(session, result);
    store.markPromptConsumed(session);
    store.enqueue(session, 'direct', input);
    store.deliver(session, 'direct');

    expect(store.consumeToolResults(session)).toEqual([]);

    const waiting = store.consumePrompt(session, stageFile);

    await vi.advanceTimersByTimeAsync(20);
    await expect(waiting).resolves.toEqual([]);

    store.clearTurn(session);
    store.deliver(session, 'next-turn');
    await expect(store.consumePrompt(session, stageFile)).resolves.toEqual([{ type: 'text', text: 'next' }]);
  });

  it('handles deliveries before their enqueue, including an intervening direct model call', async () => {
    const store = createPendingStore();

    store.deliver(session, 'direct');
    store.markPromptConsumed(session);
    store.enqueue(session, 'direct', input);
    store.deliver(session, 'recovered');
    store.enqueue(session, 'recovered', input);
    await expect(store.consumePrompt(session, stageFile)).resolves.toEqual([{ type: 'text', text: 'next' }]);
  });

  it.each(['clear', 'clearTurn'] as const)('does not resume a notified waiter across %s', async (end) => {
    const store = createPendingStore({ waitTimeout: 20 });

    store.expectPrompt(session, 'first');
    store.enqueue(session, 'later', input);

    const old = store.consumePrompt(session, stageFile);

    store.addDelivered(session, { kind: 'text', text: 'old' });
    store[end](session);
    store.deliver(session, 'later');

    await expect(old).resolves.toEqual([]);
    await expect(store.consumePrompt(session, stageFile)).resolves.toEqual(
      end === 'clear' ? [] : [{ type: 'text', text: 'next' }],
    );
  });

  it('consumes tool results independently of delivered, queued and expected user inputs', async () => {
    vi.useFakeTimers();
    const store = createPendingStore();

    store.expectPrompt(session, 'expected');
    store.enqueue(session, 'expected', input);
    store.recordToolResult(session, result);
    store.addDelivered(session, { kind: 'text', text: 'first' });
    store.markToolResultsConsumed(session);
    expect(store.consumeToolResults(session)).toEqual([]);

    store.recordToolResult(session, result);
    expect(store.consumeToolResults(session)).toEqual([result]);
    expect(store.consumeToolResults(session)).toEqual([]);
    await expect(store.consumePrompt(session, stageFile)).resolves.toEqual([{ type: 'text', text: 'first' }]);

    const waiting = store.consumePrompt(session, stageFile);

    store.deliver(session, 'expected');
    await expect(waiting).resolves.toEqual([{ type: 'text', text: 'next' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits only until cancellation of the last expected input, or the deadline', async () => {
    vi.useFakeTimers();
    const store = createPendingStore({ waitTimeout: 20 });

    store.expectPrompt(session, 'one');
    store.expectPrompt(session, 'two');

    const waiting = store.consumePrompt(session, stageFile);

    store.cancel(session, 'one');
    expect(vi.getTimerCount()).toBe(1);

    store.cancel(session, 'two');
    await expect(waiting).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    store.expectPrompt(session, 'timeout');
    const expired = store.consumePrompt(session, stageFile);

    await vi.advanceTimersByTimeAsync(20);
    await expect(expired).resolves.toEqual([]);
  });

  it.each(['clearTurn', 'clear', 'dispose', 'markPromptConsumed'] as const)('wakes a waiting consumer on %s', async (end) => {
    vi.useFakeTimers();
    const store = createPendingStore();

    store.expectPrompt(session, 'expected');
    const waiting = store.consumePrompt(session, stageFile);

    store[end](session);
    await expect(waiting).resolves.toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('replaces an earlier wait and removes the timer on abort', async () => {
    vi.useFakeTimers();
    const store = createPendingStore();
    const controller = new AbortController();
    const error = new Error('interrupted');

    store.expectPrompt(session, 'expected');
    const replaced = store.consumePrompt(session, stageFile);
    const waiting = store.consumePrompt(session, stageFile, controller.signal);

    await expect(replaced).resolves.toEqual([]);
    controller.abort(error);
    await expect(waiting).rejects.toBe(error);
    await expect(store.consumePrompt(session, stageFile, controller.signal)).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('renders directory listings, skips empty inputs and preserves delivery order', async () => {
    const store = createPendingStore();

    store.expectPrompt(session, 'expected');
    const waiting = store.consumePrompt(session, stageFile);

    store.addDelivered(session, {
      kind: 'user',
      text: 'open',
      skills: [{}, { text: 'skill' }],
      files: [
        { mime: 'application/x-directory', name: 'docs', data: Buffer.from('one.txt').toString('base64') },
        { mime: 'application/x-directory', data: '' },
      ],
    });
    store.addDelivered(session, { kind: 'user', text: '' });
    store.cancel(session, 'expected');
    store.addDelivered(session, input);
    await expect(waiting).resolves.toEqual([
      { type: 'text', text: 'skill' },
      { type: 'text', text: 'open' },
      { type: 'text', text: 'Attached directory: docs\none.txt' },
      { type: 'text', text: 'Attached directory: directory' },
      { type: 'text', text: 'next' },
    ]);
  });
});
