import { describe, expect, it } from 'vite-plus/test';

import {
  bridgeableTools,
  codemodeCatalog,
  firstSentence,
  isBridgedCall,
  isBridgedToolName,
  toCallToolResult,
  toHookToolResult,
  toolMatcher,
  toolResultsOf,
  toRegistryTool,
  withCodemodeCatalog,
} from './tools.ts';
import { AGY_OWN_TOOLS, CATALOG_LIMIT, TOOLS_PROMPT, TOOLS_RULES } from './tools.types.ts';

import type { BridgeTool } from '../../mcp/bridge/bridge.types.ts';
import type { PromptMessage } from '../ai-sdk/ai-sdk.types.ts';
import type { OfferedTool, RegistryTool, ToolResultOutput } from './tools.types.ts';
import type { ToolHooks } from '@opencode/plugin/promise/tool';

describe('toHookToolResult', () => {
  const envelope = '{"error":{"message":"failed"}}';

  it.each([
    [{ content: envelope }, [{ type: 'text', text: envelope }], true],
    [{ content: [{ type: 'text', text: envelope }] }, [{ type: 'text', text: envelope }], true],
    [{ content: [{ type: 'text', text: 'ok' }] }, [{ type: 'text', text: 'ok' }], false],
    [{ content: [{ type: 'file', uri: 'file:///a' }] }, [{ type: 'text', text: 'file:///a' }], false],
    [{ output: envelope, content: [] }, [{ type: 'text', text: envelope }], true],
    [{ output: { a: 2 } }, [{ type: 'text', text: '{"a":2}' }], false],
    [{}, [{ type: 'text', text: 'undefined' }], false],
    [
      {
        content: [
          { type: 'text', text: 'ok' },
          { type: 'file', uri: 'file:///a', name: 'a' },
          { type: 'file', uri: 'file:///b' },
        ],
      },
      [
        { type: 'text', text: 'ok' },
        { type: 'text', text: '[file a]' },
        { type: 'text', text: 'file:///b' },
      ],
      false,
    ],
  ] as const)('maps completed result %j', (result, content, isError) => {
    const event = { status: 'completed', result } as ToolHooks['execute.after'];

    expect(toHookToolResult(event)).toEqual({ content, ...(isError ? { isError } : {}) });
  });

  it('returns MCP errors for failed executions', () => {
    const event = { status: 'error', error: { message: 'failed' } } as ToolHooks['execute.after'];

    expect(toHookToolResult(event)).toEqual({ content: [{ type: 'text', text: 'failed' }], isError: true });
  });
});

function tool(name: string, description?: string): OfferedTool {
  return {
    type: 'function',
    name,
    ...(description === undefined ? {} : { description }),
    inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
  };
}

describe('bridgeableTools', () => {
  it('offers every function tool but the ones agy has its own of', () => {
    const offered = [
      'edit',
      'glob',
      'grep',
      'question',
      'read',
      'shell',
      'bash',
      'skill',
      'subagent',
      'webfetch',
      'websearch',
      'write',
      'execute',
    ].map((name) => tool(name, `${name} tool`));

    expect(bridgeableTools(offered).map((bridged) => bridged.name)).toEqual(['question', 'skill', 'subagent', 'execute']);
  });

  it('keeps the description and schema, and skips provider tools', () => {
    const provider: OfferedTool = { type: 'provider', id: 'google.search', name: 'search', args: {} };

    expect(bridgeableTools([tool('skill'), provider])).toEqual([
      { name: 'skill', description: '', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } },
    ]);
  });

  it('offers nothing when the request has no tools', () => {
    expect(bridgeableTools(undefined)).toEqual([]);
  });

  it('leaves out the tools the excludeTools patterns match', () => {
    const offered = ['question', 'review_submit', 'review_list', 'skill'].map((name) => tool(name));

    expect(bridgeableTools(offered, toolMatcher(['review_*'])).map((bridged) => bridged.name)).toEqual(['question', 'skill']);
  });
});

