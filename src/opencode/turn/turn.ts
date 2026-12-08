import type { FinishReason, StreamPart } from '../ai-sdk/ai-sdk.types.ts';
import type { AgyToolCall } from '../tools/tools.types.ts';
import type { BlockKind, FinishUsage, OpenBlock, ToolResult, ToolState, TurnTranslator, TurnUsage } from './turn.types.ts';
import type { PromptResponse, StopReason, ToolCall, ToolCallContent, ToolCallUpdate } from '@agentclientprotocol/sdk';

const FINISH_REASONS: Readonly<Record<StopReason, FinishReason['unified']>> = {
  end_turn: 'stop',
  max_tokens: 'length',
  max_turn_requests: 'length',
  refusal: 'content-filter',
  cancelled: 'other',
};

/**
 * Creates the translator for one turn.
 *
 * @param isBridged Tells `agy`'s calls to the bridge by their tool name (`mcp_opencode_skill`) or, for its generic
 * `call_mcp_tool`, by their input; those are not streamed. By default none is.
 *
 * @returns A translator with no open block and no tool calls.
 */
export function createTurnTranslator(isBridged: (call: AgyToolCall) => boolean = () => false): TurnTranslator {
  const tools = new Map<string, ToolState>();

  // `agy`'s calls to the bridge: OpenCode shows the tool call it runs itself, so they are not streamed.
  const bridged = new Set<string>();

  let open: OpenBlock | undefined;
  let blocks = 0;
  let contextTokens: number | undefined;

  function close(): StreamPart[] {
    if (!open) {
      return [];
    }

    const { kind, id } = open;

    open = undefined;

    return [kind === 'text' ? { type: 'text-end', id } : { type: 'reasoning-end', id }];
  }

  function delta(kind: BlockKind, text: string): StreamPart[] {
    const parts: StreamPart[] = [];

    if (open?.kind !== kind) {
      parts.push(...close());
      blocks += 1;
      open = { kind, id: `${kind}-${blocks}` };
      parts.push(kind === 'text' ? { type: 'text-start', id: open.id } : { type: 'reasoning-start', id: open.id });
    }

    const { id } = open;

    parts.push(kind === 'text' ? { type: 'text-delta', id, delta: text } : { type: 'reasoning-delta', id, delta: text });

    return parts;
  }

  function toolCall(call: ToolCall | ToolCallUpdate): StreamPart[] {
    const name = call.name ?? call.kind ?? 'tool';
    const title = call.title ?? name;

    tools.set(call.toolCallId, { name, title, settled: false });

    return [
      ...close(),
      {
        type: 'tool-call',
        toolCallId: call.toolCallId,
        toolName: name,
        input: JSON.stringify(toolInput(title, call.rawInput)),
        providerExecuted: true,
        dynamic: true,
      },
    ];
  }

  function toolResult(toolCallId: string, result: ToolResult, isError: boolean): StreamPart[] {
    const tool = tools.get(toolCallId);

    if (!tool || tool.settled) {
      return [];
    }

    tool.settled = true;

    return [{ type: 'tool-result', toolCallId, toolName: tool.name, result, isError, dynamic: true }];
  }

  function settle(call: ToolCall | ToolCallUpdate): StreamPart[] {
    if (call.status !== 'completed' && call.status !== 'failed') {
      return [];
    }

    return toolResult(call.toolCallId, resultOf(call), call.status === 'failed');
  }

  return {
    update: (update) => {
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          return update.content.type === 'text' ? delta('text', update.content.text) : [];
        }

        case 'agent_thought_chunk': {
          return update.content.type === 'text' ? delta('reasoning', update.content.text) : [];
        }

        case 'tool_call': {
          if (isBridged(update)) {
            bridged.add(update.toolCallId);

            return [];
          }

          return [...toolCall(update), ...settle(update)];
        }

        case 'tool_call_update': {
          if (bridged.has(update.toolCallId) || isBridged(update)) {
            bridged.add(update.toolCallId);

            return [];
          }

          const known = tools.get(update.toolCallId);

          if (known && update.title) {
            known.title = update.title;
          }

          return [...(known ? [] : toolCall(update)), ...settle(update)];
        }

        case 'usage_update': {
          contextTokens = update.used;

          return [];
        }

        default: {
          return [];
        }
      }
    },
    unsettled: () => {
      return [...tools.values()].some((tool) => !tool.settled);
    },
    bridgeCall: (toolCallId, toolName, input) => {
      return [...close(), { type: 'tool-call', toolCallId, toolName, input }];
    },
    park: () => {
      // Reporting occupancy on an intermediate tool step can trigger OpenCode compaction mid-turn.
      // Only finish() reports the real usage.
      const usage = usageOf(undefined, 0);

      return [...close(), { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage }];
    },
    finish: (response) => {
      const parts = close();

      for (const toolCallId of tools.keys()) {
        parts.push(...toolResult(toolCallId, { output: `Not finished: the turn ended (${response.stopReason}).` }, true));
      }

      parts.push({
        type: 'finish',
        finishReason: { unified: FINISH_REASONS[response.stopReason], raw: response.stopReason },
        usage: usageOf(readTurnUsage(response), contextTokens),
      });

      return parts;
    },
  };
}

