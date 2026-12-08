// A stand-in for `agy acp`: an ACP server on stdio shaped like agy 1.5.16. `session/new` offers Gemini, Claude
// and GPT-OSS models and the thinking levels; each turn thinks, runs one tool and answers with the prompt's text.
// A prompt containing "permission" asks for permission first and reports the outcome ("bridged-permission" asks it
// for `mcp_opencode_skill`, or for `mcp_opencode_<name>` when a name follows, or, like agy 1.5.26, for the generic
// `call_mcp_tool` of `<server>` and `<tool>` when `generic:<server>:<tool>` follows); a leading `/compact`
// compacts. Right after `session/new` it announces its slash commands, as agy does. It reports the arguments it was
// started with in `initialize`, and the options set on a session in its answer. Like agy 1.5.20 it advertises
// `_meta.antigravity.systemPrompt.append` (not with `FAKE_AGY_NO_APPEND=1`); a prompt containing `show-append` answers
// with every append `session/new` and `session/resume` carried for the session in this process (`append: none`), and
// one containing `show-tools` with what its MCP servers listed (`tools: mcp_<server>_<tool>: <description> || …`).
//
// Like agy 1.5.20 it starts the stdio `mcpServers` of `session/new` and `session/resume` (initialize, tools/list) and
// stops them on `session/close`. A prompt containing `use-opencode:<tool>` (optionally followed by a JSON object of
// arguments) calls `<tool>` on the `opencode` server: a pending `tool_call` named `mcp_opencode_<tool>`, a permission
// request, then `tools/call` with agy's `_meta`; the turn ends with `tool result: <text>`. `twice` makes the same call
// again after the first answer (`tool result: <first> | <second>`). `mcp-timeout:<ms>` cuts the call after that long,
// as agy's 3-minute limit does (`notifications/cancelled`); a `session/cancel` within 200 ms ends the turn
// `cancelled`, otherwise it goes on. `manual-mcp` makes the call through a server started like one from
// `mcp_config.json`: the `opencode` entry's command and script with the bridge flag, none of its socket, session or
// token, and this process's environment.
// `session/cancel` during a call cancels it and ends the turn.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable, Writable } from 'node:stream';

import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

import type {
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { ChildProcess } from 'node:child_process';

type AcpClient = {
  notify: (method: 'session/update', params: SessionNotification) => Promise<void>;
  request: (method: 'session/request_permission', params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
};

type McpClient = {
  name: string;
  server: McpServer;
  tools: Promise<Array<{ name: string; description: string }>>;
  request: (method: string, params: Record<string, unknown>) => { id: number; answer: Promise<Record<string, unknown>> };
  notify: (method: string, params: Record<string, unknown>) => void;
  child: ChildProcess;
};

const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
const options = new Map<string, Map<string, string>>();
const sessionInfo = new Map<string, { cwd: string; title?: string }>();

const mcp = new Map<string, McpClient[]>();
const appends = new Map<string, string[]>();
const prompts = new Map<string, AbortController>();

let sessions = 0;

function startMcp(server: McpServer, env: Record<string, string | undefined>): McpClient {
  const stdio = server as { name: string; command: string; args: string[] };
  const child = spawn(stdio.command, stdio.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map<number, (message: Record<string, unknown>) => void>();

  let next = 0;

  child.on('error', () => {});
  child.stdin.on('error', () => {});

  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line) as Record<string, unknown>;

    waiting.get(message['id'] as number)?.(message);
    waiting.delete(message['id'] as number);
  });

  const request = (method: string, params: Record<string, unknown>) => {
    next += 1;

    const id = next;
    const answer = new Promise<Record<string, unknown>>((resolve) => waiting.set(id, resolve));

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);

    return { id, answer };
  };

  const notify = (method: string, params: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  // Like agy 1.5.20: discovery first, then the MCP handshake and the tool list.
  const tools = (async () => {
    await request('server/discover', {}).answer;
    await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'fake-agy', version: '0' },
    }).answer;
    notify('notifications/initialized', {});

    const listed = await request('tools/list', {}).answer;
    const result = listed['result'] as { tools: Array<{ name: string; description?: string }> };

    return result.tools.map((tool) => ({ name: tool.name, description: tool.description ?? '' }));
  })();

  return { name: stdio.name, server, tools, request, notify, child };
}