describe('toolMatcher', () => {
  it('matches a whole ID or a whole namespace, with * for any run of characters', () => {
    const excluded = toolMatcher(['review_*', 'example.ns', 'exact']);

    expect(excluded({ id: 'review_submit' })).toBe(true);
    expect(excluded({ id: 'exact' })).toBe(true);
    expect(excluded({ id: 'lookup', namespace: 'example.ns' })).toBe(true);

    expect(excluded({ id: 'my_review_submit' })).toBe(false);
    expect(excluded({ id: 'exactly' })).toBe(false);
    expect(excluded({ id: 'lookup', namespace: 'exampleXns' })).toBe(false);
    expect(excluded({ id: 'lookup' })).toBe(false);
  });

  it('matches nothing without patterns', () => {
    expect(toolMatcher([])({ id: 'skill', namespace: 'any' })).toBe(false);
  });
});

/**
 * OpenCode's registry in the owner's OpenCode 2.4.3
 */
const REGISTRY: readonly RegistryTool[] = [
  {
    id: 'patch',
    namespace: undefined,
    reach: 'direct',
    description:
      'Use the `patch` tool to edit files. Your patch language is a stripped‑down, file‑oriented diff format designed to be easy to parse and safe to apply. You can',
  },
  {
    id: 'edit',
    namespace: undefined,
    reach: 'direct',
    description:
      'Edit the contents of a file by finding and replacing exact text. When editing text from Read output, preserve the exact indentation (tabs or spaces) and omit',
  },
  {
    id: 'glob',
    namespace: undefined,
    reach: 'direct',
    description: 'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").',
  },
  {
    id: 'grep',
    namespace: undefined,
    reach: 'direct',
    description:
      "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow",
  },
  {
    id: 'generate_video',
    namespace: undefined,
    reach: 'codemode',
    description:
      'Generates a video from a prompt, optionally starting or ending on given images and guided by reference images, videos or audio. Only call this when the user',
  },
  {
    id: 'opencode_session_rename',
    namespace: 'opencode.session',
    reach: 'codemode',
    description:
      'Rename a session, or omit sessionID to rename the current session. Use a short, specific title that summarizes the work being done.',
  },
  {
    id: 'opencode_session_move',
    namespace: 'opencode.session',
    reach: 'pinned',
    description:
      'Move a session to another directory, or omit sessionID to move the current session. The current session moves at the next safe boundary; do not run',
  },
  { id: 'opencode_worktree_list', namespace: 'opencode', reach: 'pinned', description: "List a repository's worktrees." },
  {
    id: 'opencode_worktree_remove',
    namespace: 'opencode',
    reach: 'pinned',
    description:
      'Remove a worktree. The repository location selects configuration; directory identifies the worktree to remove.',
  },
  {
    id: 'opencode_list_mcp_events',
    namespace: 'opencode',
    reach: 'codemode',
    description: "List the events an MCP server sends. Use one as an automation's event trigger.",
  },
  {
    id: 'opencode_list_mcp_resources',
    namespace: 'opencode',
    reach: 'codemode',
    description:
      'List documents, records, and other data exposed by MCP servers. Use this when the user refers to something that is not a local file, such as a URI with a',
  },
  {
    id: 'opencode_read_mcp_resource',
    namespace: 'opencode',
    reach: 'codemode',
    description:
      'Read one MCP resource by server and URI. Not for local files. Always return the full contents rather than slicing or filtering them; oversized output is',
  },
  {
    id: 'question',
    namespace: undefined,
    reach: 'direct',
    description:
      'Use this tool when you need to ask the user questions during execution. This allows you to: 1. Gather user preferences or requirements 2. Clarify ambiguous',
  },
  {
    id: 'read',
    namespace: undefined,
    reach: 'direct',
    description:
      'Read the contents of a file or directory. Supports text files, images, and PDFs. Each text line is prefixed by its 1-based line number as <line>: <content>.',
  },
  {
    id: 'shell',
    namespace: undefined,
    reach: 'direct',
    description:
      'Execute a shell command and return its output. Commands run on Linux using bash. Quote file paths containing spaces or special characters. Prefer dedicated',
  },
  {
    id: 'skill',
    namespace: undefined,
    reach: 'direct',
    description:
      "Load a specialized skill's instructions and resources into the current conversation when the task at hand matches its description. The skill ID must match an",
  },
  {
    id: 'subagent',
    namespace: undefined,
    reach: 'direct',
    description:
      'Spawns an agent in a child session to work on the specified task. Subagents always run in the background: the call returns immediately with a sessionID, and',
  },
  {
    id: 'webfetch',
    namespace: undefined,
    reach: 'direct',
    description:
      'Fetch content from an HTTP or HTTPS URL and return it as text, markdown, or HTML. Markdown is the default. Use a more targeted tool when one is available.',
  },
  {
    id: 'websearch',
    namespace: undefined,
    reach: 'direct',
    description:
      "Search the web using the user's selected search integration. Use this for current information beyond knowledge cutoff. The current year is 2026. Use this year",
  },
  {
    id: 'write',
    namespace: undefined,
    reach: 'direct',
    description:
      'Writes a file to the local filesystem, overwriting if one exists. Missing parent directories are created automatically. Use this tool to create new files or',
  },
];

