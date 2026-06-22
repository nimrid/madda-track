/**
 * FailureManager — Classifies transaction and bundle failures into
 * actionable categories.
 *
 * Error classification is the first step in the retry pipeline: once a
 * failure is categorised the AI agent can make an informed decision about
 * whether to retry, adjust parameters, or abort.
 *
 * Classification works by inspecting error messages, error codes, and
 * transaction logs against a prioritised set of pattern rules.  Each rule
 * maps to a {@link FailureCategory} and produces a human-readable detail
 * string for debugging and audit trails.
 *
 * @module core/failure-manager
 */

import winston from 'winston';
import type { FailureCategory, FailureInfo } from '../types.js';

// ---------------------------------------------------------------------------
// Pattern rules
// ---------------------------------------------------------------------------

/**
 * A single classification rule.
 *
 * Rules are evaluated in order; the **first** match wins.  Keep more-specific
 * patterns above generic catch-alls.
 */
interface ClassificationRule {
  /** Category to assign when this rule matches. */
  category: FailureCategory;
  /** Patterns tested against the stringified error message. */
  messagePatterns: RegExp[];
  /** Optional patterns tested against individual transaction log lines. */
  logPatterns?: RegExp[];
  /** Human-readable detail template (the raw error is appended automatically). */
  detailTemplate: string;
  /** Whether this failure type is retryable. */
  is_retryable: boolean;
  /** How many slots to wait before retry (0 = immediately). */
  suggested_wait_slots: number;
}

/**
 * Ordered list of classification rules.
 *
 * ⚠️ Order matters — the first matching rule is used.
 */
const CLASSIFICATION_RULES: readonly ClassificationRule[] = [
  // ---- Blockhash expiry ---------------------------------------------------
  {
    category: 'BLOCKHASH_EXPIRED',
    messagePatterns: [
      /BlockhashNotFound/i,
      /TransactionExpiredBlockheightExceeded/i,
      /blockhash.*not found/i,
      /block height exceeded/i,
      /blockhash expired/i,
      /blockhash.*expired/i,
    ],
    detailTemplate:
      'Transaction blockhash expired before landing. The blockhash should be refreshed and the transaction re-signed.',
    is_retryable: true,
    suggested_wait_slots: 0,
  },

  // ---- Simulation failures ------------------------------------------------
  {
    category: 'SIMULATION_FAILED',
    messagePatterns: [
      /simulation failed/i,
      /SimulationError/i,
      /Transaction simulation failed/i,
      /Transaction precompile verification failure/i,
    ],
    logPatterns: [
      /Program.*failed/i,
      /custom program error/i,
    ],
    detailTemplate:
      'Transaction failed during simulation/preflight check. The transaction instructions are invalid or would fail on-chain.',
    is_retryable: false,
    suggested_wait_slots: 0,
  },

  // ---- Compute budget exceeded --------------------------------------------
  {
    category: 'COMPUTE_EXCEEDED',
    messagePatterns: [
      /ComputationalBudgetExceeded/i,
      /exceeded CU meter/i,
      /compute budget/i,
      /exceeded compute units/i,
    ],
    logPatterns: [
      /exceeded CU meter/i,
      /compute units exceeded/i,
    ],
    detailTemplate:
      'Transaction exceeded its compute unit budget. Consider increasing the CU limit or optimising the program instructions.',
    is_retryable: false,
    suggested_wait_slots: 0,
  },

  // ---- Insufficient funds -------------------------------------------------
  {
    category: 'INSUFFICIENT_FUNDS',
    messagePatterns: [
      /insufficient funds/i,
      /insufficient lamports/i,
      /insufficient funds for fee/i,
      /fee too low/i,
      /Attempt to debit an account but found no record of a prior credit/i,
      /0x1/,  // Custom program error 0x1 is often "insufficient funds"
    ],
    detailTemplate:
      'Account has insufficient SOL/token balance to cover the transaction fees and/or transfers.',
    is_retryable: false,
    suggested_wait_slots: 0,
  },

  // ---- Leader skipped slot ------------------------------------------------
  {
    category: 'LEADER_SKIPPED',
    messagePatterns: [
      /leader skipped/i,
      /slot skipped/i,
      /no leader/i,
    ],
    detailTemplate:
      'The target leader skipped their slot. The bundle was not processed because no block was produced in the target slot window.',
    is_retryable: true,
    suggested_wait_slots: 2,
  },

  // ---- Jito bundle failures -----------------------------------------------
  {
    category: 'BUNDLE_FAILURE',
    messagePatterns: [
      /bundle.*rejected/i,
      /bundle.*dropped/i,
      /bundle.*failed/i,
      /no bundle/i,
      /BundleSimulationFailure/i,
    ],
    detailTemplate:
      'Jito bundle was rejected or dropped. The bundle may need a higher tip or should target a different leader window.',
    is_retryable: true,
    suggested_wait_slots: 2,
  },

  // ---- Network / connection errors ----------------------------------------
  {
    category: 'NETWORK_ERROR',
    messagePatterns: [
      /ECONNREFUSED/i,
      /ECONNRESET/i,
      /ETIMEDOUT/i,
      /ENOTFOUND/i,
      /fetch failed/i,
      /network error/i,
      /socket hang up/i,
      /503/i,
      /502/i,
      /429/i,                // Rate-limited
      /Too Many Requests/i,
    ],
    detailTemplate:
      'A network-level error occurred while communicating with the RPC or block engine. Retrying after a brief delay is usually appropriate.',
    is_retryable: true,
    suggested_wait_slots: 1,
  },

  // ---- Timeout waiting for confirmation -----------------------------------
  {
    category: 'TIMEOUT',
    messagePatterns: [
      /timeout/i,
      /timed out/i,
      /TransactionExpiredTimeoutError/i,
    ],
    detailTemplate:
      'Transaction was not confirmed within the expected timeout window. This may indicate network congestion or an insufficient priority fee.',
    is_retryable: true,
    suggested_wait_slots: 1,
  },
];

