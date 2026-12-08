import { randomUUID } from 'node:crypto';

import { isBridgedToolName } from '../tools/tools.ts';
import { BRIDGED_CALL_PREFIX } from '../tools/tools.types.ts';
import { createTurnTranslator } from '../turn/turn.ts';

import { PARK_SETTLE, PARK_TTL, PREVIOUS_TURN_TIMEOUT } from './turn-runner.types.ts';

import type { CallToolResult } from '../../mcp/bridge/bridge.types.ts';
import type { StreamPart } from '../ai-sdk/ai-sdk.types.ts';
import type { LiveTurn, TurnRunner, TurnRunnerOptions, TurnSink } from './turn-runner.types.ts';
import type { SessionUpdate } from '@agentclientprotocol/sdk';

/**
 * The answer to a bridged call that no turn can take.
 */
const NO_TURN: CallToolResult = {
  content: [
    {
      type: 'text',
      text: 'No OpenCode turn is waiting for this tool call.',
    },
  ],
  isError: true,
};

/**
 * The answer to a bridged call whose turn ended, was cancelled, or moved on before OpenCode ran it.
 */
const TURN_OVER: CallToolResult = {
  content: [
    {
      type: 'text',
      text: 'The turn ended before OpenCode ran this tool.',
    },
  ],
  isError: true,
};

/**
 * What a model call that resumes no turn streams: nothing but a `finish`.
 */
const NOTHING_LEFT: readonly StreamPart[] = [
  {
    type: 'stream-start',
    warnings: [],
  },
  {
    type: 'finish',
    finishReason: {
      unified: 'stop',
      raw: 'end_turn',
    },
    usage: {
      inputTokens: {
        total: 0,
        noCache: 0,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: undefined,
        text: undefined,
        reasoning: undefined,
      },
    },
  },
];

/**
 * No tools bridged.
 */
const NONE: ReadonlySet<string> = new Set();

/**
 * Creates the turn runner of one runtime.
 *
 * @param options The timings and the bridged tools of each session; the defaults suit production.
 *
 * @returns The runner, with no turn.
 */