/**
 * The tools a request bridged in that OpenCode: its direct tools, minus `agy`'s own.
 */
const BRIDGED: readonly BridgeTool[] = [
  ...REGISTRY.filter((tool) => tool.reach !== 'codemode' && !AGY_OWN_TOOLS.has(tool.id)).map((tool) => ({
    name: tool.id,
    description: tool.description,
    inputSchema: {},
  })),
  {
    name: 'execute',
    description: 'Run JavaScript that calls the tools listed in the catalog or returned by the `search` function.',
    inputSchema: {},
  },
];

function bridge(...names: string[]): BridgeTool[] {
  return names.map((name) => ({ name, description: `Does ${name}. More detail.`, inputSchema: {} }));
}

describe('firstSentence', () => {
  it('takes up to the first sentence end or line break, whitespace collapsed', () => {
    expect(firstSentence('Load a skill.  Then more.')).toBe('Load a skill.');
    expect(firstSentence('Ask?  Yes')).toBe('Ask?');
    expect(firstSentence('Stop!\nNow')).toBe('Stop!');
    expect(firstSentence('First line without end\nsecond line.')).toBe('First line without end');
    expect(firstSentence('  spaced   out\ttext  ')).toBe('spaced out text');
    expect(firstSentence('')).toBe('');
  });

  it('skips the Example and Required boilerplate some descriptions open with', () => {
    expect(
      firstSentence(
        'Example: `ctx_search({queries:["auth middleware"]})`. Required: queries. Searches content stored with ctx_index.',
      ),
    ).toBe('Searches content stored with ctx_index.');

    expect(firstSentence('Example: `x({})`. Required: none.')).toBe('');
    expect(firstSentence('Required: a. Then this.')).toBe('Required: a.');
  });
});

describe('toRegistryTool', () => {
  it('reduces a registered tool to its ID, description, namespace and reach', () => {
    const base = { name: 'memory', description: 'Memory. More.', input: {}, execute: () => {} };

    expect(
      toRegistryTool({ ...base, id: 'w', options: { namespace: 'opencode', codemode: { pinned: true } } } as never),
    ).toMatchObject({
      namespace: 'opencode',
      reach: 'pinned',
    });

    expect(toRegistryTool({ ...base, id: 'd', options: { codemode: { pinned: false } } } as never)).toMatchObject({
      reach: 'direct',
    });

    expect(toRegistryTool({ ...base, id: 'd' } as never)).toMatchObject({ reach: 'direct' });
  });
});

function codemodeTool(id: string, description = `Does ${id}. More detail.`): RegistryTool {
  return { id, namespace: undefined, reach: 'codemode', description };
}

function groupLines(catalog: string | undefined): string[] {
  return (catalog ?? '').split('\n').filter((line) => line.startsWith('- '));
}

const SEARCHING: BridgeTool = {
  name: 'execute',
  description: 'Only the tools in the catalog or returned by the `search` function are callable.',
  inputSchema: {},
};

