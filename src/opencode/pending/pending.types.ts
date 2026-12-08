import type { StageFile } from '../prompt/prompt.types.ts';
import type { BridgeToolResult } from '../tools/tools.types.ts';
import type { ContentBlock } from '@agentclientprotocol/sdk';

/**
 * The attachment fields retained from an inbox event until delivery.
 */
type InboxFile = {
  /**
   * Base64-encoded bytes from OpenCode.
   */
  readonly data: string;
  /**
   * The attachment's media type.
   */
  readonly mime: string;
  /**
   * The displayed filename, omitted for unnamed attachments.
   */
  readonly name?: string | undefined;
};

/**
 * User input captured before compaction, or text from a synthetic message or skill activation.
 */
export type StagedInput = {
  /**
   * The message text; empty messages contribute no text block.
   */
  readonly text: string;
} & (
  | {
      /**
       * A direct text-only event.
       */
      readonly kind: 'text';
    }
  | {
      /**
       * A user inbox item, possibly carrying files and skills.
       */
      readonly kind: 'user';
      /**
       * Attached files in prompt order; omitted when none were attached.
       */
      readonly files?: readonly InboxFile[] | undefined;
      /**
       * Skills in prompt order; missing or empty text contributes no block.
       */
      readonly skills?:
        | readonly {
            /**
             * Expanded skill text if available.
             */
            readonly text?: string | undefined;
          }[]
        | undefined;
    }
);

/**
 * One location's pending-store settings.
 */
export type PendingOptions = {
  /**
   * Maximum milliseconds to wait for a known prompt's delivery; defaults to 2,000.
   */
  readonly waitTimeout?: number;
};

/**
 * Session-local state. Only queued items survive the end of an execution.
 */
export type PendingSession = {
  /**
   * Non-queued prompt IDs observed by the synchronous hook but not yet delivered.
   */
  readonly inFlight: Set<string>;
  /**
   * IDs already sent directly whose late events must not stage another turn.
   */
  readonly consumedIds: Set<string>;
  /**
   * Deliveries received before the matching enqueue.
   */
  readonly early: Set<string>;
  /**
   * Undelivered payloads by inbox ID.
   */
  readonly queued: Map<string, StagedInput>;
  /**
   * Delivered payloads in arrival order.
   */
  readonly delivered: StagedInput[];
  /**
   * Results awaiting a parked turn.
   */
  readonly toolResults: BridgeToolResult[];
  /**
   * Wakes the current consumer and releases its timer; repeated calls are harmless.
   * Absent when no consumer waits.
   *
   * @param ready Whether the waiting call may take delivered items.
   * @example
   * ```ts
   * state.waiter?.(false);
   * ```
   */
  waiter?: (ready: boolean) => void;
};

/**
 * Stage and consume live OpenCode inputs by session, without consulting conversation history.
 */
export type PendingStore = {
  /**
   * Records a synchronous prompt notification; duplicates have no effect before delivery.
   *
   * @param sessionID The OpenCode session.
   * @param messageID The expected inbox ID.
   * @example
   * ```ts
   * pending.expectPrompt(event.sessionID, event.messageID);
   * ```
   */
  readonly expectPrompt: (sessionID: string, messageID: string) => void;
  /**
   * Keeps an item until delivered. Re-enqueuing a waiting ID replaces its payload.
   *
   * @param sessionID The OpenCode session.
   * @param inboxID The inbox item ID.
   * @param input The captured payload.
   * @example
   * ```ts
   * pending.enqueue(sessionID, inboxID, { kind: 'text', text });
   * ```
   */
  readonly enqueue: (sessionID: string, inboxID: string, input: StagedInput) => void;
  /**
   * Makes one inbox payload available, never an undelivered neighbor's. Call once per delivery event.
   *
   * @param sessionID The OpenCode session.
   * @param inboxID The delivered item ID.
   * @example
   * ```ts
   * pending.deliver(sessionID, inboxID);
   * ```
   */
  readonly deliver: (sessionID: string, inboxID: string) => void;
  /**
   * Forgets a cancelled inbox item. Safe to repeat.
   *
   * @param sessionID The OpenCode session.
   * @param inboxID The cancelled item ID.
   * @example
   * ```ts
   * pending.cancel(sessionID, inboxID);
   * ```
   */
  readonly cancel: (sessionID: string, inboxID: string) => void;
  /**
   * Appends a direct delivery. Call once per synthetic message or skill event.
   *
   * @param sessionID The OpenCode session.
   * @param input The delivered text.
   * @example
   * ```ts
   * pending.addDelivered(sessionID, { kind: 'text', text });
   * ```
   */
  readonly addDelivered: (sessionID: string, input: StagedInput) => void;
  /**
   * Appends a result once when a bridged call finishes.
   *
   * @param sessionID The OpenCode session.
   * @param result The MCP answer with the original call ID.
   * @example
   * ```ts
   * pending.recordToolResult(sessionID, { toolCallId, result });
   * ```
   */
  readonly recordToolResult: (sessionID: string, result: BridgeToolResult) => void;
  /**
   * Acknowledges direct user input, not undelivered queue items. Safe to repeat before another input.
   *
   * @param sessionID The OpenCode session.
   * @example
   * ```ts
   * pending.markPromptConsumed(sessionID);
   * ```
   */
  readonly markPromptConsumed: (sessionID: string) => void;
  /**
   * Discards results returned directly to the parked turn. Safe to repeat before another result.
   *
   * @param sessionID The OpenCode session.
   * @example
   * ```ts
   * pending.markToolResultsConsumed(sessionID);
   * ```
   */
  readonly markToolResultsConsumed: (sessionID: string) => void;
  /**
   * Takes results once for a checkpoint-only continuation.
   *
   * @param sessionID The OpenCode session.
   * @returns Pending results; empty after consumption.
   * @example
   * ```ts
   * const results = pending.consumeToolResults(sessionID);
   * ```
   */
  readonly consumeToolResults: (sessionID: string) => BridgeToolResult[];
  /**
   * Takes delivered input once. Waits for an expected prompt, a queued item's delivery or an early delivery's payload.
   * Rejects on abort or a staging failure.
   *
   * @param sessionID The OpenCode session.
   * @param stageFile Writes binary attachments for agy.
   * @param signal Cancels a delivery wait. Omit for no cancellation.
   * @returns Only this delivery's blocks, or none if no delivery arrived.
   * @example
   * ```ts
   * const blocks = await pending.consumePrompt(sessionID, attachments.write, signal);
   * ```
   */
  readonly consumePrompt: (sessionID: string, stageFile: StageFile, signal?: AbortSignal) => Promise<ContentBlock[]>;
  /**
   * Ends a turn, preserving undelivered inbox items. Safe to repeat.
   *
   * @param sessionID The OpenCode session.
   * @example
   * ```ts
   * pending.clearTurn(sessionID);
   * ```
   */
  readonly clearTurn: (sessionID: string) => void;
  /**
   * Forgets even queued items when a session is deleted. Safe to repeat.
   *
   * @param sessionID The deleted OpenCode session.
   * @example
   * ```ts
   * pending.clear(sessionID);
   * ```
   */
  readonly clear: (sessionID: string) => void;
  /**
   * Releases all sessions and wakes their waiters on shutdown. Safe to repeat.
   *
   * @example
   * ```ts
   * pending.dispose();
   * ```
   */
  readonly dispose: () => void;
};
