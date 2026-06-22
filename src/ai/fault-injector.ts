/**
 * FaultInjector — Deliberately creates failure scenarios for the AI agent
 * to handle, enabling testing of the autonomous retry and reasoning logic.
 *
 * Two fault types are supported:
 *  1. **Stale Blockhash** — Signals the BundleFactory to use an expired
 *     blockhash so the transaction fails with `BLOCKHASH_EXPIRED`.
 *  2. **Low Tip** — Forces a minimal tip (1 000 lamports) that is unlikely
 *     to land during congestion, triggering `FEE_TOO_LOW`.
 *
 * Fault injection is deterministic: given N total submissions the last two
 * (indices N-2 and N-1) are faulted, with the second-to-last receiving a
 * stale blockhash and the last receiving a low tip.
 *
 * @module ai/fault-injector
 */

import winston from 'winston';

// ============================================================================
// Types
// ============================================================================

/** The two supported fault injection types. */
export type FaultType = 'stale_blockhash' | 'low_tip';

/** Result of a fault injection check. */
export interface FaultCheckResult {
  /** Whether a fault should be injected for this submission. */
  inject: boolean;
  /** The type of fault to inject, if any. */
  faultType?: FaultType;
}

// ============================================================================
// Constants
// ============================================================================

/** Minimum number of total submissions before faults are injected. */
const MIN_SUBMISSIONS_FOR_FAULTS = 2;

/** The artificially low tip amount used for low-tip fault injection. */
const LOW_TIP_LAMPORTS = 1_000;

// ============================================================================
// FaultInjector
// ============================================================================

/**
 * Injects deliberate faults into transaction submissions so the AI agent
 * can demonstrate its failure-analysis and retry capabilities.
 *
 * Usage is transparent — every injection is clearly logged.
 *
 * @example
 * ```ts
 * const injector = new FaultInjector();
 * const total = 10;
 * for (let i = 0; i < total; i++) {
 *   const { inject, faultType } = injector.shouldInjectFault(i, total);
 *   if (inject) console.log(`Injecting ${faultType} on submission ${i}`);
 * }
 * ```
 */
export class FaultInjector {
  private readonly logger: winston.Logger;
  private disabled = false;

  constructor() {
    this.logger = winston.createLogger({
      level: 'debug',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json(),
      ),
      defaultMeta: { component: 'FaultInjector' },
      transports: [new winston.transports.Console()],
    });

    this.logger.info('FaultInjector initialised — fault injection is ACTIVE');
  }

  /**
   * Disable fault injection entirely. Used by `runSingle()` for mainnet safety.
   */
  disable(): void {
    this.disabled = true;
    this.logger.info('FaultInjector DISABLED — no faults will be injected');
  }

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  /**
   * Determine whether a fault should be injected for a given submission.
   *
   * Injection strategy:
   *  - Given `totalSubmissions` N (must be ≥ {@link MIN_SUBMISSIONS_FOR_FAULTS}):
   *    - Submission at index **N − 2** → `stale_blockhash`
   *    - Submission at index **N − 1** → `low_tip`
   *  - All other submissions proceed without fault injection.
   *
   * @param submissionIndex   - Zero-based index of the current submission.
   * @param totalSubmissions  - Total number of submissions planned in this run.
   * @returns A {@link FaultCheckResult} indicating whether and what to inject.
   */
  shouldInjectFault(
    submissionIndex: number,
    totalSubmissions: number,
  ): FaultCheckResult {
    // Guard: explicitly disabled (single-shot / mainnet mode)
    if (this.disabled) {
      return { inject: false };
    }

    // Guard: not enough submissions to inject faults
    if (totalSubmissions < MIN_SUBMISSIONS_FOR_FAULTS) {
      this.logger.debug('Too few submissions for fault injection', {
        totalSubmissions,
        minRequired: MIN_SUBMISSIONS_FOR_FAULTS,
      });
      return { inject: false };
    }

    const staleBlockhashIndex = totalSubmissions - 2;
    const lowTipIndex = totalSubmissions - 1;

    if (submissionIndex === staleBlockhashIndex) {
      this.logger.warn(
        `🔧 FAULT INJECTION: Stale blockhash on submission ${submissionIndex + 1}/${totalSubmissions}`,
        { submissionIndex, faultType: 'stale_blockhash' },
      );
      return { inject: true, faultType: 'stale_blockhash' };
    }

    if (submissionIndex === lowTipIndex) {
      this.logger.warn(
        `🔧 FAULT INJECTION: Low tip (${LOW_TIP_LAMPORTS} lamports) on submission ${submissionIndex + 1}/${totalSubmissions}`,
        { submissionIndex, faultType: 'low_tip', tipLamports: LOW_TIP_LAMPORTS },
      );
      return { inject: true, faultType: 'low_tip' };
    }

    this.logger.debug('No fault injection for this submission', {
      submissionIndex,
      totalSubmissions,
    });

    return { inject: false };
  }

  /**
   * Get a human-readable description of a fault type, useful for logging
   * and operator dashboards.
   *
   * @param faultType - The fault type to describe.
   * @returns A descriptive string explaining the fault and expected behaviour.
   */
  getFaultDescription(faultType: FaultType): string {
    switch (faultType) {
      case 'stale_blockhash':
        return (
          'Stale Blockhash Injection — The transaction will be submitted with an ' +
          'expired blockhash, causing the cluster to reject it with BLOCKHASH_EXPIRED. ' +
          'The AI agent must detect this, reason about the expiry, fetch a fresh ' +
          'blockhash, re-sign, and resubmit the transaction.'
        );

      case 'low_tip':
        return (
          `Low Tip Injection — The Jito tip is set to only ${LOW_TIP_LAMPORTS.toLocaleString()} ` +
          'lamports, far below competitive levels. During any network congestion the ' +
          'bundle will likely be skipped by block builders, resulting in FEE_TOO_LOW. ' +
          'On devnet this is simulated via a timeout. The AI agent must detect the ' +
          'low landing probability, reason about tip economics, and recommend a ' +
          'higher tip amount.'
        );

      default: {
        // Exhaustive check — TypeScript will error if a new FaultType is added
        // without handling it here.
        const _exhaustive: never = faultType;
        return `Unknown fault type: ${_exhaustive}`;
      }
    }
  }

  /**
   * Get the artificially low tip amount used for low-tip fault injection.
   *
   * @returns The low tip amount in lamports.
   */
  getLowTipAmount(): number {
    return LOW_TIP_LAMPORTS;
  }
}
