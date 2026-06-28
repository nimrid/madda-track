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

export type FaultType =
  | 'stale_blockhash'
  | 'low_tip'
  | 'invalid_tip_account'
  | 'low_compute_limit'
  | 'missing_tip_tx'
  | 'account_lock_conflict'
  | 'blockhash_not_found';

export interface FaultCheckResult {
  inject: boolean;
  faultType?: FaultType;
}

const MIN_SUBMISSIONS_FOR_FAULTS = 7;
const LOW_TIP_LAMPORTS = 1_000;

export class FaultInjector {
  private readonly logger: winston.Logger;
  private disabled = false;

  constructor() {
    this.logger = winston.createLogger({
      level: 'debug',
      format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
      defaultMeta: { component: 'FaultInjector' },
      transports: [new winston.transports.Console()],
    });
    this.logger.info('FaultInjector initialised — fault injection is ACTIVE');
  }

  disable(): void {
    this.disabled = true;
    this.logger.info('FaultInjector DISABLED — no faults will be injected');
  }

  shouldInjectFault(submissionIndex: number, totalSubmissions: number): FaultCheckResult {
    if (this.disabled || totalSubmissions < MIN_SUBMISSIONS_FOR_FAULTS) {
      return { inject: false };
    }

    // Distribute the 7 faults across the last 7 submissions
    const faults: FaultType[] = [
      'account_lock_conflict',
      'blockhash_not_found',
      'invalid_tip_account',
      'missing_tip_tx',
      'low_compute_limit',
      'stale_blockhash',
      'low_tip',
    ];

    const faultStartIndex = totalSubmissions - faults.length;
    if (submissionIndex >= faultStartIndex && submissionIndex < totalSubmissions) {
      const faultType = faults[submissionIndex - faultStartIndex];
      this.logger.warn(
        `🔧 FAULT INJECTION: ${faultType} on submission ${submissionIndex + 1}/${totalSubmissions}`,
        { submissionIndex, faultType }
      );
      return { inject: true, faultType };
    }

    return { inject: false };
  }

  getFaultDescription(faultType: FaultType): string {
    switch (faultType) {
      case 'stale_blockhash':
        return 'Stale Blockhash Injection — The transaction will be submitted with an expired blockhash, causing the cluster to reject it with BLOCKHASH_EXPIRED.';
      case 'low_tip':
        return `Low Tip Injection — The Jito tip is set to only ${LOW_TIP_LAMPORTS.toLocaleString()} lamports, causing FEE_TOO_LOW during congestion.`;
      case 'invalid_tip_account':
        return 'Invalid Tip Account Injection — Tipping a random pubkey instead of a whitelisted Jito account. Jito relayer should reject the bundle.';
      case 'low_compute_limit':
        return 'Low Compute Limit Injection — Sets ComputeUnitLimit to 50, causing the transaction simulation to fail.';
      case 'missing_tip_tx':
        return 'Missing Tip Tx Injection — Submits the bundle with only the payload transaction, omitting the tip transaction entirely.';
      case 'account_lock_conflict':
        return 'Account Lock Conflict Injection — Simulates a transaction trying to write-lock an account already heavily contended.';
      case 'blockhash_not_found':
        return 'Blockhash Not Found Injection — Submits a completely fabricated blockhash so the cluster cannot find it in its recent history.';
      default:
        const _exhaustive: never = faultType;
        return `Unknown fault type: ${_exhaustive}`;
    }
  }

  getLowTipAmount(): number {
    return LOW_TIP_LAMPORTS;
  }
}
