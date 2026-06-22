/**
 * LifecycleTracker — Tracks transaction progression through Solana commitment
 * stages and emits events at each transition.
 *
 * After submission the tracker polls `getSignatureStatuses` every 500 ms to
 * detect transitions through:
 *
 *   submitted → processed → confirmed → finalized
 *
 * For each transition it records the ISO timestamp, slot, and delta from the
 * previous stage.  If the blockhash expires before the transaction reaches
 * `processed`, the tracker fires `tx:failed` with a `BLOCKHASH_EXPIRED`
 * classification.  A global 90-second timeout guards against indefinite hangs.
 *
 * Multiple transactions can be tracked concurrently — each is stored in an
 * internal `Map<string, TransactionLifecycle>`.
 *
 * @module core/lifecycle-tracker
 */

import { Connection } from '@solana/web3.js';
import { EventEmitter } from 'events';
import { createLogger, format, transports } from 'winston';

import type {
  BundleSubmission,
  CommitmentStage,
  FailureInfo,
  LifecycleStage,
  TransactionLifecycle,
} from '../types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Polling interval for signature status checks (ms) */
const POLL_INTERVAL_MS = 2500;

/** Maximum time to wait for finalization before timing out (ms) */
const TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const logger = createLogger({
  level: 'debug',
  format: format.combine(
    format.timestamp(),
    format.printf(({ timestamp, level, message, ...meta }) => {
      const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
      return `${timestamp} [LifecycleTracker] ${level}: ${message}${extra}`;
    }),
  ),
  transports: [new transports.Console()],
});

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

/** Bookkeeping state for a single tracked transaction */
interface TrackedEntry {
  lifecycle: TransactionLifecycle;
  intervalId: ReturnType<typeof setInterval>;
  timeoutId: ReturnType<typeof setTimeout>;
  /** Resolvers registered by waitForConfirmation callers */
  waiters: Array<{
    target: 'confirmed' | 'finalized';
    resolve: (lc: TransactionLifecycle) => void;
    reject: (err: Error) => void;
  }>;
}

// ---------------------------------------------------------------------------
// LifecycleTracker
// ---------------------------------------------------------------------------

/**
 * Tracks one or more transaction signatures through Solana commitment stages,
 * emitting events on each transition.
 *
 * Emitted events:
 *  - `tx:processed`  — {@link TransactionLifecycle}
 *  - `tx:confirmed`  — {@link TransactionLifecycle}
 *  - `tx:finalized`  — {@link TransactionLifecycle}
 *  - `tx:failed`     — {@link TransactionLifecycle}, {@link FailureInfo}
 *
 * @example
 * ```ts
 * const tracker = new LifecycleTracker(connection);
 * tracker.on('tx:confirmed', (lc) => console.log('confirmed at slot', lc.stages.at(-1)?.slot));
 * const lifecycle = tracker.trackTransaction(sig, submission);
 * await tracker.waitForConfirmation(sig, 'finalized');
 * ```
 */
export class LifecycleTracker extends EventEmitter {
  private readonly connection: Connection;
  private readonly tracked: Map<string, TrackedEntry> = new Map();