describe('TOOLS_RULES', () => {
  it('is the fixed opening and closing, the same for every session', () => {
    expect(TOOLS_RULES).toBe(`${TOOLS_PROMPT.opening}\n${TOOLS_PROMPT.closing}`);
    expect(TOOLS_RULES).toContain('(tools named `mcp_opencode_<tool>`)');
    expect(TOOLS_RULES).toContain('Prefer its tools only where you have no equivalent of your own');
    expect(TOOLS_RULES).toContain('that tool’s description lists what its code can reach');
    expect(TOOLS_RULES).toContain('not to hand off your own work');
    expect(TOOLS_RULES).toContain('Do not create schedules, automations or other background or automated runs.');
    expect(TOOLS_RULES).toContain('fail after 3 minutes');
  });

  it('keeps the fixed texts free of the names of agy’s own tools', () => {
    const fixed = Object.values(TOOLS_PROMPT).join(' ');

    for (const own of AGY_OWN_TOOLS) {
      expect(fixed).not.toMatch(new RegExp(`\\b${own}\\b`));
    }
  });
});

describe('codemodeCatalog', () => {
  it('writes nothing without a bridged execute or with nothing to list', () => {
    expect(codemodeCatalog(bridge('skill'), REGISTRY, CATALOG_LIMIT)).toBeUndefined();
    expect(codemodeCatalog(bridge('skill', 'execute'), undefined, CATALOG_LIMIT)).toBeUndefined();

    expect(
      codemodeCatalog(bridge('execute'), [{ ...codemodeTool('execute'), reach: 'pinned' }], CATALOG_LIMIT),
    ).toBeUndefined();
  });

  it('opens with the heading, then one line per group', () => {
    expect(
      codemodeCatalog(bridge('skill', 'execute'), REGISTRY, CATALOG_LIMIT)?.startsWith(`${TOOLS_PROMPT.codemode}\n- `),
    ).toBe(true);
  });

  it('tells how to search for the rest when execute names its search function, with or without the registry', () => {
    expect(
      codemodeCatalog([...bridge('skill'), SEARCHING], REGISTRY, CATALOG_LIMIT)?.endsWith(
        `\n- opencode.session: move, rename\n${TOOLS_PROMPT.search}`,
      ),
    ).toBe(true);

    expect(codemodeCatalog([SEARCHING], undefined, CATALOG_LIMIT)).toBe(TOOLS_PROMPT.search);
    expect(TOOLS_PROMPT.search).toContain('`await search("<words>")`');

    expect(codemodeCatalog(bridge('skill', 'execute'), REGISTRY, CATALOG_LIMIT)).not.toContain(TOOLS_PROMPT.search);
    expect(codemodeCatalog([{ ...SEARCHING, name: 'other' }], REGISTRY, CATALOG_LIMIT)).toBeUndefined();
  });

  it('groups Code Mode tools by namespace, by a shared prefix, or alone, naming members without the group prefix', () => {
    expect(groupLines(codemodeCatalog(bridge('question', 'skill', 'subagent', 'execute'), REGISTRY, CATALOG_LIMIT))).toEqual([
      '- generate_video — Generates a video from a prompt, optionally starting or ending on given images and guided by reference images, videos or audio.',
      '- opencode: list_mcp_events, list_mcp_resources, read_mcp_resource, worktree_list, worktree_remove',
      '- opencode.session: move, rename',
    ]);
  });

  it('cuts a long line with an ellipsis', () => {
    const [line] = groupLines(
      codemodeCatalog(bridge('execute'), [codemodeTool('solo', `${'words'.repeat(40)}.`)], CATALOG_LIMIT),
    );

    expect(line).toHaveLength(160);
    expect(line?.startsWith('- solo — wordswords')).toBe(true);
    expect(line?.endsWith('…')).toBe(true);
  });

  it('names at most 8 members of a group and counts the rest', () => {
    const registry = Array.from({ length: 11 }, (_, index) => ({
      ...codemodeTool(`example_ns_m${index}`),
      namespace: 'example_ns',
    }));

    expect(groupLines(codemodeCatalog(bridge('execute'), registry, CATALOG_LIMIT))).toEqual([
      '- example_ns: m0, m1, m10, m2, m3, m4, m5, m6, +3',
    ]);
  });

  it('groups tools without a namespace by a shared prefix, keeping an ID that is the prefix itself', () => {
    const registry: RegistryTool[] = [
      codemodeTool('studio_notes'),
      codemodeTool('studio'),
      codemodeTool('studio_memory'),
      codemodeTool('lonely_tool', 'Stands alone. More.'),
    ];

    expect(groupLines(codemodeCatalog(bridge('execute'), registry, CATALOG_LIMIT))).toEqual([
      '- lonely_tool — Stands alone.',
      '- studio: studio, memory, notes',
    ]);
  });

  it('leaves out what is bridged directly and agy’s own tools', () => {
    const registry: RegistryTool[] = [
      { ...codemodeTool('skill', 'Direct already.'), reach: 'pinned' },
      codemodeTool('patch'),
      codemodeTool('solo', 'Only one. More.'),
    ];

    expect(groupLines(codemodeCatalog(bridge('skill', 'execute'), registry, CATALOG_LIMIT))).toEqual(['- solo — Only one.']);
  });

  it('is the same text for the same tools, whatever their registry order', () => {
    expect(codemodeCatalog(BRIDGED, REGISTRY.toReversed(), CATALOG_LIMIT)).toBe(
      codemodeCatalog(BRIDGED, REGISTRY, CATALOG_LIMIT),
    );
  });

  it('keeps every group of the real registry within the default limit', () => {
    const real = codemodeCatalog(BRIDGED, REGISTRY, CATALOG_LIMIT) ?? '';

    expect(real.length).toBeLessThanOrEqual(CATALOG_LIMIT);
    expect(real).not.toContain('more groups');
    expect(real.endsWith(`\n${TOOLS_PROMPT.search}`)).toBe(true);
  });

  it('fits within the limit by dropping sentences from the end first, then group lines, counting them', () => {
    const sentence = `${'A long description sentence '.repeat(5)}end.`;
    const registry = Array.from({ length: 16 }, (_, index) => codemodeTool(`g${index}`, sentence));

    const roomy = groupLines(codemodeCatalog(bridge('execute'), registry, CATALOG_LIMIT));

    expect(roomy).toHaveLength(16);
    expect(roomy.every((line) => line.includes(' — '))).toBe(true);

    const some = groupLines(codemodeCatalog(bridge('execute'), registry, 2_000));

    expect(some).toHaveLength(16);
    expect(some[0]).toContain(' — A long description sentence');
    expect(some.at(-1)).toMatch(/^- g\d+$/);

    const many = Array.from({ length: 800 }, (_, index) => codemodeTool(`g${String(index).padStart(3, '0')}`, sentence));
    const crowded = codemodeCatalog(bridge('execute'), many, CATALOG_LIMIT) ?? '';

    expect(crowded.length).toBeLessThanOrEqual(CATALOG_LIMIT);
    expect(crowded.startsWith(`${TOOLS_PROMPT.codemode}\n- g000\n- g001\n`)).toBe(true);
    expect(crowded).not.toContain(' — ');
    expect(crowded).toMatch(/\n- …and \d+ more groups$/);
  });

  it('keeps the heading and the search line when no group line fits', () => {
    expect(codemodeCatalog([SEARCHING], [codemodeTool('solo')], 10)).toBe(
      `${TOOLS_PROMPT.codemode}\n- …and 1 more groups\n${TOOLS_PROMPT.search}`,
    );
  });
});

