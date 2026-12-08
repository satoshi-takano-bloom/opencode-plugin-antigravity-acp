import {
  AGY_OWN_TOOLS,
  BRIDGED_TOOL_PREFIX,
  GENERIC_MCP_TOOL,
  GROUP_MEMBER_LIMIT,
  TOOL_LINE_LIMIT,
  TOOLS_PROMPT,
} from './tools.types.ts';

import type { BridgeTool, CallToolResult, McpContent } from '../../mcp/bridge/bridge.types.ts';
import type { PromptMessage } from '../ai-sdk/ai-sdk.types.ts';
import type {
  AgyToolCall,
  BridgeToolResult,
  CodemodeLine,
  OfferedTool,
  RegisteredTool,
  RegistryTool,
  ToolMatcher,
  ToolResultContent,
  ToolResultOutput,
} from './tools.types.ts';
import type { ToolHooks } from '@opencode/plugin/promise/tool';

/**
 * What a denied call tells `agy` when OpenCode gives no reason.
 */
const DENIED = 'The user denied this tool call.';

/**
 * The 8-digit lowercase hex suffix `agy` appends to the `opencode` server name (`opencode_<8hex>`) when multiple
 * sessions share one `agy acp` process, followed by the separator before the tool name.
 */
const BRIDGED_SERVER_SUFFIX = /^[0-9a-f]{8}_/;

// The bridge's server as `call_mcp_tool` names it: `opencode`, or `opencode_<8hex>` across concurrent sessions.
const BRIDGED_SERVER_NAME = /^opencode(?:_[0-9a-f]{8})?$/;

/**
 * The OpenCode tools a request offers that `agy` gets through the bridge: function tools, minus the ones `agy` has
 * its own of (`AGY_OWN_TOOLS`) and the ones the `excludeTools` option leaves out.
 *
 * @param tools The request's `tools`, as `doStream` gets them; `undefined` when it offers none.
 * @param excluded The `excludeTools` matcher; omitted, nothing more is left out.
 *
 * @returns The tools for MCP `tools/list`, in the request's order; empty when none is left.
 */
export function bridgeableTools(tools: readonly OfferedTool[] | undefined, excluded?: ToolMatcher): BridgeTool[] {
  const bridged: BridgeTool[] = [];

  for (const tool of tools ?? []) {
    if (tool.type === 'function' && !AGY_OWN_TOOLS.has(tool.name) && !excluded?.({ id: tool.name })) {
      bridged.push({ name: tool.name, description: tool.description ?? '', inputSchema: { ...tool.inputSchema } });
    }
  }

  return bridged;
}

/**
 * Builds the matcher for the `excludeTools` option: each pattern must match a tool's whole ID or whole namespace,
 * with `*` standing for any run of characters and every other character taken literally.
 *
 * @param patterns The option's patterns (`["review_*", "mdn_mozilla"]`).
 *
 * @returns The matcher; with no patterns it matches nothing.
 */