export function createTurnRunner(options: TurnRunnerOptions = {}): TurnRunner {
  const settle = options.settle ?? PARK_SETTLE;
  const ttl = options.ttl ?? PARK_TTL;
  const previousTurnTimeout = options.previousTurnTimeout ?? PREVIOUS_TURN_TIMEOUT;
  const offered = options.offered ?? (() => NONE);

  const turns = new Map<string, LiveTurn>();

  function drop(turn: LiveTurn): void {
    stopTimers(turn);

    if (turns.get(turn.sessionID) === turn) {
      turns.delete(turn.sessionID);
    }
  }

  function cancel(turn: LiveTurn): void {
    clearTimeout(turn.settleTimer);
    turn.settleTimer = undefined;
    turn.parkWaiting = false;
    answerPending(turn, TURN_OVER);
    turn.controller.abort();

    if (turn.ended) {
      drop(turn);
    }
  }

  function park(turn: LiveTurn, sink: TurnSink): void {
    turn.settleTimer = undefined;

    // A result of agy's own tools belongs in the step of its call: wait for them (see `onUpdate`).
    if (turn.translator.unsettled()) {
      turn.parkWaiting = true;

      return;
    }

    turn.parkWaiting = false;
    emit(turn, turn.translator.park());
    turn.awaiting.clear();

    for (const toolCallId of turn.pending.keys()) {
      turn.awaiting.add(toolCallId);
    }

    turn.sink = undefined;
    sink.close();

    turn.ttlTimer = setTimeout(() => cancel(turn), ttl);
    turn.ttlTimer.unref();
  }

  // Every path that takes the sink away (parking, the end, a cancellation, a new model call) clears this timer first.
  function schedulePark(turn: LiveTurn, sink: TurnSink): void {
    clearTimeout(turn.settleTimer);
    turn.settleTimer = setTimeout(() => park(turn, sink), settle);
    turn.settleTimer.unref();
  }

  function end(turn: LiveTurn, parts: readonly StreamPart[]): void {
    clearTimeout(turn.settleTimer);
    turn.settleTimer = undefined;
    turn.parkWaiting = false;
    answerPending(turn, TURN_OVER);
    turn.ended = true;
    emit(turn, parts);

    const { sink } = turn;

    // A parked turn that ended on its own, or because agy cut its call, keeps its closing parts for the model call that
    // resumes it, until the parked-turn timer drops it; one cancelled otherwise is dropped at once.
    if (sink) {
      turn.sink = undefined;
      sink.close();
      drop(turn);
    } else if (turn.controller.signal.aborted && !turn.keep) {
      drop(turn);
    }
  }

  function attach(turn: LiveTurn, abortSignal: AbortSignal | undefined): ReadableStream<StreamPart> {
    // A second model call for the same results replaces the first.
    clearTimeout(turn.settleTimer);
    turn.settleTimer = undefined;
    turn.parkWaiting = false;
    turn.sink?.close();

    let current: TurnSink | undefined;

    const abortTurn = () => cancel(turn);

    return new ReadableStream<StreamPart>({
      start: (controller) => {
        // Whoever closes the sink takes it from the turn first, so it is closed once and never written after.
        const sink: TurnSink = {
          enqueue: (part) => controller.enqueue(part),
          close: () => {
            abortSignal?.removeEventListener('abort', abortTurn);
            controller.close();
          },
        };

        current = sink;
        turn.sink = sink;
        sink.enqueue({ type: 'stream-start', warnings: [] });
        emit(turn, turn.buffer.splice(0));

        if (turn.ended) {
          turn.sink = undefined;
          sink.close();
          drop(turn);

          return;
        }

        if (turn.pending.size > 0) {
          schedulePark(turn, sink);
        }

        if (abortSignal?.aborted) {
          abortTurn();
        } else {
          abortSignal?.addEventListener('abort', abortTurn, { once: true });
        }
      },
      cancel: () => {
        abortSignal?.removeEventListener('abort', abortTurn);

        // A closed model call can still be cancelled while it holds unread parts: only the turn's current one counts.
        if (turn.sink !== current) {
          return;
        }

        turn.sink = undefined;
        cancel(turn);
      },
    });
  }

  async function close(sessionID: string, abortSignal?: AbortSignal): Promise<void> {
    const previous = turns.get(sessionID);

    if (!previous) {
      return;
    }

    cancel(previous);

    const { promise: stopped, resolve } = Promise.withResolvers<'ended' | 'timeout' | 'aborted'>();
    const timer = setTimeout(() => resolve('timeout'), previousTurnTimeout);

    const onAbort = () => resolve('aborted');

    abortSignal?.addEventListener('abort', onAbort, { once: true });

    if (abortSignal?.aborted) {
      resolve('aborted');
    }

    void previous.done.then(() => resolve('ended'));

    try {
      if ((await stopped) === 'aborted') {
        throw abortSignal?.reason;
      }
    } finally {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
    }

    drop(previous);
  }

  return {
    close,
    start: async (sessionID, run, abortSignal) => {
      await close(sessionID, abortSignal);

      const { promise: done, resolve } = Promise.withResolvers<void>();
      const bridged = offered(sessionID);

      const turn: LiveTurn = {
        sessionID,
        translator: createTurnTranslator((name) => isBridgedToolName(name, bridged)),
        controller: new AbortController(),
        pending: new Map(),
        issued: new Set(),
        awaiting: new Set(),
        buffer: [],
        done,
        sink: undefined,
        ended: false,
        parkWaiting: false,
        keep: false,
        settleTimer: undefined,
        ttlTimer: undefined,
      };

      turns.set(sessionID, turn);

      const stream = attach(turn, abortSignal);

      const onUpdate = (update: SessionUpdate) => {
        if (turn.ended) {
          return;
        }

        emit(turn, turn.translator.update(update));

        if (turn.parkWaiting && turn.sink && !turn.translator.unsettled()) {
          park(turn, turn.sink);
        }
      };

      const runTurn = async () => {
        try {
          const response = await run(onUpdate, turn.controller.signal);

          end(turn, turn.translator.finish(response));
        } catch (error: unknown) {
          end(turn, [{ type: 'error', error }]);
        } finally {
          resolve();
        }
      };

      void runTurn();

      return stream;
    },
    resume: (sessionID, results, abortSignal) => {
      const turn = turns.get(sessionID);

      if (!turn || !results.some((result) => turn.issued.has(result.toolCallId))) {
        return new ReadableStream<StreamPart>({
          start: (controller) => {
            for (const part of NOTHING_LEFT) {
              controller.enqueue(part);
            }

            controller.close();
          },
        });
      }

      clearTimeout(turn.ttlTimer);
      turn.ttlTimer = undefined;

      for (const { toolCallId, result } of results) {
        const call = turn.pending.get(toolCallId);

        turn.pending.delete(toolCallId);
        call?.respond(result);
      }

      // OpenCode got these calls and sent no result for them: agy must not wait for them.
      for (const toolCallId of turn.awaiting) {
        turn.pending.get(toolCallId)?.respond(TURN_OVER);
        turn.pending.delete(toolCallId);
      }

      turn.awaiting.clear();

      return attach(turn, abortSignal);
    },
    call: (sessionID, call) => {
      const turn = turns.get(sessionID);

      if (!turn || turn.ended || turn.controller.signal.aborted) {
        call.respond(NO_TURN);

        return;
      }

      const toolCallId = `${BRIDGED_CALL_PREFIX}${randomUUID()}`;

      const onCut = () => {
        // agy gave up on a call OpenCode has not answered (its 3-minute limit): the turn ends rather than run on unseen.
        if (turn.pending.delete(toolCallId) && !turn.ended && !turn.controller.signal.aborted) {
          turn.keep = true;
          cancel(turn);
        }
      };

      turn.issued.add(toolCallId);
      turn.pending.set(toolCallId, call);
      call.signal.addEventListener('abort', onCut, { once: true });
      emit(turn, turn.translator.bridgeCall(toolCallId, call.name, JSON.stringify(call.arguments)));

      if (turn.sink) {
        schedulePark(turn, turn.sink);
      }
    },
    interrupt: (sessionID) => {
      const turn = turns.get(sessionID);

      if (turn && !turn.sink) {
        cancel(turn);
      }
    },
    dispose: () => {
      for (const turn of turns.values()) {
        stopTimers(turn);
        cancel(turn);
      }

      turns.clear();
    },
  };
}

function emit(turn: LiveTurn, parts: readonly StreamPart[]): void {
  for (const part of parts) {
    if (turn.sink) {
      turn.sink.enqueue(part);
    } else {
      turn.buffer.push(part);
    }
  }
}

function stopTimers(turn: LiveTurn): void {
  clearTimeout(turn.settleTimer);
  clearTimeout(turn.ttlTimer);
  turn.settleTimer = undefined;
  turn.ttlTimer = undefined;
}

function answerPending(turn: LiveTurn, result: CallToolResult): void {
  for (const call of turn.pending.values()) {
    call.respond(result);
  }

  turn.pending.clear();
}