function recordAppend(sessionId: string, meta: Record<string, unknown> | null | undefined): void {
  const antigravity = meta?.['antigravity'] as { systemPrompt?: { append?: unknown } } | undefined;
  const append = antigravity?.systemPrompt?.append;

  if (typeof append === 'string') {
    appends.set(sessionId, [...(appends.get(sessionId) ?? []), append]);
  }
}

function startServers(sessionId: string, servers: readonly McpServer[]): void {
  const started = servers
    .filter((server) => !('type' in server))
    .map((server) => {
      const env = Object.fromEntries(('env' in server ? server.env : []).map((entry) => [entry.name, entry.value]));

      return startMcp(server, { ...process.env, ...env });
    });

  mcp.set(sessionId, [...(mcp.get(sessionId) ?? []), ...started]);
}

function stopServers(sessionId: string): void {
  for (const client of mcp.get(sessionId) ?? []) {
    client.child.kill('SIGTERM');
  }

  mcp.delete(sessionId);
}

process.on('exit', () => {
  for (const sessionId of mcp.keys()) {
    stopServers(sessionId);
  }
});

process.stderr.write(`fake-agy started with: ${process.argv.slice(2).join(' ')}\n`);

function configOptions() {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select' as const,
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      type: 'select' as const,
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ];
}

