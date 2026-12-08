import { describe, expect, it } from 'vite-plus/test';

import {
  allowsModel,
  keepContextWindows,
  limitCatalog,
  parseCatalog,
  readCatalog,
  selectOptionsOf,
  toModelInfo,
  withContextWindow,
} from './models.ts';

import type { SessionConfigOption } from '@agentclientprotocol/sdk';

const CONFIG_OPTIONS: SessionConfigOption[] = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'xhigh', name: 'Extra' },
    ],
  },
];

describe('readCatalog', () => {
  it('reads every model agy offers and its thinking levels', () => {
    expect(readCatalog(CONFIG_OPTIONS)).toEqual({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
        { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      ],
      thoughtLevels: ['low', 'xhigh'],
    });
  });

  it('reads grouped options too', () => {
    const grouped: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ group: 'gemini', name: 'Gemini', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }],
      },
    ];

    expect(readCatalog(grouped).models).toEqual([{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]);
  });

  it('is empty when agy sends no options', () => {
    expect(readCatalog(undefined)).toEqual({ models: [], thoughtLevels: [] });
  });
});

describe('selectOptionsOf', () => {
  it('reads flat and grouped select options and returns empty for other types', () => {
    const flat: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'gemini-4-neon',
      options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    };

    const grouped: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'gemini-pro-orchestrator-neon',
      options: [
        {
          group: 'orchestrator',
          name: 'Orchestrator',
          options: [{ value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }],
        },
      ],
    };

    const toggle: SessionConfigOption = {
      id: 'flag',
      name: 'Flag',
      type: 'boolean',
      currentValue: false,
    };

    expect(selectOptionsOf(flat)).toEqual([{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }]);
    expect(selectOptionsOf(grouped)).toEqual([{ value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }]);
    expect(selectOptionsOf(toggle)).toEqual([]);
  });
});

describe('the models option', () => {
  it('allows only Gemini models, Orchestrator included, with gemini, and every model with all', () => {
    expect(allowsModel('gemini', 'gemini-4-neon')).toBe(true);
    expect(allowsModel('gemini', 'Gemini-Pro-Orchestrator')).toBe(true);
    expect(allowsModel('gemini', 'claude-opus-5-5')).toBe(false);
    expect(allowsModel('all', 'claude-opus-5-5')).toBe(true);
  });

  it('limits a catalog to the allowed models, returning it as is when none is left out', () => {
    const catalog = readCatalog(CONFIG_OPTIONS);

    expect(limitCatalog(catalog, 'gemini')).toEqual({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      ],
      thoughtLevels: ['low', 'xhigh'],
    });

    expect(limitCatalog(catalog, 'all')).toBe(catalog);
  });
});

describe('parseCatalog', () => {
  it('reads a saved catalog, dropping malformed models and those the models option does not allow', () => {
    const saved = {
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { id: 'claude-opus-5-5', name: 'Claude' }, { id: 7 }],
      thoughtLevels: ['low', 3, 'high'],
    };

    expect(parseCatalog(saved, 'gemini')).toEqual({
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      thoughtLevels: ['low', 'high'],
    });

    expect(parseCatalog(saved, 'all')?.models.map((model) => model.id)).toEqual(['gemini-4-neon', 'claude-opus-5-5']);
  });

  it('ignores what is missing or has no usable model', () => {
    expect(parseCatalog(undefined, 'gemini')).toBeUndefined();
    expect(parseCatalog({ models: 'gemini', thoughtLevels: [] }, 'gemini')).toBeUndefined();
    expect(parseCatalog({ models: [], thoughtLevels: [] }, 'gemini')).toBeUndefined();
  });
});

describe('toModelInfo', () => {
  it('describes the model under the antigravity provider, one variant per thinking level', () => {
    expect(toModelInfo({ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, ['low', 'xhigh'])).toMatchObject({
      id: 'gemini-4-neon',
      providerID: 'antigravity',
      name: 'Gemini 4 Neon',
      variants: [{ id: 'low' }, { id: 'xhigh' }],
      enabled: true,
    });
  });
});

describe('context windows', () => {
  const catalog = {
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 2_097_152 },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    ],
    thoughtLevels: ['low'],
  };

  it('uses the window agy reported instead of the default', () => {
    expect(toModelInfo({ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, []).limit.context).toBe(1_048_576);

    expect(toModelInfo({ id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 2_097_152 }, []).limit.context).toBe(
      2_097_152,
    );
  });

  it('records a reported window, and nothing for unknown models, invalid or unchanged windows', () => {
    expect(withContextWindow(catalog, 'gemini-3.8-flash', 1_048_576)?.models[1]).toEqual({
      id: 'gemini-3.8-flash',
      name: 'Gemini 3.8 Flash',
      contextWindow: 1_048_576,
    });

    expect(withContextWindow(catalog, 'gemini-9', 1_048_576)).toBeUndefined();
    expect(withContextWindow(catalog, 'gemini-3.8-flash', 0)).toBeUndefined();
    expect(withContextWindow(catalog, 'gemini-4-neon', 2_097_152)).toBeUndefined();
  });

  it('keeps learned windows when agy sends the catalog again, and keeps them through storage', () => {
    const fresh = {
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'gemini-4-pro', name: 'Gemini 4 Pro' },
      ],
      thoughtLevels: ['low', 'high'],
    };

    expect(keepContextWindows(fresh, catalog)).toEqual({
      models: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', contextWindow: 2_097_152 },
        { id: 'gemini-4-pro', name: 'Gemini 4 Pro' },
      ],
      thoughtLevels: ['low', 'high'],
    });

    expect(parseCatalog(JSON.parse(JSON.stringify(catalog)), 'gemini')).toEqual(catalog);

    expect(
      parseCatalog({ models: [{ id: 'gemini-4-neon', name: 'N', contextWindow: -1 }], thoughtLevels: [] }, 'gemini'),
    ).toEqual({
      models: [{ id: 'gemini-4-neon', name: 'N' }],
      thoughtLevels: [],
    });
  });

  it('keeps previous thinking levels when a catalog arrives without any', () => {
    const withoutThoughtLevels = {
      models: [{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }],
      thoughtLevels: [],
    };

    expect(keepContextWindows(withoutThoughtLevels, catalog)).toEqual({
      models: [{ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }],
      thoughtLevels: ['low'],
    });

    expect(keepContextWindows(withoutThoughtLevels, undefined)).toEqual(withoutThoughtLevels);
  });
});
