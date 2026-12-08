import { describe, expect, it } from 'vite-plus/test';

import { isBridgedCall } from '../tools/tools.ts';

import { createTurnTranslator } from './turn.ts';

describe('createTurnTranslator', () => {
  it('streams thoughts and text as separate blocks, closing each before the next opens', () => {
    const translator = createTurnTranslator();

    const parts = [
      ...translator.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Hmm' } }),
      ...translator.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } }),
      ...translator.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } }),
      ...translator.finish({ stopReason: 'end_turn' }),
    ];

    expect(parts.map((part) => part.type)).toEqual([
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-delta',
      'text-end',
      'finish',
    ]);

    expect(parts).toContainEqual({ type: 'text-delta', id: 'text-2', delta: 'lo' });
  });

  it('reports agy’s tools as provider-executed calls with their results', () => {
    const translator = createTurnTranslator();

    const parts = [
      ...translator.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        title: 'List files',
        kind: 'execute',
        rawInput: { command: 'ls' },
      }),
      ...translator.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'c1',
        status: 'completed',
        content: [
          { type: 'content', content: { type: 'text', text: 'a.txt' } },
          { type: 'diff', path: '/repo/b.txt', newText: 'b' },
        ],
      }),
    ];

    expect(parts).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'execute',
        input: JSON.stringify({ title: 'List files', command: 'ls' }),
        providerExecuted: true,
        dynamic: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'execute',
        result: { output: 'a.txt\n\nCreated /repo/b.txt' },
        isError: false,
        dynamic: true,
      },
    ]);
  });

  it('marks failed tools as errors and settles unfinished ones when the turn ends', () => {
    const translator = createTurnTranslator();

    translator.update({ sessionUpdate: 'tool_call', toolCallId: 'failed', title: 'Read', kind: 'read' });
    translator.update({ sessionUpdate: 'tool_call', toolCallId: 'running', title: 'Build', kind: 'execute' });

    const failed = translator.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'failed',
      status: 'failed',
      rawOutput: 'no such file',
    });

    const closing = translator.finish({ stopReason: 'cancelled' });

    expect(failed).toContainEqual(expect.objectContaining({ type: 'tool-result', toolCallId: 'failed', isError: true }));

    expect(closing[0]).toMatchObject({ type: 'tool-result', toolCallId: 'running', isError: true });
    expect(closing.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'other', raw: 'cancelled' } });
  });

  it('reports the context usage agy last sent when the turn has no token counts', () => {
    const translator = createTurnTranslator();

    translator.update({ sessionUpdate: 'usage_update', used: 4200, size: 1_000_000 });

    expect(translator.finish({ stopReason: 'max_tokens' }).at(-1)).toMatchObject({
      finishReason: { unified: 'length' },
      usage: { inputTokens: { total: 4200, noCache: 4200 } },
    });
  });

  it('reports the turn’s token counts where OpenCode reads them', () => {
    const translator = createTurnTranslator();

    translator.update({ sessionUpdate: 'usage_update', used: 11_461, size: 1_048_576 });

    // A second turn as agy 1.5.16 sent it: input excludes the cache reads, output includes the thoughts.
    const response = {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 2144,
        outputTokens: 26,
        cachedReadTokens: 9291,
        cachedWriteTokens: 0,
        thoughtTokens: 25,
        totalTokens: 11_461,
      },
    } as const;

    expect(translator.finish(response).at(-1)).toMatchObject({
      usage: {
        inputTokens: { total: 11_435, noCache: 2144, cacheRead: 9291, cacheWrite: 0 },
        outputTokens: { total: 26, text: 1, reasoning: 25 },
      },
    });
  });

  it('ignores token counts that are not counts', () => {
    const translator = createTurnTranslator();

    translator.update({ sessionUpdate: 'usage_update', used: 300, size: 1_048_576 });

    const response = { stopReason: 'end_turn', usage: { inputTokens: -1, outputTokens: 'many' } } as const;

    expect(translator.finish(response).at(-1)).toMatchObject({ usage: { inputTokens: { total: 300, noCache: 300 } } });
  });

  it('caps multi-step cumulative usage to the context occupancy from usage_update', () => {
    const translator = createTurnTranslator();

    translator.update({ sessionUpdate: 'usage_update', used: 150_000, size: 1_048_576 });

    // A multi-step turn where agy sums every internal model call (1.55M total) while the context window holds 150k.
    const response = {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 150_000,
        outputTokens: 10_000,
        cachedReadTokens: 1_400_000,
        cachedWriteTokens: 0,
        thoughtTokens: 8_000,
        totalTokens: 1_560_000,
      },
    } as const;

    expect(translator.finish(response).at(-1)).toMatchObject({
      usage: {
        inputTokens: { total: 140_000, noCache: 13_548, cacheRead: 126_452, cacheWrite: 0 },
        outputTokens: { total: 10_000, text: 2_000, reasoning: 8_000 },
      },
    });
  });

  it('falls back to usage_update when cumulative output exceeds the post-compaction context', () => {
    const translator = createTurnTranslator();

    translator.update({ sessionUpdate: 'usage_update', used: 5_000, size: 1_048_576 });

    const response = {
      stopReason: 'end_turn',
      usage: {
        inputTokens: 100_000,
        outputTokens: 12_000,
        cachedReadTokens: 500_000,
      },
    } as const;

    expect(translator.finish(response).at(-1)).toMatchObject({
      usage: {
        inputTokens: { total: 5_000, noCache: 833, cacheRead: 4_167, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
    });

    const zeroInput = createTurnTranslator();
    const zeroResponse = { stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 200 } } as const;

    zeroInput.update({ sessionUpdate: 'usage_update', used: 100, size: 1_048_576 });
    expect(zeroInput.finish(zeroResponse).at(-1)).toMatchObject({
      usage: {
        inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
    });
  });

  it('handles edge cases in updates, tool content, raw outputs and usage', () => {
    const translator = createTurnTranslator();

    // Non-text chunks and unhandled session updates emit nothing.
    expect(
      translator.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: 'AA==', mimeType: 'image/png' },
      }),
    ).toEqual([]);

    expect(
      translator.update({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'image', data: 'AA==', mimeType: 'image/png' },
      }),
    ).toEqual([]);

    expect(translator.update({ sessionUpdate: 'available_commands_update', availableCommands: [] })).toEqual([]);

    // Tool call with no name/kind/title and non-object rawInput, updated with title and all content types.
    const started = translator.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      rawInput: 'plain',
    });

    expect(started).toEqual([
      {
        type: 'tool-call',
        toolCallId: 't1',
        toolName: 'tool',
        input: JSON.stringify({ title: 'tool', input: 'plain' }),
        providerExecuted: true,
        dynamic: true,
      },
    ]);

    expect(translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'Renamed' })).toEqual([]);

    const completed = translator.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      content: [
        { type: 'content', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } },
        { type: 'diff', path: '/repo/a.txt', oldText: 'old', newText: 'new' },
        { type: 'terminal', terminalId: 'term-1' },
        { type: 'other' } as never,
      ],
    });

    expect(completed).toEqual([
      {
        type: 'tool-result',
        toolCallId: 't1',
        toolName: 'tool',
        result: { output: '[image]\n\nEdited /repo/a.txt\n\n[terminal term-1]' },
        isError: false,
        dynamic: true,
      },
    ]);

    // Tool call arriving directly as a tool_call_update with object rawOutput and empty rawOutput.
    const direct = translator.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't2',
      status: 'completed',
      rawOutput: { ok: true },
    });

    expect(direct).toMatchObject([
      { type: 'tool-call', toolCallId: 't2' },
      { type: 'tool-result', toolCallId: 't2', result: { output: '{"ok":true}' } },
    ]);

    const empty = translator.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't3',
      status: 'completed',
    });

    expect(empty).toMatchObject([
      { type: 'tool-call', toolCallId: 't3' },
      { type: 'tool-result', toolCallId: 't3', result: { output: '' } },
    ]);

    // Usage without thoughtTokens (both uncapped and capped) and null usage.
    const uncapped = createTurnTranslator();

    expect(
      uncapped.finish({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } as never).at(-1),
    ).toMatchObject({ usage: { outputTokens: { total: 5, text: 5, reasoning: undefined } } });

    const capped = createTurnTranslator();

    capped.update({ sessionUpdate: 'usage_update', used: 100, size: 1_000 });

    expect(
      capped.finish({ stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 20 } } as never).at(-1),
    ).toMatchObject({ usage: { inputTokens: { total: 80, noCache: 80 }, outputTokens: { total: 20, text: 20 } } });

    const nullUsage = createTurnTranslator();

    expect(nullUsage.finish({ stopReason: 'end_turn', usage: null } as never).at(-1)).toMatchObject({
      usage: { inputTokens: { total: undefined, noCache: undefined } },
    });
  });

  it('does not stream agy’s calls to the bridge, which OpenCode shows as the tool it runs', () => {
    const offered = new Set(['skill', 'question', 'subagent']);
    const translator = createTurnTranslator((call) => isBridgedCall(call, offered));

    const hidden = [
      ...translator.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp-1',
        title: 'mcp_opencode_skill',
        name: 'mcp_opencode_skill',
        kind: 'other',
        status: 'pending',
        rawInput: { name: 'tdd', toolSummary: 'Load a skill' },
      }),
      ...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp-1', status: 'completed' }),
      ...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp-2', name: 'mcp_opencode_question' }),
      ...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp-2', status: 'failed' }),
      ...translator.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp-3',
        title: 'mcp_opencode_8becbc18_subagent',
        name: 'mcp_opencode_8becbc18_subagent',
        kind: 'other',
        status: 'pending',
      }),
      ...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp-3', status: 'completed' }),
      // agy 1.5.26 reaches the bridge through its generic `call_mcp_tool`; the server and tool are in its input.
      ...translator.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'mcp-4',
        title: 'MCP Tool subagent',
        name: 'call_mcp_tool',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { Arguments: { task: 'check' }, ServerName: 'opencode_794f80cc', ToolName: 'subagent' },
      }),
      ...translator.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'mcp-4',
        title: 'MCP Tool subagent',
        name: 'call_mcp_tool',
        kind: 'execute',
        status: 'pending',
        rawInput: { Arguments: { task: 'check' }, ServerName: 'opencode_794f80cc', ToolName: 'subagent' },
      }),
    ];

    expect(hidden).toEqual([]);
    expect(translator.unsettled()).toBe(false);

    // The generic call to another MCP server is agy's to show, and waits for its result.
    expect(
      translator.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'gh-1',
        title: 'MCP Tool search',
        name: 'call_mcp_tool',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { Arguments: {}, ServerName: 'github', ToolName: 'search' },
      }),
    ).toMatchObject([{ type: 'tool-call', toolCallId: 'gh-1', toolName: 'call_mcp_tool', providerExecuted: true }]);
    expect(translator.unsettled()).toBe(true);
    translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'gh-1', status: 'completed' });
    expect(translator.unsettled()).toBe(false);

    // Another server's tool whose name only starts like the bridge's is agy's to show.
    expect(
      translator.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'db-1',
        title: 'Query',
        name: 'mcp_opencode_db_query',
        kind: 'other',
      }),
    ).toMatchObject([{ type: 'tool-call', toolCallId: 'db-1', toolName: 'mcp_opencode_db_query', providerExecuted: true }]);

    expect(
      createTurnTranslator().update({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'x', name: 'mcp_opencode_skill' }),
    ).toHaveLength(1);
  });

  it('tells whether one of agy’s own tool calls still waits for its result', () => {
    const translator = createTurnTranslator();

    expect(translator.unsettled()).toBe(false);

    translator.update({ sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'Read', kind: 'read', status: 'in_progress' });

    expect(translator.unsettled()).toBe(true);

    translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed' });

    expect(translator.unsettled()).toBe(false);
  });

  it('streams a bridged call as a tool call OpenCode runs, and parks the model call with tool-calls', () => {
    const translator = createTurnTranslator();

    translator.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Loading' } });

    expect(translator.bridgeCall('opencode-1', 'skill', '{"name":"tdd"}')).toEqual([
      { type: 'text-end', id: 'text-1' },
      { type: 'tool-call', toolCallId: 'opencode-1', toolName: 'skill', input: '{"name":"tdd"}' },
    ]);

    expect(translator.park()).toEqual([
      {
        type: 'finish',
        finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined },
        },
      },
    ]);

    translator.update({ sessionUpdate: 'usage_update', used: 500, size: 1_000 });

    expect(translator.park().at(-1)).toMatchObject({ usage: { inputTokens: { total: 0, noCache: 0 } } });
    expect(translator.finish({ stopReason: 'end_turn' }).at(-1)).toMatchObject({
      usage: { inputTokens: { total: 500, noCache: 500 } },
    });
  });
});