agent()
  .onRequest('initialize', () => ({
    protocolVersion: PROTOCOL_VERSION,
    // Like agy 1.5.20, unless the test turns it off.
    ...(process.env['FAKE_AGY_NO_APPEND'] === '1'
      ? {}
      : { agentCapabilities: { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } } }),
    agentInfo: { name: 'Fake ACP Server', version: '0.0.0' },
    _meta: { args: process.argv.slice(2), cwd: process.cwd() },
  }))
  .onRequest('session/new', ({ params, client }) => {
    sessions += 1;

    const sessionId = `fake-session-${process.pid}-${sessions}`;

    // Like agy, the commands come right after the session: its own and the user's skills.
    setTimeout(() => {
      void client.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compact', description: 'Compact the conversation now.' },
            { name: 'schedule', description: 'Run an instruction on a recurring schedule.' },
            { name: 'code-review', description: 'Review the changes since a fixed point.' },
          ],
        },
      });
    }, 0);

    options.set(
      sessionId,
      new Map([
        ['model', 'gemini-4-neon'],
        ['thought_level', 'high'],
      ]),
    );

    sessionInfo.set(sessionId, { cwd: params.cwd });
    recordAppend(sessionId, params._meta);
    startServers(sessionId, params.mcpServers);

    return {
      sessionId,
      _meta: { cwd: params.cwd },
      configOptions: configOptions(),
    };
  })
  .onRequest('session/list', ({ params }) => {
    const listed = [...sessionInfo.entries()]
      .filter(([, info]) => !params.cwd || info.cwd === params.cwd)
      .map(([sessionId, info]) => ({
        sessionId,
        cwd: info.cwd,
        ...(info.title === undefined ? {} : { title: info.title }),
      }));

    return { sessions: listed };
  })
  .onRequest('session/resume', ({ params }) => {
    if (!params.sessionId.startsWith('fake-session-')) {
      throw new Error(`Failed to read session ${params.sessionId}`);
    }

    startServers(params.sessionId, params.mcpServers ?? []);
    recordAppend(params.sessionId, params._meta);

    if (!options.has(params.sessionId)) {
      options.set(
        params.sessionId,
        new Map([
          ['model', 'gemini-4-neon'],
          ['thought_level', 'high'],
        ]),
      );
    }

    return {
      _meta: { cwd: params.cwd, resumed: true },
      configOptions: configOptions(),
    };
  })
  .onRequest('session/close', ({ params }) => {
    stopServers(params.sessionId);
    options.delete(params.sessionId);
    sessionInfo.delete(params.sessionId);
  })
  .onRequest('session/set_config_option', ({ params }) => {
    if ('value' in params && typeof params.value === 'string') {
      options.get(params.sessionId)?.set(params.configId, params.value);
    }

    return { configOptions: [] };
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    const { sessionId } = params;
    const text = params.prompt.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join(' ');
    const selected = Object.fromEntries(options.get(sessionId) ?? []);

    const update = (value: SessionUpdate) => client.notify('session/update', { sessionId, update: value });

    // What this process was asked to append to the session's system prompt, every copy (`session/resume` adds one).
    if (text.includes('show-append')) {
      const received = appends.get(sessionId) ?? [];

      await update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: received.length === 0 ? 'append: none' : `append: ${received.join(' || ')}` },
      });

      return { stopReason: 'end_turn' };
    }

    // What the session's MCP servers listed, as the model would see each tool: `mcp_<server>_<tool>: <description>`.
    if (text.includes('show-tools')) {
      const listed = await Promise.all(
        (mcp.get(sessionId) ?? []).map(async (server) =>
          (await server.tools).map((tool) => `mcp_${server.name}_${tool.name}: ${tool.description}`),
        ),
      );

      await update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `tools: ${listed.flat().join(' || ') || 'none'}` },
      });

      return { stopReason: 'end_turn' };
    }

    // `agy`'s own command: the session shrinks to a checkpoint summary.
    if (text.trimStart().startsWith('/compact')) {
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Conversation compacted.' } });
      await update({ sessionUpdate: 'usage_update', used: 321, size: 1_048_576 });

      return { stopReason: 'end_turn' };
    }

    await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking.' } });

    const bridged = /use-opencode:(\S+)(?:\s+(\{.*\}))?/s.exec(text);

    if (bridged) {
      const cancel = new AbortController();

      prompts.set(sessionId, cancel);

      try {
        return await callOpenCode(
          sessionId,
          text,
          String(bridged[1]),
          bridged[2] ? JSON.parse(bridged[2]) : {},
          cancel.signal,
          client,
        );
      } finally {
        prompts.delete(sessionId);
      }
    }

    if (text.includes('permission')) {
      const bridgedPermission = /bridged-permission(?:\s+(\S+))?/.exec(text);
      const generic = /^generic:([^:]+):(.+)$/.exec(bridgedPermission?.[1] ?? '');

      const answer = await client.request('session/request_permission', {
        sessionId,
        toolCall: generic
          ? {
              toolCallId: 'perm-1',
              title: `MCP Tool ${generic[2]}`,
              name: 'call_mcp_tool',
              kind: 'execute',
              rawInput: { Arguments: {}, ServerName: generic[1], ToolName: generic[2] },
            }
          : bridgedPermission
            ? {
                toolCallId: 'perm-1',
                title: 'mcp tool',
                name: `mcp_opencode_${bridgedPermission[1] ?? 'skill'}`,
                kind: 'other',
                rawInput: {},
              }
            : { toolCallId: 'perm-1', title: 'Run rm -rf build', kind: 'execute', rawInput: { command: 'rm -rf build' } },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Deny', kind: 'reject_once' },
        ],
      });

      await update({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `permission: ${answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled'}. `,
        },
      });
    }

    await update({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'List files',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'ls' },
    });

    await update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }],
    });

    await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo: ${text}` } });
    await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ` (${JSON.stringify(selected)})` } });
    await update({ sessionUpdate: 'usage_update', used: 1234, size: 1_048_576 });

    const info = sessionInfo.get(sessionId);

    if (text.includes('blank-title')) {
      await update({ sessionUpdate: 'session_info_update', title: '   ' });
    } else if (info && !info.title) {
      info.title = `Agy: ${text.slice(0, 20)}`;

      if (text.includes('push-title')) {
        await update({ sessionUpdate: 'session_info_update', title: info.title });
      }
    } else if (info?.title && text.includes('push-title')) {
      await update({ sessionUpdate: 'session_info_update', title: info.title });
    }

    // Like agy 1.5.16: per-turn counts, input without the cache reads, output with the thoughts.
    const usage = {
      inputTokens: 1000,
      outputTokens: 34,
      cachedReadTokens: 200,
      cachedWriteTokens: 0,
      thoughtTokens: 30,
      totalTokens: 1234,
    };

    return { stopReason: 'end_turn', usage };
  })
  .onNotification('session/cancel', ({ params }) => {
    prompts.get(params.sessionId)?.abort();
  })
  .connect(ndJsonStream(output, input));

async function callOpenCode(
  sessionId: string,
  text: string,
  tool: string,
  args: Record<string, unknown>,
  cancelled: AbortSignal,
  client: AcpClient,
): Promise<{ stopReason: 'end_turn' | 'cancelled' }> {
  const update = (value: SessionUpdate) => client.notify('session/update', { sessionId, update: value });
  const name = `mcp_opencode_${tool}`;

  const toolCall = {
    toolCallId: 'mcp-call-1',
    title: name,
    name,
    kind: 'other' as const,
    rawInput: { ...args, toolSummary: `Run ${tool}` },
  };

  const say = async (message: string) => {
    await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: message } });
  };

  let servers = (mcp.get(sessionId) ?? []).filter((server) => server.name === 'opencode');

  if (text.includes('manual-mcp')) {
    // Started like a server from `mcp_config.json`: the bridge flag, but none of the plugin's socket, session or token.
    const configured = servers[0];

    servers = configured
      ? [
          startMcp(
            {
              name: 'opencode',
              command: (configured.server as { command: string }).command,
              args: [String((configured.server as { args: string[] }).args[0]), '--antigravity-acp-bridge'],
              env: [],
            },
            process.env,
          ),
        ]
      : [];
    mcp.set(sessionId, [...(mcp.get(sessionId) ?? []), ...servers]);
  }

  const offering = await Promise.all(
    servers.map(async (server) => ((await server.tools).some((listed) => listed.name === tool) ? server : undefined)),
  );

  const server = offering.find((candidate) => candidate !== undefined);

  if (!server) {
    await say(`tool not offered: ${tool}`);

    return { stopReason: 'end_turn' };
  }

  await update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });

  const answer = await client.request('session/request_permission', {
    sessionId,
    toolCall,
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  });

  if (answer.outcome.outcome !== 'selected' || answer.outcome.optionId !== 'allow') {
    await update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'failed' });
    await say('tool denied');

    return { stopReason: 'end_turn' };
  }

  await update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'in_progress' });

  const outputs: string[] = [];

  for (let round = 1; round <= (text.includes('twice') ? 2 : 1); round += 1) {
    const outcome = await callOnce(sessionId, server, tool, args, text, cancelled);

    if (outcome.kind !== 'result') {
      await update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'failed' });

      // A `session/cancel` from the client right after the cut ends the turn.
      await new Promise((resolve) => setTimeout(resolve, 200));

      if (outcome.kind === 'cancelled' || cancelled.aborted) {
        return { stopReason: 'cancelled' };
      }

      await say(`MCP tool call to server "opencode" timed out`);

      return { stopReason: 'end_turn' };
    }

    outputs.push(outcome.output);

    if (outcome.isError) {
      await update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'failed' });
      await say(`tool error: ${outcome.output}`);

      return { stopReason: 'end_turn' };
    }
  }

  const output = outputs.join(' | ');

  await update({
    sessionUpdate: 'tool_call_update',
    toolCallId: toolCall.toolCallId,
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: output } }],
  });
  await say(`tool result: ${output}`);

  return { stopReason: 'end_turn' };
}

async function callOnce(
  sessionId: string,
  server: McpClient,
  tool: string,
  args: Record<string, unknown>,
  text: string,
  cancelled: AbortSignal,
): Promise<{ kind: 'result'; output: string; isError: boolean } | { kind: 'timeout' | 'cancelled' }> {
  const call = server.request('tools/call', {
    name: tool,
    arguments: args,
    _meta: {
      'antigravity.google/conversation_id': sessionId,
      'antigravity.google/root_conversation_id': sessionId,
      'progressToken': 1,
    },
  });

  const timeout = /mcp-timeout:(\d+)/.exec(text);

  const outcome = await new Promise<{ kind: 'result'; message: Record<string, unknown> } | { kind: 'timeout' | 'cancelled' }>(
    (resolve) => {
      void call.answer.then((message) => resolve({ kind: 'result', message }));
      cancelled.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true });

      if (timeout) {
        setTimeout(() => resolve({ kind: 'timeout' }), Number(timeout[1]));
      }
    },
  );

  if (outcome.kind !== 'result') {
    server.notify('notifications/cancelled', {
      requestId: call.id,
      reason: outcome.kind === 'timeout' ? 'context deadline exceeded' : 'context canceled',
    });

    return outcome;
  }

  const result = outcome.message['result'] as { content: Array<{ type: string; text?: string }>; isError?: boolean };

  return {
    kind: 'result',
    output: result.content.map((item) => item.text ?? `[${item.type}]`).join('\n'),
    isError: result.isError === true,
  };
}
