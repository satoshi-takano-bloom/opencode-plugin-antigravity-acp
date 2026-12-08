import type { Plugin } from '@opencode/plugin';

/**
 * A session's messages, as `ctx.session.context` returns them; the title is taken from the first user message.
 */
export type SessionMessages = Awaited<ReturnType<Plugin.Context['session']['context']>>;

/**
 * Event name and payload together, without the durable event envelope.
 */
type EventPayload<Event> = Event extends { type: string; data: unknown } ? Pick<Event, 'type' | 'data'> : never;

/**
 * Event inputs the setup harness can publish, derived from the installed OpenCode API.
 */
export type SetupEvent =
  ReturnType<Plugin.Context['event']['subscribe']> extends AsyncIterable<infer Event> ? EventPayload<Event> : never;

/**
 * Callbacks registered with a hook domain in the setup harness, absent until registration.
 */
export type RegisteredHooks<Hooks, Async extends keyof Hooks = never> = {
  /**
   * Invokes a registered hook; repeated calls represent separate OpenCode notifications.
   *
   * @param event The hook-specific OpenCode input.
   * @returns The hook's completion, or nothing for a synchronous hook.
   * @example
   * ```ts
   * await sessionHooks.compaction?.(event);
   * ```
   */
  -readonly [Key in keyof Hooks]?: (event: Hooks[Key]) => Key extends Async ? Promise<void> : void;
};
