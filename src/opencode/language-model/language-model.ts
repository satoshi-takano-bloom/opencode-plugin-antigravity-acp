import { allowsModel } from '../models/models.ts';
import { MODEL_OPTION_ID, PROVIDER_ID, THOUGHT_LEVEL_OPTION_ID } from '../models/models.types.ts';
import { backgroundCommand, hasCheckpoint, toAcpPrompt } from '../prompt/prompt.ts';
import { bridgeableTools, toolResultsOf } from '../tools/tools.ts';

import { SESSION_HEADER, VARIANT_HEADER } from './language-model.types.ts';

import type { CallOptions, LanguageModel, StreamResult } from '../ai-sdk/ai-sdk.types.ts';
import type { RunTurn } from '../turn-runner/turn-runner.types.ts';
import type { LanguageModelContext } from './language-model.types.ts';
import type { SessionUpdate } from '@agentclientprotocol/sdk';

/**
 * Creates the AI SDK language model OpenCode streams one `agy` model through. A `doStream` call with new user input
 * starts a turn of the ACP session that belongs to the OpenCode session in its headers; one that brings back the
 * results of OpenCode tools `agy` called through the bridge continues the parked turn.
 *
 * @param modelId The `agy` model value (`gemini-4-neon`), selected on the session before each turn.
 * @param context The runtime and the directory sessions work in.
 *
 * @returns The language model for the `aisdk` `language` hook.
 */
export function createLanguageModel(modelId: string, context: LanguageModelContext): LanguageModel {
  async function doStream(options: CallOptions): Promise<StreamResult> {
    // The catalog lists only the allowed models; this stops one named by hand (`antigravity/claude-…` in the config).
    if (!allowsModel(context.models ?? 'gemini', modelId)) {
      throw new Error(
        `The antigravity plugin runs only Gemini models unless its \`models\` option is "all"; ${modelId} is not one`,
      );
    }

    const sessionID = header(options.headers, SESSION_HEADER);

    if (!sessionID) {
      throw new Error(`Antigravity needs the OpenCode session; the ${SESSION_HEADER} header is missing`);
    }

    let prompt = await toAcpPrompt(options.prompt, context.stageFile);

    if (prompt.length > 0) {
      context.pending?.markPromptConsumed(sessionID);
    } else {
      const results = context.tools ? toolResultsOf(options.prompt) : [];

      if (results.length > 0) {
        context.pending?.markToolResultsConsumed(sessionID);

        return { stream: context.runtime.turns.resume(sessionID, results, options.abortSignal) };
      }

      if (hasCheckpoint(options.prompt)) {
        const staged = context.tools ? context.pending?.consumeToolResults(sessionID) : undefined;

        if (staged && staged.length > 0) {
          return { stream: context.runtime.turns.resume(sessionID, staged, options.abortSignal) };
        }

        prompt = (await context.pending?.consumePrompt(sessionID, context.stageFile, options.abortSignal)) ?? [];
      }

      if (prompt.length === 0) {
        throw new Error('Antigravity runs a turn only for new user input; this request has none');
      }
    }

    const command = backgroundCommand(prompt);

    if (command) {
      throw new Error(
        `Antigravity's /${command} runs outside your turn, so it does not run from OpenCode. Write the request without the leading /${command}.`,
      );
    }

    const savedId = context.savedSessionId?.(sessionID);
    const tools = context.tools ? bridgeableTools(options.tools, context.excludedTool) : [];

    const session = await context.runtime.session(
      sessionID,
      context.directory,
      context.requestPermission,
      savedId,
      tools,
      context.toolRegistry,
    );

    context.onSessionId?.(sessionID, session.id);

    // The session's previous turn, if one is still open (parked), ends first: configuring is for the new one.
    await context.runtime.turns.close(sessionID, options.abortSignal);
    await session.configure(MODEL_OPTION_ID, modelId);

    const variant = header(options.headers, VARIANT_HEADER);

    if (variant) {
      await session.configure(THOUGHT_LEVEL_OPTION_ID, variant);
    }

    const run: RunTurn = async (onUpdate, signal) => {
      const onTurnUpdate = (update: SessionUpdate) => {
        if (update.sessionUpdate === 'usage_update' && update.size > 0) {
          context.onContextWindow(modelId, update.size);
        }

        onUpdate(update);
      };

      const response = await session.prompt(prompt, onTurnUpdate, signal);

      context.onTurnEnd?.(sessionID, session);

      return response;
    };

    const stream = await context.runtime.turns.start(sessionID, run, options.abortSignal);

    return { stream };
  }

  return {
    specificationVersion: 'v3',
    provider: PROVIDER_ID,
    modelId,
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error('Antigravity models stream their turns; use doStream')),
    doStream,
  };
}

function header(headers: CallOptions['headers'], name: string): string | undefined {
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === name && value) {
      return value;
    }
  }

  return undefined;
}