describe('withCodemodeCatalog', () => {
  it('adds the catalog to execute’s description after a blank line, and leaves the other tools as they are', () => {
    const tools = [...bridge('skill'), SEARCHING];
    const listed = withCodemodeCatalog(tools, REGISTRY, CATALOG_LIMIT);

    expect(listed.map((tool) => tool.name)).toEqual(['skill', 'execute']);
    expect(listed[0]).toBe(tools[0]);
    expect(listed[1]?.description).toBe(`${SEARCHING.description}\n\n${codemodeCatalog(tools, REGISTRY, CATALOG_LIMIT)}`);
  });

  it('returns the tools unchanged when there is no catalog', () => {
    const tools = bridge('skill', 'execute');

    expect(withCodemodeCatalog(tools, undefined, CATALOG_LIMIT)).toBe(tools);
  });
});

describe('isBridgedToolName', () => {
  const offered = new Set(['skill', 'execute', 'subagent']);

  it('matches mcp_opencode_ with an optional 8-hex server suffix and a tool bridged for the session', () => {
    expect(isBridgedToolName('mcp_opencode_skill', offered)).toBe(true);
    expect(isBridgedToolName('mcp_opencode_8becbc18_subagent', offered)).toBe(true);

    expect(isBridgedToolName('mcp_opencode_db_query', offered)).toBe(false);
    expect(isBridgedToolName('mcp_opencode_cafe123_subagent', offered)).toBe(false);
    expect(isBridgedToolName('mcp_opencode_8becbc180_subagent', offered)).toBe(false);
    expect(isBridgedToolName('mcp_opencode_abcdefgh_subagent', offered)).toBe(false);
    expect(isBridgedToolName('mcp_opencode_8BECBC18_subagent', offered)).toBe(false);
    expect(isBridgedToolName('mcp_opencode_8becbc18_unknown', offered)).toBe(false);
    expect(isBridgedToolName('mcp_opencode_8becbc18_subagent', new Set())).toBe(false);
    expect(isBridgedToolName('mcp_opencode_skill', new Set())).toBe(false);
    expect(isBridgedToolName('skill', offered)).toBe(false);
    expect(isBridgedToolName(undefined, offered)).toBe(false);
    expect(isBridgedToolName(null, offered)).toBe(false);
  });
});