/**
 * Number of seconds after which a non-confirming transaction is inferred to
 * have had a fee that was too low.
 */
const FEE_TOO_LOW_TIMEOUT_SECONDS = 60;

// ---------------------------------------------------------------------------
// FailureManager
// ---------------------------------------------------------------------------

export class FailureManager {
  private readonly logger: winston.Logger;

  constructor() {
    this.logger = winston.createLogger({
      level: 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `${timestamp} [FailureManager] ${level}: ${message}${extra}`;
        }),
      ),
      transports: [new winston.transports.Console()],
    });
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /**
   * Classify an error into a {@link FailureCategory}.
   *
   * The method stringifies the error, runs it through the ordered rule list,
   * and optionally inspects transaction logs for additional signals.
   *
   * @param error - The caught error value (may be an `Error`, a string, or
   *                any unknown value).
   * @param logs  - Optional array of transaction log lines from the
   *                Solana runtime.
   * @returns A {@link FailureInfo} object describing the classified failure.
   */
  classifyError(error: unknown, logs?: string[]): FailureInfo {
    const rawMessage = this.extractMessage(error);

    // Walk through rules in priority order.
    for (const rule of CLASSIFICATION_RULES) {
      // Check message patterns.
      const messageMatch = rule.messagePatterns.some((re) => re.test(rawMessage));

      // Check log patterns (if any).
      const logMatch =
        logs &&
        rule.logPatterns &&
        logs.some((line) =>
          rule.logPatterns!.some((re) => re.test(line)),
        );

      if (messageMatch || logMatch) {
        const info: FailureInfo = {
          category: rule.category,
          rawError: rawMessage,
          details: rule.detailTemplate,
          is_retryable: rule.is_retryable,
          suggested_wait_slots: rule.suggested_wait_slots,
          logs,
          retryCount: 0,
        };

        this.logger.info('Error classified', {
          category: rule.category,
          is_retryable: rule.is_retryable,
          rawError: rawMessage.slice(0, 200),
        });

        return info;
      }
    }

    // ---- No rule matched → UNKNOWN ----------------------------------------
    this.logger.warn('Error could not be classified — returning UNKNOWN', {
      rawError: rawMessage.slice(0, 200),
    });

    return {
      category: 'UNKNOWN',
      rawError: rawMessage,
      details: 'The error did not match any known failure pattern.',
      is_retryable: false,
      suggested_wait_slots: 0,
      logs,
      retryCount: 0,
    };
  }

  /**
   * Classify a timeout scenario — when a transaction never received
   * confirmation within the expected window.
   *
   * If the retry count suggests the transaction has been attempted multiple
   * times without landing, we infer the fee was too low (`FEE_TOO_LOW`).
   * Otherwise it is classified as a generic `TIMEOUT`.
   *
   * @param retryCount - How many retries have already been attempted for
   *                     this transaction.
   * @returns A {@link FailureInfo} object.
   */
  classifyTimeout(retryCount: number): FailureInfo {
    // After the first attempt times out we give it the benefit of the doubt
    // (generic TIMEOUT).  On subsequent retries we infer the fee is too low.
    if (retryCount > 0) {
      this.logger.info('Timeout classified as FEE_TOO_LOW after retries', {
        retryCount,
      });

      return {
        category: 'FEE_TOO_LOW',
        rawError: `Transaction did not confirm within ${FEE_TOO_LOW_TIMEOUT_SECONDS}s (retry #${retryCount})`,
        details:
          'Transaction failed to land after multiple attempts. The priority fee / tip is likely too low relative to current network conditions.',
        is_retryable: true,
        suggested_wait_slots: 1,
        retryCount,
      };
    }

    this.logger.info('Timeout classified as TIMEOUT (first attempt)', {
      retryCount,
    });

    return {
      category: 'TIMEOUT',
      rawError: `Transaction did not confirm within ${FEE_TOO_LOW_TIMEOUT_SECONDS}s`,
      details:
        'Transaction was not confirmed within the timeout window. This may be transient or may indicate an insufficient fee.',
      is_retryable: true,
      suggested_wait_slots: 1,
      retryCount,
    };
  }

  /**
   * Produce a summary of failure categories from an array of
   * {@link FailureInfo} records.
   *
   * Useful for telemetry dashboards and aggregate reporting.
   *
   * @param failures - Array of classified failures.
   * @returns A record mapping each observed {@link FailureCategory} to its
   *          occurrence count.
   */
  getFailureSummary(failures: FailureInfo[]): Record<FailureCategory, number> {
    const summary: Record<FailureCategory, number> = {
      BLOCKHASH_EXPIRED: 0,
      FEE_TOO_LOW: 0,
      COMPUTE_EXCEEDED: 0,
      BUNDLE_FAILURE: 0,
      INSUFFICIENT_FUNDS: 0,
      NETWORK_ERROR: 0,
      LEADER_SKIPPED: 0,
      SIMULATION_FAILED: 0,
      TIMEOUT: 0,
      UNKNOWN: 0,
    };

    for (const f of failures) {
      summary[f.category]++;
    }

    return summary;
  }

  // =========================================================================
  // Internal helpers
  // =========================================================================

  /**
   * Safely extract a string message from an unknown error value.
   *
   * Handles `Error` instances, strings, and arbitrary objects.
   */
  private extractMessage(error: unknown): string {
    if (error instanceof Error) {
      // Include the cause chain if present.
      let msg = error.message;
      if (error.cause) {
        msg += ` [cause: ${String(error.cause)}]`;
      }
      // Include the error name for type-specific matching
      if (error.name && error.name !== 'Error') {
        msg = `${error.name}: ${msg}`;
      }
      return msg;
    }
    if (typeof error === 'string') return error;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
}
