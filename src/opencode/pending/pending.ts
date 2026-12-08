import { fileBlock } from '../prompt/prompt.ts';

import type { StageFile } from '../prompt/prompt.types.ts';
import type { PendingOptions, PendingSession, PendingStore, StagedInput } from './pending.types.ts';
import type { ContentBlock } from '@agentclientprotocol/sdk';

/**
 * Keeps only live inputs and tool answers from this location's hooks and events.
 *
 * @param options Overrides the maximum wait for asynchronous delivery.
 *
 * @returns An empty store scoped to this setup instance.
 */
export function createPendingStore({ waitTimeout = 2_000 }: PendingOptions = {}): PendingStore {
  const sessions = new Map<string, PendingSession>();

  function session(id: string): PendingSession {
    let state = sessions.get(id);

    if (!state) {
      state = newTurn(new Map());
      sessions.set(id, state);
    }

    return state;
  }

  function addDelivered(id: string, input: StagedInput): void {
    const state = session(id);

    state.delivered.push(input);
    state.waiter?.(true);
  }

  function clear(id: string): void {
    sessions.get(id)?.waiter?.(false);
    sessions.delete(id);
  }

  return {
    expectPrompt: (id, messageID) => {
      session(id).inFlight.add(messageID);
    },
    enqueue: (id, inboxID, input) => {
      const state = session(id);

      if (state.consumedIds.has(inboxID)) {
        return;
      }

      if (state.early.delete(inboxID)) {
        addDelivered(id, input);
      } else {
        state.queued.set(inboxID, input);
      }
    },
    deliver: (id, inboxID) => {
      const state = session(id);
      const input = state.queued.get(inboxID);

      state.inFlight.delete(inboxID);
      state.queued.delete(inboxID);

      if (!state.consumedIds.has(inboxID)) {
        if (input) {
          addDelivered(id, input);
        } else {
          state.early.add(inboxID);
        }
      }
    },
    cancel: (id, inboxID) => {
      const state = sessions.get(id);

      if (state) {
        state.queued.delete(inboxID);
        state.inFlight.delete(inboxID);
        state.consumedIds.delete(inboxID);
        state.early.delete(inboxID);

        if (state.inFlight.size === 0 && state.early.size === 0 && state.queued.size === 0 && state.delivered.length === 0) {
          state.waiter?.(false);
        }
      }
    },
    addDelivered,
    recordToolResult: (id, result) => {
      session(id).toolResults.push(result);
    },
    markPromptConsumed: (id) => {
      const state = sessions.get(id);

      if (state) {
        state.delivered.length = 0;
        state.toolResults.length = 0;

        for (const inboxID of [...state.inFlight, ...state.early]) {
          state.consumedIds.add(inboxID);
        }

        state.inFlight.clear();
        state.early.clear();
        state.waiter?.(false);
      }
    },
    markToolResultsConsumed: (id) => {
      sessions.get(id)?.toolResults.splice(0);
    },
    consumeToolResults: (id) => sessions.get(id)?.toolResults.splice(0) ?? [],
    consumePrompt: async (id, stageFile, signal) => {
      signal?.throwIfAborted();

      const state = sessions.get(id);

      if (!state) {
        return [];
      }

      if (state.delivered.length === 0 && (state.inFlight.size > 0 || state.early.size > 0 || state.queued.size > 0)) {
        state.waiter?.(false);

        const ready = await new Promise<boolean>((resolve) => {
          const settle = (delivered: boolean) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', stop);
            delete state.waiter;
            resolve(delivered);
          };

          const stop = () => settle(false);
          const timer = setTimeout(stop, waitTimeout);

          timer.unref();
          state.waiter = settle;
          signal?.addEventListener('abort', stop, { once: true });
        });

        signal?.throwIfAborted();

        // A clear between notification and this continuation invalidates the old consumer.
        if (!ready || sessions.get(id) !== state) {
          return [];
        }
      }

      return blocksOf(state.delivered.splice(0), stageFile);
    },
    clearTurn: (id) => {
      const queued = sessions.get(id)?.queued;

      clear(id);

      if (queued && queued.size > 0) {
        sessions.set(id, newTurn(queued));
      }
    },
    clear,
    dispose: () => {
      for (const id of sessions.keys()) {
        clear(id);
      }
    },
  };
}

function newTurn(queued: Map<string, StagedInput>): PendingSession {
  return {
    inFlight: new Set(),
    early: new Set(),
    consumedIds: new Set(),
    queued,
    delivered: [],
    toolResults: [],
  };
}

async function blocksOf(inputs: readonly StagedInput[], stageFile: StageFile): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];

  for (const input of inputs) {
    if (input.kind === 'user') {
      for (const skill of input.skills ?? []) {
        if (skill.text) {
          blocks.push({ type: 'text', text: skill.text });
        }
      }
    }

    if (input.text) {
      blocks.push({ type: 'text', text: input.text });
    }

    if (input.kind === 'user') {
      for (const file of input.files ?? []) {
        if (file.mime === 'application/x-directory') {
          const listing = Buffer.from(file.data, 'base64').toString('utf8');

          blocks.push({
            type: 'text',
            text: `Attached directory: ${file.name ?? 'directory'}${listing ? `\n${listing}` : ''}`,
          });
        } else {
          blocks.push(
            await fileBlock(
              {
                type: 'file',
                data: file.data,
                mediaType: file.mime,
                ...(file.name === undefined ? {} : { filename: file.name }),
              },
              stageFile,
            ),
          );
        }
      }
    }
  }

  return blocks;
}