/**
 * Builds the AI SDK usage OpenCode records. OpenCode 2.4.1 counts a message's input from `inputTokens.noCache`, not
 * from `total`, so every count goes where it reads it.
 *
 * On multi-step turns (with tool calls), `agy`'s `PromptResponse.usage` sums every internal model call, which can
 * exceed the context window, while `usage_update.used` (`contextTokens`) is the current context occupancy. When the
 * turn's summed counts exceed `contextTokens`, report `contextTokens` so OpenCode's context percentage stays accurate.
 *
 * @param usage The turn's counts from `agy`, when it sent them.
 * @param contextTokens The context used, from the turn's last `usage_update`: the input when there are no counts, and
 * the ceiling when `usage` is a multi-step sum.
 */
function usageOf(usage: TurnUsage | undefined, contextTokens: number | undefined): FinishUsage {
  if (!usage) {
    return {
      inputTokens: { total: contextTokens, noCache: contextTokens, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    };
  }

  const { inputTokens, outputTokens, thoughtTokens, cachedReadTokens, cachedWriteTokens } = usage;
  const inputTotal = inputTokens + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0);

  if (contextTokens !== undefined && inputTotal + outputTokens > contextTokens) {
    if (outputTokens > contextTokens) {
      return {
        inputTokens: scaledInput(contextTokens, inputTotal, cachedReadTokens, cachedWriteTokens),
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      };
    }

    const input = contextTokens - outputTokens;

    return {
      inputTokens: scaledInput(input, inputTotal, cachedReadTokens, cachedWriteTokens),
      outputTokens: {
        total: outputTokens,
        text: thoughtTokens === undefined ? outputTokens : Math.max(0, outputTokens - thoughtTokens),
        reasoning: thoughtTokens,
      },
    };
  }

  return {
    inputTokens: {
      total: inputTotal,
      noCache: inputTokens,
      cacheRead: cachedReadTokens,
      cacheWrite: cachedWriteTokens,
    },
    outputTokens: {
      total: outputTokens,
      text: thoughtTokens === undefined ? outputTokens : Math.max(0, outputTokens - thoughtTokens),
      reasoning: thoughtTokens,
    },
  };
}

function scaledInput(
  budget: number,
  inputTotal: number,
  cachedReadTokens: number | undefined,
  cachedWriteTokens: number | undefined,
): FinishUsage['inputTokens'] {
  if (inputTotal === 0) {
    return { total: budget, noCache: budget, cacheRead: undefined, cacheWrite: undefined };
  }

  const cacheRead = cachedReadTokens === undefined ? undefined : Math.round((budget * cachedReadTokens) / inputTotal);
  const cacheReadCount = cacheRead ?? 0;

  const cacheWrite =
    cachedWriteTokens === undefined
      ? undefined
      : Math.min(budget - cacheReadCount, Math.round((budget * cachedWriteTokens) / inputTotal));

  const noCache = budget - cacheReadCount - (cacheWrite ?? 0);

  return { total: budget, noCache, cacheRead, cacheWrite };
}

function readTurnUsage(response: PromptResponse): TurnUsage | undefined {
  const usage: unknown = 'usage' in response ? response.usage : undefined;

  if (usage === null || typeof usage !== 'object') {
    return undefined;
  }

  const count = (key: string): number | undefined => {
    const value: unknown = key in usage ? Reflect.get(usage, key) : undefined;

    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
  };

  const inputTokens = count('inputTokens');
  const outputTokens = count('outputTokens');

  if (inputTokens === undefined || outputTokens === undefined) {
    return undefined;
  }

  return {
    inputTokens,
    outputTokens,
    thoughtTokens: count('thoughtTokens'),
    cachedReadTokens: count('cachedReadTokens'),
    cachedWriteTokens: count('cachedWriteTokens'),
  };
}

function toolInput(title: string, rawInput: unknown): Record<string, unknown> {
  if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return { title, ...rawInput };
  }

  return rawInput === undefined ? { title } : { title, input: rawInput };
}

function resultOf(call: ToolCall | ToolCallUpdate): ToolResult {
  const output = (call.content ?? []).map(describeContent).filter((text) => text.length > 0);

  if (output.length > 0) {
    return { output: output.join('\n\n') };
  }

  if (typeof call.rawOutput === 'string') {
    return { output: call.rawOutput };
  }

  return { output: call.rawOutput === undefined ? '' : JSON.stringify(call.rawOutput) };
}

function describeContent(content: ToolCallContent): string {
  switch (content.type) {
    case 'content': {
      return content.content.type === 'text' ? content.content.text : `[${content.content.type}]`;
    }

    case 'diff': {
      return `${content.oldText == null ? 'Created' : 'Edited'} ${content.path}`;
    }

    case 'terminal': {
      return `[terminal ${content.terminalId}]`;
    }

    default: {
      // A subagent session reference: nothing to show in the result.
      return '';
    }
  }
}
