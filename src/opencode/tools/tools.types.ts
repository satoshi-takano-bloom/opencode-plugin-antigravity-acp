import type { CallToolResult } from '../../mcp/bridge/bridge.types.ts';
import type { CallOptions, PromptMessage } from '../ai-sdk/ai-sdk.types.ts';
import type { Plugin } from '@opencode/plugin';

/**
 * OpenCode tools never offered to `agy` through the bridge: `agy` has its own for reading, writing, editing (`patch`
 * too), searching, commands and the web (decided 2026-12-02). Every other tool OpenCode offers passes.
 */
export const AGY_OWN_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'shell',
  'bash',
  'webfetch',
  'websearch',
  'patch',
]);

/**
 * The prefix `agy` gives the bridge's tools in permission requests and tool call updates (`mcp_opencode_skill`).
 */
export const BRIDGED_TOOL_PREFIX = 'mcp_opencode_';

/**
 * The tool through which `agy` 1.5.26 reaches every MCP server, the bridge too: its input names the server
 * (`ServerName`) and the tool (`ToolName`).
 */
export const GENERIC_MCP_TOOL = 'call_mcp_tool';

/**
 * What tells one of `agy`'s tool calls from a call to the bridge: a permission request's `toolCall`, a `tool_call` or
 * a `tool_call_update`.
 */
export interface AgyToolCall {
  /**
   * The tool `agy` names: `mcp_opencode_skill`, `call_mcp_tool`, `read_file`. Missing in updates that carry only a
   * status.
   */
  readonly name?: string | null;

  /**
   * The call's input as `agy` reports it; for `call_mcp_tool`, `{ ServerName, ToolName, Arguments }`.
   */
  readonly rawInput?: unknown;
}

/**
 * Prefix of call IDs issued by this plugin for tools OpenCode executes.
 */
export const BRIDGED_CALL_PREFIX: string = 'opencode-';

/**
 * One tool OpenCode offers in a request, as `doStream` gets it.
 */
export type OfferedTool = NonNullable<CallOptions['tools']>[number];

/**
 * Tells whether a tool is left out of the bridge (the `excludeTools` option), built by `toolMatcher`.
 *
 * @param tool The tool's ID, and its Code Mode namespace when it has one.
 *
 * @returns `true` when one of the patterns matches the ID or the namespace.
 *
 * @example
 * ```ts
 * const excluded = toolMatcher(['review_*']);
 * excluded({ id: 'review_submit' }); // true
 * ```
 */
export type ToolMatcher = (tool: ToolIdentity) => boolean;

/**
 * What `excludeTools` patterns are matched against.
 */
export type ToolIdentity = {
  /**
   * The tool's ID (`skill`, `mdn_mozilla_search`).
   */
  readonly id: string;
  /**
   * Its Code Mode namespace (`mdn_mozilla`, `opencode.session`); missing or `undefined` when it has none.
   */
  readonly namespace?: string | undefined;
};

/**
 * A tool result part of the prompt's tool message.
 */
export type ToolResultPart = Extract<Extract<PromptMessage, { role: 'tool' }>['content'][number], { type: 'tool-result' }>;

/**
 * What OpenCode's tool returned, as the AI SDK carries it.
 */
export type ToolResultOutput = ToolResultPart['output'];

/**
 * One item of a `content` tool output.
 */
export type ToolResultContent = Extract<ToolResultOutput, { type: 'content' }>['value'][number];

/**
 * The result of a tool OpenCode ran for a bridged call, ready for MCP.
 */
export type BridgeToolResult = {
  /**
   * The ID the bridged `tool-call` part carried.
   */
  readonly toolCallId: string;
  /**
   * The answer for the waiting `tools/call`.
   */
  readonly result: CallToolResult;
};

/**
 * The fixed texts the plugin gives `agy` about OpenCode's tools: the rules appended to its system prompt for a session
 * with the bridge (`opening` and `closing`, `_meta.antigravity.systemPrompt.append` on `session/new`), and the fixed
 * lines of the Code Mode catalog in `execute`'s description (`codemode` and `search`). Binding (terms of service): they
 * point `agy` to OpenCode's tools only where `agy` has no equivalent of its own, never ask it to hand its work to
 * OpenCode, and carry nothing of OpenCode's system prompt, instructions or conversation. The catalog's group lines come
 * from OpenCode's tool registry.
 */