describe('toolResultsOf', () => {
  const output: ToolResultOutput = { type: 'text', value: 'loaded' };

  it('reads the results of the tool messages after the last assistant message', () => {
    const prompt: PromptMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'old', toolName: 'skill', output }] },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'skill', input: {} }] },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'c1', toolName: 'skill', output },
          { type: 'tool-approval-response', approvalId: 'a1', approved: true },
        ],
      },
    ];

    expect(toolResultsOf(prompt)).toEqual([{ toolCallId: 'c1', result: { content: [{ type: 'text', text: 'loaded' }] } }]);
  });

  it('finds none when the prompt ends with user input', () => {
    expect(toolResultsOf([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])).toEqual([]);
  });
});

describe('toCallToolResult', () => {
  it('maps text, JSON, errors and denials', () => {
    expect(toCallToolResult({ type: 'json', value: { ok: true } })).toEqual({
      content: [{ type: 'text', text: '{"ok":true}' }],
    });

    expect(toCallToolResult({ type: 'error-text', value: 'boom' })).toEqual({
      content: [{ type: 'text', text: 'boom' }],
      isError: true,
    });

    expect(toCallToolResult({ type: 'error-json', value: { code: 1 } })).toEqual({
      content: [{ type: 'text', text: '{"code":1}' }],
      isError: true,
    });

    expect(toCallToolResult({ type: 'execution-denied', reason: 'not now' })).toEqual({
      content: [{ type: 'text', text: 'not now' }],
      isError: true,
    });

    expect(toCallToolResult({ type: 'execution-denied' })).toEqual({
      content: [{ type: 'text', text: 'The user denied this tool call.' }],
      isError: true,
    });
  });

  it("marks OpenCode's error envelope, sent as text, as an error", () => {
    const envelope = '{"error":{"type":"tool.execution","message":"Invalid arguments"},"content":[]}';

    expect(toCallToolResult({ type: 'text', value: envelope })).toEqual({
      content: [{ type: 'text', text: envelope }],
      isError: true,
    });

    for (const value of ['{"error":', '"x"', '{"error":null}', '{"error":"x"}', '{"error":{"message":1}}']) {
      expect(toCallToolResult({ type: 'text', value })).not.toHaveProperty('isError');
    }
  });

  it('maps content: text, images, other files, URLs and the rest', () => {
    expect(
      toCallToolResult({
        type: 'content',
        value: [
          { type: 'text', text: 'see' },
          { type: 'image-data', data: 'AAA', mediaType: 'image/png' },
          { type: 'file-data', data: 'BBB', mediaType: 'image/jpeg' },
          { type: 'file-data', data: 'CCC', mediaType: 'application/pdf', filename: 'a.pdf' },
          { type: 'file-data', data: 'DDD', mediaType: 'application/pdf' },
          { type: 'file-url', url: 'https://example.com/a.pdf' },
          { type: 'image-url', url: 'https://example.com/a.png' },
          { type: 'file-id', fileId: 'f1' },
        ],
      }),
    ).toEqual({
      content: [
        { type: 'text', text: 'see' },
        { type: 'image', data: 'AAA', mimeType: 'image/png' },
        { type: 'image', data: 'BBB', mimeType: 'image/jpeg' },
        { type: 'text', text: '[file a.pdf]' },
        { type: 'text', text: '[file application/pdf]' },
        { type: 'text', text: 'https://example.com/a.pdf' },
        { type: 'text', text: 'https://example.com/a.png' },
        { type: 'text', text: '[file-id]' },
      ],
    });
  });
});