  constructor(connection: Connection) {
    super();
    this.connection = connection;
    logger.info('LifecycleTracker initialised');
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /**
   * Begin tracking a transaction signature.
   *
   * Immediately creates the initial `submitted` stage and starts the polling
   * loop.  Returns the lifecycle object (which is mutated in-place as stages
   * progress).
   *
   * @param signature - Base-58 encoded transaction signature.
   * @param bundle    - The {@link BundleSubmission} that produced this
   *                    transaction.
   * @returns A live {@link TransactionLifecycle} reference.
   */
  trackTransaction(
    signature: string,
    bundle: BundleSubmission,
  ): TransactionLifecycle {
    if (this.tracked.has(signature)) {
      logger.warn('Signature already tracked — returning existing lifecycle', {
        signature,
      });
      return this.tracked.get(signature)!.lifecycle;
    }

    const now = new Date().toISOString();

    const lifecycle: TransactionLifecycle = {
      signature,
      bundle,
      stages: [
        {
          stage: 'submitted',
          timestamp: now,
          slot: bundle.submissionSlot,
        },
      ],
      currentStage: 'submitted',
      isComplete: false,
    };

    // Kick off the polling loop and the hard timeout
    const intervalId = setInterval(
      () => void this.poll(signature),
      POLL_INTERVAL_MS,
    );

    const timeoutId = setTimeout(() => {
      this.handleTimeout(signature);
    }, TIMEOUT_MS);

    const entry: TrackedEntry = {
      lifecycle,
      intervalId,
      timeoutId,
      waiters: [],
    };

    this.tracked.set(signature, entry);

    logger.info('Tracking started', {
      signature,
      bundleId: bundle.bundleId,
    });

    return lifecycle;
  }

  /**
   * Retrieve the current lifecycle for a tracked signature.
   *
   * @param signature - Base-58 encoded transaction signature.
   * @returns The {@link TransactionLifecycle} or `undefined` if not tracked.
   */
  getLifecycle(signature: string): TransactionLifecycle | undefined {
    return this.tracked.get(signature)?.lifecycle;
  }

  /**
   * Return all lifecycles currently being tracked (including completed ones
   * that have not been explicitly stopped).
   */
  getAllLifecycles(): TransactionLifecycle[] {
    return Array.from(this.tracked.values()).map((e) => e.lifecycle);
  }

  /**
   * Wait until the transaction reaches the given commitment level.
   *
   * Resolves with the lifecycle object once the target stage (or any later
   * stage) is reached.  Rejects if the transaction fails or times out before
   * reaching the target.
   *
   * @param signature       - Base-58 encoded transaction signature.
   * @param targetCommitment - Desired commitment — defaults to `confirmed`.
   */
  async waitForConfirmation(
    signature: string,
    targetCommitment: 'confirmed' | 'finalized' = 'confirmed',
  ): Promise<TransactionLifecycle> {
    const entry = this.tracked.get(signature);
    if (!entry) {
      throw new Error(`Signature not tracked: ${signature}`);
    }

    // If already at or past the target, resolve immediately
    if (this.stageReached(entry.lifecycle.currentStage, targetCommitment)) {
      return entry.lifecycle;
    }

    // Otherwise register a waiter
    return new Promise<TransactionLifecycle>((resolve, reject) => {
      entry.waiters.push({ target: targetCommitment, resolve, reject });
    });
  }

  /**
   * Stop tracking a transaction and clean up its polling timer.
   *
   * @param signature - Base-58 encoded transaction signature.
   */
  stopTracking(signature: string): void {
    const entry = this.tracked.get(signature);
    if (!entry) return;

    clearInterval(entry.intervalId);
    clearTimeout(entry.timeoutId);
    this.tracked.delete(signature);

    logger.info('Tracking stopped', { signature });
  }

  // -----------------------------------------------------------------------
  // Polling loop
  // -----------------------------------------------------------------------

  /**
   * Single poll iteration for a tracked signature.
   *
   * Fetches the signature status, checks for blockhash expiry, and advances
   * the lifecycle when a new commitment level is detected.
   */
  private async poll(signature: string): Promise<void> {
    const entry = this.tracked.get(signature);
    if (!entry || entry.lifecycle.isComplete) return;

    try {
      // --- Check blockhash expiry first --------------------------------
      const blockHeight = await this.connection.getBlockHeight('confirmed');

      if (
        blockHeight > entry.lifecycle.bundle.lastValidBlockHeight &&
        !this.stageReached(entry.lifecycle.currentStage, 'processed')
      ) {
        this.handleBlockhashExpired(signature, blockHeight);
        return;
      }

      // --- Fetch signature status --------------------------------------
      const statuses = await this.connection.getSignatureStatuses(
        [signature],
        { searchTransactionHistory: false },
      );

      const status = statuses?.value?.[0];
      if (!status) return; // Not yet visible

      // Check for an on-chain error
      if (status.err) {
        this.handleOnChainError(signature, status.err);
        return;
      }

      // Determine the highest commitment level reported
      const confirmationStatus = status.confirmationStatus; // 'processed' | 'confirmed' | 'finalized'
      if (!confirmationStatus) return;

      const slot = status.slot;

      // Advance through stages in order
      const stages: CommitmentStage[] = ['processed', 'confirmed', 'finalized'];
      for (const stage of stages) {
        if (
          this.stageReached(confirmationStatus as CommitmentStage, stage) &&
          !this.stageReached(entry.lifecycle.currentStage, stage)
        ) {
          this.advanceStage(signature, stage, slot);
        }
      }
    } catch (error: unknown) {
      // Network hiccups shouldn't kill the polling loop
      const msg = error instanceof Error ? error.message : String(error);
      logger.debug('Poll error (will retry)', { signature, error: msg });
    }
  }

  // -----------------------------------------------------------------------
  // Stage management
  // -----------------------------------------------------------------------

  /**
   * Record a new lifecycle stage and emit the corresponding event.
   *
   * Computes both observation-based and slot-based latency:
   *  - `deltaFromPreviousMs` = wall-clock time since previous stage was recorded
   *    (may be 0 if stages are discovered in the same poll cycle)
   *  - `slotDeltaEstimateMs` = (current_slot - previous_slot) × 400ms
   *    (more accurate on-chain timing estimate)
   */
  private advanceStage(
    signature: string,
    stage: CommitmentStage,
    slot: number,
  ): void {
    const entry = this.tracked.get(signature);
    if (!entry) return;

    const now = new Date();
    const prevStage = entry.lifecycle.stages[entry.lifecycle.stages.length - 1];
    const deltaFromPreviousMs = prevStage
      ? now.getTime() - new Date(prevStage.timestamp).getTime()
      : undefined;

    // Slot-based latency estimate: more accurate than wall-clock when
    // multiple stages are discovered in the same poll tick
    const AVERAGE_SLOT_TIME_MS = 400;
    const slotDeltaEstimateMs = prevStage
      ? Math.max(0, (slot - prevStage.slot)) * AVERAGE_SLOT_TIME_MS
      : undefined;

    const newStage: LifecycleStage = {
      stage,
      timestamp: now.toISOString(),
      slot,
      deltaFromPreviousMs,
      slotDeltaEstimateMs,
    };

    entry.lifecycle.stages.push(newStage);
    entry.lifecycle.currentStage = stage;

    // Log both observation and slot-based deltas
    logger.info(`Stage transition → ${stage}`, {
      signature,
      slot,
      observedDeltaMs: deltaFromPreviousMs,
      slotDeltaEstimateMs,
    });

    this.emit(`tx:${stage}`, entry.lifecycle);

    // Resolve any matching waiters
    this.resolveWaiters(entry, stage);

    // If finalized, mark complete and clean up timers
    if (stage === 'finalized') {
      entry.lifecycle.isComplete = true;
      clearInterval(entry.intervalId);
      clearTimeout(entry.timeoutId);
      logger.info('Transaction finalized — tracking complete', { signature });
    }
  }

  // -----------------------------------------------------------------------
  // Failure handlers
  // -----------------------------------------------------------------------

  /**
   * Handle a blockhash-expired condition for a transaction that has not yet
   * reached `processed`.
   */
  private handleBlockhashExpired(
    signature: string,
    currentBlockHeight: number,
  ): void {
    const entry = this.tracked.get(signature);
    if (!entry) return;

    entry.lifecycle.isComplete = true;
    clearInterval(entry.intervalId);
    clearTimeout(entry.timeoutId);

    const failure: FailureInfo = {
      category: 'BLOCKHASH_EXPIRED',
      rawError: `TransactionExpiredBlockheightExceeded: Block height ${currentBlockHeight} exceeds lastValidBlockHeight ${entry.lifecycle.bundle.lastValidBlockHeight}`,
      details: 'Blockhash expired before the transaction was processed.',
      is_retryable: true,
      suggested_wait_slots: 0,
      retryCount: 0,
    };

    logger.warn('Blockhash expired', { signature, currentBlockHeight });
    this.emit('tx:failed', entry.lifecycle, failure);
    this.rejectWaiters(entry, new Error(`TransactionExpiredBlockheightExceeded: blockhash expired at block height ${currentBlockHeight}`));
  }

  /**
   * Handle an on-chain execution error returned by `getSignatureStatuses`.
   */
  private handleOnChainError(signature: string, err: unknown): void {
    const entry = this.tracked.get(signature);
    if (!entry) return;

    entry.lifecycle.isComplete = true;
    clearInterval(entry.intervalId);
    clearTimeout(entry.timeoutId);

    const rawError = typeof err === 'object' ? JSON.stringify(err) : String(err);

    const failure: FailureInfo = {
      category: 'UNKNOWN',
      rawError,
      details: 'On-chain transaction error reported by getSignatureStatuses.',
      is_retryable: false,
      suggested_wait_slots: 0,
      retryCount: 0,
    };

    logger.error('On-chain error', { signature, error: rawError });
    this.emit('tx:failed', entry.lifecycle, failure);
    this.rejectWaiters(entry, new Error(`On-chain error: ${rawError}`));
  }

  /**
   * Handle the 90-second timeout for a transaction that has not finalized.
   */
  private handleTimeout(signature: string): void {
    const entry = this.tracked.get(signature);
    if (!entry || entry.lifecycle.isComplete) return;

    entry.lifecycle.isComplete = true;
    clearInterval(entry.intervalId);

    const failure: FailureInfo = {
      category: 'TIMEOUT',
      rawError: `Transaction timed out: did not finalize within ${TIMEOUT_MS / 1000}s`,
      details: `Timed out at stage "${entry.lifecycle.currentStage}".`,
      is_retryable: true,
      suggested_wait_slots: 1,
      retryCount: 0,
    };

    logger.warn('Transaction timed out', {
      signature,
      currentStage: entry.lifecycle.currentStage,
    });

    this.emit('tx:failed', entry.lifecycle, failure);
    this.rejectWaiters(entry, new Error(`Transaction timed out at stage "${entry.lifecycle.currentStage}" after ${TIMEOUT_MS / 1000}s`));
  }

  // -----------------------------------------------------------------------
  // Waiter management
  // -----------------------------------------------------------------------

  /**
   * Resolve any waiters whose target commitment has been met.
   */
  private resolveWaiters(entry: TrackedEntry, reachedStage: CommitmentStage): void {
    const remaining: TrackedEntry['waiters'] = [];

    for (const waiter of entry.waiters) {
      if (this.stageReached(reachedStage, waiter.target)) {
        waiter.resolve(entry.lifecycle);
      } else {
        remaining.push(waiter);
      }
    }

    entry.waiters = remaining;
  }

  /**
   * Reject all outstanding waiters (e.g. on failure or timeout).
   */
  private rejectWaiters(entry: TrackedEntry, error: Error): void {
    for (const waiter of entry.waiters) {
      waiter.reject(error);
    }
    entry.waiters = [];
  }

  // -----------------------------------------------------------------------
  // Utility
  // -----------------------------------------------------------------------

  /** Ordered commitment-stage index for comparison */
  private static readonly STAGE_ORDER: Record<CommitmentStage, number> = {
    submitted: 0,
    processed: 1,
    confirmed: 2,
    finalized: 3,
  };

  /**
   * Return `true` if `currentStage` is at or past `targetStage`.
   */
  private stageReached(
    currentStage: CommitmentStage,
    targetStage: CommitmentStage,
  ): boolean {
    return (
      LifecycleTracker.STAGE_ORDER[currentStage] >=
      LifecycleTracker.STAGE_ORDER[targetStage]
    );
  }
}