export const TOOLS_PROMPT: ToolsPromptText = {
  opening: [
    'The `opencode` MCP server (tools named `mcp_opencode_<tool>`) belongs to OpenCode, the editor the user talks to you through.',
    'Prefer its tools only where you have no equivalent of your own; for files, search, running commands and the web, keep using your own tools.',
    'When it offers `execute`, that tool’s description lists what its code can reach.',
  ].join(' '),
  closing: [
    'Use `subagent` and other agents only when the user asks for one, not to hand off your own work.',
    'Do not create schedules, automations or other background or automated runs.',
    'Tools that wait for the user (questions, cards, forms) fail after 3 minutes,',
    'so ask in plain text when a short answer will do.',
  ].join(' '),
  codemode: 'The code can also call these tools through `tools.<path>`:',
  search: [
    '`await search("<words>")` in the code finds the tools not listed here;',
    'each result’s `path` is the expression to call, such as `await tools.ns.tool_name({ … })`.',
  ].join(' '),
};

/**
 * The rules appended to `agy`'s system prompt for a session with the bridge when the `toolsPrompt` option is `true`:
 * the same text for every session, so a session never misses tools registered after it opened.
 */
export const TOOLS_RULES: string = `${TOOLS_PROMPT.opening}\n${TOOLS_PROMPT.closing}`;

/**
 * The default most characters of the Code Mode catalog in `execute`'s description (the `catalogLimit` option). Over
 * it, the catalog's lines lose their sentences, then whole lines go from the end, counted by a last line; the heading
 * and the `search` line always stay.
 */
export const CATALOG_LIMIT: number = 4_096;

/**
 * The longest Code Mode line, in characters; longer ones end with `…`.
 */
export const TOOL_LINE_LIMIT: number = 160;

/**
 * The most members a Code Mode group line names; the rest are counted (`+3`).
 */
export const GROUP_MEMBER_LIMIT: number = 8;

/**
 * The fixed texts about OpenCode's tools: the appended rules and the fixed lines of the Code Mode catalog.
 */
export type ToolsPromptText = {
  /**
   * The rules' opening: whose tools these are, when to prefer them, to keep `agy`'s own for files, search, commands
   * and the web, and that `execute`'s description holds the Code Mode catalog.
   */
  readonly opening: string;
  /**
   * The rules' closing: agents only on request, no background or automated runs, and the 3-minute limit on tools that
   * wait for the user.
   */
  readonly closing: string;
  /**
   * The catalog's heading, written when at least one group exists, even when every group line is cut to fit.
   */
  readonly codemode: string;
  /**
   * How to find, inside `execute`, the Code Mode tools the catalog does not list: written when the bridged
   * `execute`'s description names its `` `search` `` function (OpenCode 2.4.5, whose own catalog is partial and which
   * `agy` never sees), with or without the groups. Never cut to fit.
   */
  readonly search: string;
};

/**
 * One tool of OpenCode's registry, as `context.tool.list()` returns it (OpenCode 2.4.3).
 */
export type RegisteredTool = Awaited<ReturnType<Plugin.Context['tool']['list']>>[number];

/**
 * One tool of OpenCode's registry, reduced to what the appended text needs.
 */
export type RegistryTool = {
  /**
   * The tool's effective name (`mdn_mozilla_search`), also its Code Mode path.
   */
  readonly id: string;
  /**
   * Its description, from the plugin that registered it.
   */
  readonly description: string;
  /**
   * Its Code Mode namespace (`mdn_mozilla`, `opencode.session`); `undefined` when it has none.
   */
  readonly namespace: string | undefined;
  /**
   * Where it is offered: `direct` only as a tool of its own, `codemode` only inside `execute`, `pinned` in both.
   */
  readonly reach: 'direct' | 'codemode' | 'pinned';
};

/**
 * Reads OpenCode's tool registry for a new session's appended text. Plugins register tools late (55 tools after 90 s
 * against 22 at setup, OpenCode 2.4.3), so it is called for each new session, never cached.
 *
 * @returns The registered tools.
 *
 * @example
 * ```ts
 * const registry: ToolRegistry = async () => (await context.tool.list()).map(toRegistryTool);
 * ```
 */
export type ToolRegistry = () => Promise<readonly RegistryTool[]>;

/**
 * One Code Mode line of the appended text under construction.
 */
export type CodemodeLine = {
  /**
   * The line without its sentence: `- <group>: <members>` (`- mdn_mozilla: get-compat, get-doc, search`, at most
   * `GROUP_MEMBER_LIMIT` members and `+N`), or `- <id>` for a group of one tool.
   */
  readonly text: string;
  /**
   * The first sentence of the tool's description, for a group of one tool; empty for larger groups, whose namespace
   * descriptions `context.tool.list()` does not return.
   */
  readonly sentence: string;
};