export function toolMatcher(patterns: readonly string[]): ToolMatcher {
  const expressions = patterns.map(
    (pattern) =>
      new RegExp(
        `^${pattern
          .split('*')
          .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
        's',
      ),
  );

  return (tool) =>
    expressions.some(
      (expression) => expression.test(tool.id) || (tool.namespace !== undefined && expression.test(tool.namespace)),
    );
}

/**
 * The Code Mode catalog for the bridged `execute`'s description, which `agy` reads in `tools/list` (it never gets
 * OpenCode's system prompt, where OpenCode keeps its own catalog): the heading, one line per group `execute` reaches,
 * and how to `search` for the rest when `execute`'s description names that function. Over `limit`, lines lose their
 * sentences from the end, then whole lines go from the end and a last line counts them; the heading and the `search`
 * line always stay.
 *
 * @param bridged The tools bridged for the session.
 * @param registry OpenCode's tool registry; `undefined` when it could not be read, which leaves out the groups.
 * @param limit The most characters the catalog aims for (`catalogLimit`, `CATALOG_LIMIT` by default).
 *
 * @returns The catalog, or `undefined` when `execute` is not bridged or there is nothing to write.
 */
export function codemodeCatalog(
  bridged: readonly BridgeTool[],
  registry: readonly RegistryTool[] | undefined,
  limit: number,
): string | undefined {
  const execute = bridged.find((tool) => tool.name === 'execute');
  const groups = execute && registry ? codemodeLines(bridged, registry) : [];
  const searchable = execute?.description.includes('`search`') === true;

  if (groups.length === 0 && !searchable) {
    return undefined;
  }

  let described = groups.length;
  let shown = groups.length;

  const render = () => {
    const lines: string[] = [];

    if (groups.length > 0) {
      lines.push(TOOLS_PROMPT.codemode, ...groups.slice(0, shown).map((line, index) => lineText(line, index < described)));
    }

    if (shown < groups.length) {
      lines.push(`- …and ${groups.length - shown} more groups`);
    }

    if (searchable) {
      lines.push(TOOLS_PROMPT.search);
    }

    return lines.join('\n');
  };

  while (render().length > limit && described > 0) {
    described -= 1;
  }

  while (render().length > limit && shown > 0) {
    shown -= 1;
  }

  return render();
}

/**
 * The session's tools as `tools/list` serves them to `agy`: the same tools, with the Code Mode catalog
 * (`codemodeCatalog`) added to `execute`'s description after a blank line.
 *
 * @param bridged The tools bridged for the session.
 * @param registry OpenCode's tool registry; `undefined` when it could not be read.
 * @param limit The most characters the catalog aims for.
 *
 * @returns The tools, in order; unchanged when there is no catalog.
 */
export function withCodemodeCatalog(
  bridged: readonly BridgeTool[],
  registry: readonly RegistryTool[] | undefined,
  limit: number,
): readonly BridgeTool[] {
  const catalog = codemodeCatalog(bridged, registry, limit);

  if (catalog === undefined) {
    return bridged;
  }

  return bridged.map((tool) =>
    tool.name === 'execute' ? { ...tool, description: `${tool.description}\n\n${catalog}` } : tool,
  );
}

/**
 * The first sentence of a tool description: up to the first `. `, `? `, `! ` or line break, whitespace collapsed. A
 * description that opens with usage boilerplate (`Example: … Required: …`)
 * starts after it.
 *
 * @param description The tool's description.
 *
 * @returns The sentence; empty when the description has none.
 */
export function firstSentence(description: string): string {
  const sentences = description
    .split('\n')
    .flatMap((line) => line.split(/(?<=[.?!])\s+/))
    .map((sentence) => sentence.replaceAll(/\s+/g, ' ').trim())
    .filter((sentence) => sentence.length > 0);

  const skipped = sentences[0]?.startsWith('Example:') === true;

  return (skipped ? sentences.find((candidate) => !/^(?:Example|Required):/.test(candidate)) : sentences[0]) ?? '';
}

/**
 * Reduces a tool of OpenCode's registry to what the appended text needs.
 *
 * @param tool A tool as `context.tool.list()` returns it.
 *
 * @returns Its ID, description, namespace and where it is offered.
 */
export function toRegistryTool(tool: RegisteredTool): RegistryTool {
  const codemode = tool.options?.codemode;

  let reach: RegistryTool['reach'] = 'direct';

  if (codemode === true) {
    reach = 'codemode';
  } else if (typeof codemode === 'object' && codemode.pinned === true) {
    reach = 'pinned';
  }

  return { id: tool.id, description: tool.description, namespace: tool.options?.namespace, reach };
}

/**
 * Whether `agy` names a call to the bridge: `mcp_opencode_<tool>` or `mcp_opencode_<8hex>_<tool>` (when `agy`
 * disambiguates the `opencode` server across concurrent sessions in one process) for a tool the session offers. A tool
 * of another server whose name only starts the same way (`mcp_opencode_db_query` from a server `opencode_db`) is not.
 *
 * @param name The tool name `agy` gave the permission request or tool call; `null` or `undefined` when it gave none.
 * @param offered The names of the tools bridged for the session.
 *
 * @returns `true` for a bridged call.
 */
export function isBridgedToolName(name: string | null | undefined, offered: ReadonlySet<string>): boolean {
  if (name?.startsWith(BRIDGED_TOOL_PREFIX) !== true) {
    return false;
  }

  const rest = name.slice(BRIDGED_TOOL_PREFIX.length);

  return offered.has(rest) || (BRIDGED_SERVER_SUFFIX.test(rest) && offered.has(rest.replace(BRIDGED_SERVER_SUFFIX, '')));
}

/**
 * Whether one of `agy`'s tool calls is a call to the bridge: one named like a bridged tool (`isBridgedToolName`), or
 * `agy`'s generic `call_mcp_tool` (1.5.26) whose input names the bridge's server (`opencode`, or `opencode_<8hex>`
 * across concurrent sessions) and a tool the session offers. The generic call to any other server is `agy`'s own.
 *
 * @param call The permission request's `toolCall`, the `tool_call` or the `tool_call_update`.
 * @param offered The names of the tools bridged for the session.
 *
 * @returns `true` for a bridged call.
 *
 * @example
 * isBridgedCall({ name: 'call_mcp_tool', rawInput: { ServerName: 'opencode_794f80cc', ToolName: 'subagent' } }, offered);
 */
export function isBridgedCall(call: AgyToolCall, offered: ReadonlySet<string>): boolean {
  if (call.name !== GENERIC_MCP_TOOL) {
    return isBridgedToolName(call.name, offered);
  }

  const input = call.rawInput;

  if (input === null || typeof input !== 'object' || !('ServerName' in input) || !('ToolName' in input)) {
    return false;
  }

  const { ServerName: server, ToolName: tool } = input;

  return typeof server === 'string' && BRIDGED_SERVER_NAME.test(server) && typeof tool === 'string' && offered.has(tool);
}

/**
 * The tool results a prompt ends with: the tool messages after its last assistant message, which is how OpenCode
 * calls the model again once it ran the tools of the previous step.
 *
 * @param prompt The prompt of one model call.
 *
 * @returns Each result with its MCP answer, in order; empty when the prompt does not end with tool results.
 */
export function toolResultsOf(prompt: readonly PromptMessage[]): BridgeToolResult[] {
  const results: BridgeToolResult[] = [];

  let start = prompt.length;

  while (start > 0 && prompt[start - 1]?.role !== 'assistant') {
    start -= 1;
  }

  for (const message of prompt.slice(start)) {
    if (message.role !== 'tool') {
      continue;
    }

    for (const part of message.content) {
      if (part.type === 'tool-result') {
        results.push({ toolCallId: part.toolCallId, result: toCallToolResult(part.output) });
      }
    }
  }

  return results;
}

/**
 * Maps what OpenCode's tool returned to an MCP `CallToolResult`. Errors, denials and OpenCode's error envelope set
 * `isError`; images become MCP
 * image content and other files a line of text.
 *
 * @param output The AI SDK tool output.
 *
 * @returns The MCP result.
 */
export function toCallToolResult(output: ToolResultOutput): CallToolResult {
  switch (output.type) {
    case 'text': {
      return { content: [{ type: 'text', text: output.value }], ...(isErrorEnvelope(output.value) ? { isError: true } : {}) };
    }

    case 'json': {
      return { content: [{ type: 'text', text: JSON.stringify(output.value) }] };
    }

    case 'error-text': {
      return { content: [{ type: 'text', text: output.value }], isError: true };
    }

    case 'error-json': {
      return { content: [{ type: 'text', text: JSON.stringify(output.value) }], isError: true };
    }

    case 'execution-denied': {
      return { content: [{ type: 'text', text: output.reason ?? DENIED }], isError: true };
    }

    default: {
      return { content: output.value.map(toMcpContent) };
    }
  }
}

/**
 * Whether a text output is the envelope OpenCode 2.4.3 sends for a failed tool (seen with invalid arguments):
 * `{"error":{"type":"tool.execution","message":"…"},"content":[]}`, as `text` rather than `error-text`.
 */
function isErrorEnvelope(text: string): boolean {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    // Plain text, the usual output: the parse fails at its first character.
    return false;
  }

  return typeof fieldOf(fieldOf(value, 'error'), 'message') === 'string';
}

/**
 * Converts an execute.after result before compaction can hide the corresponding tool message.
 *
 * @param event The completed or failed OpenCode call.
 *
 * @returns The result for the parked MCP request.
 */
export function toHookToolResult(event: ToolHooks['execute.after']): CallToolResult {
  if (event.status === 'error') {
    return toCallToolResult({ type: 'error-text', value: event.error.message });
  }

  const { content, output } = event.result;

  if (typeof content === 'string') {
    return toCallToolResult({ type: 'text', value: content });
  }

  if (content && content.length > 0) {
    if (content.length === 1 && content[0]?.type === 'text') {
      return toCallToolResult({ type: 'text', value: content[0].text });
    }

    return {
      content: content.map((item) => ({
        type: 'text',
        text: item.type === 'text' ? item.text : item.name ? `[file ${item.name}]` : item.uri,
      })),
    };
  }

  // JSON.stringify(undefined) returns undefined even though its TypeScript return type is string.
  const text: unknown = typeof output === 'string' ? output : JSON.stringify(output);

  return toCallToolResult({ type: 'text', value: typeof text === 'string' ? text : String(output) });
}

function fieldOf(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

function toMcpContent(item: ToolResultContent): McpContent {
  switch (item.type) {
    case 'text': {
      return { type: 'text', text: item.text };
    }

    case 'image-data': {
      return { type: 'image', data: item.data, mimeType: item.mediaType };
    }

    case 'file-data': {
      return item.mediaType.startsWith('image/')
        ? { type: 'image', data: item.data, mimeType: item.mediaType }
        : { type: 'text', text: `[file ${item.filename ?? item.mediaType}]` };
    }

    case 'file-url':
    case 'image-url': {
      return { type: 'text', text: item.url };
    }

    default: {
      return { type: 'text', text: `[${item.type}]` };
    }
  }
}

function lineText(line: CodemodeLine, described: boolean): string {
  const text = described && line.sentence.length > 0 ? `${line.text} — ${line.sentence}` : line.text;

  return text.length > TOOL_LINE_LIMIT ? `${text.slice(0, TOOL_LINE_LIMIT - 1).trimEnd()}…` : text;
}

function codemodeLines(bridged: readonly BridgeTool[], registry: readonly RegistryTool[]): CodemodeLine[] {
  const direct = new Set(bridged.map((tool) => tool.name));

  const reachable = registry
    .filter((tool) => tool.reach !== 'direct' && !direct.has(tool.id) && !AGY_OWN_TOOLS.has(tool.id))
    .toSorted((a, b) => byText(a.id, b.id));

  // Tools without a namespace share a group when at least two of them share the ID's first `_` segment.
  const keyOf = (tool: RegistryTool) => {
    const prefix = tool.id.replace(/_.*/s, '');

    const shared = reachable.filter((other) => other.namespace === undefined && other.id.replace(/_.*/s, '') === prefix);

    return tool.namespace ?? (shared.length >= 2 ? prefix : tool.id);
  };

  const groups = new Map<string, RegistryTool[]>();

  for (const tool of reachable) {
    const key = keyOf(tool);

    groups.set(key, [...(groups.get(key) ?? []), tool]);
  }

  return [...groups.entries()]
    .toSorted(([a], [b]) => byText(a, b))
    .flatMap(([key, tools]) => {
      if (tools.length === 1) {
        return tools.map((tool) => ({ text: `- ${tool.id}`, sentence: firstSentence(tool.description) }));
      }

      // A member is its ID without the group's prefix (`opencode.session` strips `opencode_session_`).
      const prefix = `${key.replaceAll('.', '_')}_`;
      const members = tools.map((tool) => (tool.id.startsWith(prefix) ? tool.id.slice(prefix.length) : tool.id));
      const extra = members.length - GROUP_MEMBER_LIMIT;

      const named = [...members.slice(0, GROUP_MEMBER_LIMIT), ...(extra > 0 ? [`+${extra}`] : [])];

      return [{ text: `- ${key}: ${named.join(', ')}`, sentence: '' }];
    });
}

/**
 * Orders two strings by code unit, the same on every machine (unlike `localeCompare`).
 */
function byText(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}