/**
 * agy 1.5.26's generic call to an MCP server's tool.
 */
function generic(ServerName: unknown, ToolName: unknown) {
  return { name: 'call_mcp_tool', rawInput: { ServerName, ToolName, Arguments: { task: 'check' } } };
}

describe('isBridgedCall', () => {
  const offered = new Set(['skill', 'execute', 'subagent']);

  it('matches a call named like a bridged tool', () => {
    expect(isBridgedCall({ name: 'mcp_opencode_skill' }, offered)).toBe(true);
    expect(isBridgedCall({ name: 'mcp_opencode_8becbc18_subagent', rawInput: {} }, offered)).toBe(true);
    expect(isBridgedCall({ name: 'mcp_opencode_db_query' }, offered)).toBe(false);
    expect(isBridgedCall({}, offered)).toBe(false);
    expect(isBridgedCall({ name: null }, offered)).toBe(false);
  });

  it('matches agy’s generic call_mcp_tool for the opencode server and a tool bridged for the session', () => {
    expect(isBridgedCall(generic('opencode', 'subagent'), offered)).toBe(true);
    expect(isBridgedCall(generic('opencode_794f80cc', 'subagent'), offered)).toBe(true);

    // Another server, a tool the session does not offer, or a malformed input is agy's own call.
    expect(isBridgedCall(generic('opencode_db', 'subagent'), offered)).toBe(false);
    expect(isBridgedCall(generic('opencode_794F80CC', 'subagent'), offered)).toBe(false);
    expect(isBridgedCall(generic('opencode_794f80cc0', 'subagent'), offered)).toBe(false);
    expect(isBridgedCall(generic('github', 'subagent'), offered)).toBe(false);
    expect(isBridgedCall(generic('opencode', 'unknown'), offered)).toBe(false);
    expect(isBridgedCall(generic('opencode', 'subagent'), new Set())).toBe(false);
    expect(isBridgedCall(generic(undefined, 'subagent'), offered)).toBe(false);
    expect(isBridgedCall(generic('opencode', 7), offered)).toBe(false);
    expect(isBridgedCall({ name: 'call_mcp_tool' }, offered)).toBe(false);
    expect(isBridgedCall({ name: 'call_mcp_tool', rawInput: null }, offered)).toBe(false);
    expect(isBridgedCall({ name: 'call_mcp_tool', rawInput: {} }, offered)).toBe(false);
    expect(isBridgedCall({ name: 'call_mcp_tool', rawInput: { ServerName: 'opencode' } }, offered)).toBe(false);
    expect(isBridgedCall({ name: 'call_mcp_tool', rawInput: 'opencode subagent' }, offered)).toBe(false);
    expect(isBridgedCall({ name: 'run_command', rawInput: { ServerName: 'opencode', ToolName: 'subagent' } }, offered)).toBe(
      false,
    );
  });
});
