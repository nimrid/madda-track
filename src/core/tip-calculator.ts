/**
 * TipCalculator — Dynamically calculates Jito tip amounts based on real
 * network data.
 *
 * Instead of using hardcoded tip values, this class observes recent on-chain
 * prioritization fees and computes percentile-based recommendations that
 * adapt to current network congestion.
 *
 * The tip is further adjusted by two live signals:
 *   1. **Skip rate** — higher skip rates suggest the network is under stress,
 *      warranting a higher tip to improve landing probability.
 *   2. **Landing rate** — if recent bundles have been failing to land, the
 *      calculator increases the tip to compensate.
 *
 * @module core/tip-calculator
 */

import { Connection } from '@solana/web3.js';
import winston from 'winston';
import type { TipRecommendation, NetworkConditions } from '../types.js';
import type { SlotMonitor } from './slot-monitor.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum number of fee data points kept in the rolling window. */
const FEE_WINDOW_SIZE = 50;

/** Minimum tip amounts (in lamports) per urgency level — DEVNET. */
const MIN_TIP_DEVNET: Record<'low' | 'medium' | 'high', number> = {
  low: 5_000,
  medium: 10_000,
  high: 25_000,
};

/**
 * Minimum tip amounts (in lamports) per urgency level — MAINNET.
 * Mainnet Jito validators require higher tips to include bundles.
 * These values are competitive enough to land simple memo bundles.
 */
const MIN_TIP_MAINNET: Record<'low' | 'medium' | 'high', number> = {
  low: 2_000_000,
  medium: 2_500_000,
  high: 3_000_000,
};

/** Target percentile per urgency level. */
const URGENCY_PERCENTILE: Record<'low' | 'medium' | 'high', number> = {
  low: 0.25,
  medium: 0.5,
  high: 0.75,
};

/** Human-readable label per urgency level. */
const PERCENTILE_LABEL: Record<'low' | 'medium' | 'high', string> = {
  low: 'p25',
  medium: 'p50',
  high: 'p75',
};

/**
 * Skip-rate thresholds and corresponding multipliers.
 *
 * When the network skip rate exceeds a threshold the tip is scaled up to
 * compensate for the increased probability of the slot being skipped.
 */
const SKIP_RATE_ADJUSTMENTS: { threshold: number; multiplier: number }[] = [
  { threshold: 0.20, multiplier: 1.5 },
  { threshold: 0.10, multiplier: 1.25 },
  { threshold: 0.05, multiplier: 1.1 },
];

/**
 * Landing-rate thresholds and corresponding multipliers.
 *
 * A lower landing rate drives the tip higher.
 */
const LANDING_RATE_ADJUSTMENTS: { belowThreshold: number; multiplier: number }[] = [
  { belowThreshold: 0.30, multiplier: 2.0 },
  { belowThreshold: 0.50, multiplier: 1.5 },
  { belowThreshold: 0.70, multiplier: 1.2 },
];

// ---------------------------------------------------------------------------
// TipCalculator
// ---------------------------------------------------------------------------

export class TipCalculator {
  // ---- dependencies -------------------------------------------------------
  private readonly connection: Connection;
  private readonly slotMonitor: SlotMonitor;
  private readonly network: 'devnet' | 'mainnet-beta';
  private readonly logger: winston.Logger;

  // ---- state --------------------------------------------------------------

  /**
   * Rolling window of observed prioritization fees (in micro-lamports per CU).
   * Each entry is a single fee value from a recent slot.
   */
  private readonly feeWindow: number[] = [];

  /**
   * Externally-reported landing rate for recent bundles (0–1).
   * Defaults to 1.0 (100 %) until actual data flows in.
   */
  private landingRate = 1.0;

  /**
   * Create a new TipCalculator.
   *
   * @param connection  - Solana JSON-RPC connection.
   * @param slotMonitor - A running {@link SlotMonitor} used for network
   *                      condition queries (skip rate, priority fees).
   */
  constructor(connection: Connection, slotMonitor: SlotMonitor, network: 'devnet' | 'mainnet-beta' = 'devnet') {
    this.connection = connection;
    this.slotMonitor = slotMonitor;
    this.network = network;

    this.logger = winston.createLogger({
      level: 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const extra = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `${timestamp} [TipCalculator] ${level}: ${message}${extra}`;
        }),
      ),
      transports: [new winston.transports.Console()],
    });

    const tipTable = this.network === 'mainnet-beta' ? MIN_TIP_MAINNET : MIN_TIP_DEVNET;
    this.logger.info(`TipCalculator initialised for ${this.network}`, {
      minLow: tipTable.low,
      minMedium: tipTable.medium,
      minHigh: tipTable.high,
    });
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /**
   * Calculate a tip recommendation for the given urgency level.
   *
   * The base tip is derived from the percentile of recent on-chain fees
   * matching the urgency level, then adjusted for skip rate and landing rate.
   *
   * @param urgency - Desired urgency: `'low'`, `'medium'`, or `'high'`.
   * @returns A {@link TipRecommendation} containing the amount in lamports,
   *          the reasoning, and a snapshot of network conditions.
   */
  async calculateTip(urgency: 'low' | 'medium' | 'high'): Promise<TipRecommendation> {
    // Ensure we have fresh fee data.
    await this.refreshFeeData();

    const networkConditions = await this.slotMonitor.getNetworkConditions();
    const reasons: string[] = [];

    // ----- 1. Base tip from percentile of observed fees --------------------
    const pctLabel = PERCENTILE_LABEL[urgency];
    const pctValue = URGENCY_PERCENTILE[urgency];
    const baseTip = this.computePercentile(pctValue);
    reasons.push(
      `Base tip from ${pctLabel} of recent fees: ${baseTip} lamports`,
    );

    // ----- 2. Enforce minimum (network-aware) ------------------------------
    const minTips = this.network === 'mainnet-beta' ? MIN_TIP_MAINNET : MIN_TIP_DEVNET;
    let tip = Math.max(baseTip, minTips[urgency]);
    if (baseTip < minTips[urgency]) {
      reasons.push(
        `Applied ${this.network} minimum floor of ${minTips[urgency]} lamports for '${urgency}' urgency`,
      );
    }

    // ----- 3. Adjust for skip rate -----------------------------------------
    const skipRate = networkConditions.skipRate;
    const skipAdj = SKIP_RATE_ADJUSTMENTS.find((a) => skipRate >= a.threshold);
    if (skipAdj) {
      tip = Math.round(tip * skipAdj.multiplier);
      reasons.push(
        `Skip rate ${(skipRate * 100).toFixed(1)}% ≥ ${(skipAdj.threshold * 100).toFixed(0)}% → ×${skipAdj.multiplier} multiplier`,
      );
    }

    // ----- 4. Adjust for landing rate --------------------------------------
    const landAdj = LANDING_RATE_ADJUSTMENTS.find(
      (a) => this.landingRate < a.belowThreshold,
    );
    if (landAdj) {
      tip = Math.round(tip * landAdj.multiplier);
      reasons.push(
        `Landing rate ${(this.landingRate * 100).toFixed(1)}% < ${(landAdj.belowThreshold * 100).toFixed(0)}% → ×${landAdj.multiplier} multiplier`,
      );
    }

    // ----- 5. Enforce hard cap (network-aware) -----------------------------
    const MAX_TIP = this.network === 'mainnet-beta' ? 10_000_000 : 100_000;
    if (tip > MAX_TIP) {
      reasons.push(
        `Hard cap applied: ${tip} → ${MAX_TIP} lamports (${this.network} max)`,
      );
      tip = MAX_TIP;
    }

    const recommendation: TipRecommendation = {
      amount: tip,
      urgency,
      percentile: pctLabel,
      networkConditions,
      reasoning: reasons.join('; '),
    };

    this.logger.info('Tip calculated', {
      urgency,
      amount: tip,
      feeWindowSize: this.feeWindow.length,
      skipRate,
      landingRate: this.landingRate,
    });

    return recommendation;
  }

  /**
   * Update the externally-observed landing rate.
   *
   * Call this method whenever you have fresh bundle/transaction landing
   * statistics so the calculator can adjust tips accordingly.
   *
   * @param rate - Landing rate as a fraction (0–1). `1.0` = 100 % landing.
   */
  updateLandingRate(rate: number): void {
    this.landingRate = Math.max(0, Math.min(1, rate));
    this.logger.debug('Landing rate updated', { landingRate: this.landingRate });
  }

  /**
   * Fetch the latest prioritization fees from the cluster and append them
   * to the rolling window.
   *
   * This is called automatically by {@link calculateTip}, but can also be
   * invoked manually to pre-warm the fee window.
   */
  async refreshFeeData(): Promise<void> {
    try {
      const feeEntries = await this.connection.getRecentPrioritizationFees();

      if (feeEntries.length === 0) {
        this.logger.debug('No recent prioritization fees returned');
        return;
      }

      for (const entry of feeEntries) {
        this.feeWindow.push(entry.prioritizationFee);
      }

      // Trim to rolling window size.
      while (this.feeWindow.length > FEE_WINDOW_SIZE) {
        this.feeWindow.shift();
      }

      this.logger.debug('Fee window refreshed', {
        newEntries: feeEntries.length,
        windowSize: this.feeWindow.length,
      });
    } catch (err) {
      this.logger.warn('Failed to refresh fee data', {
        error: (err as Error).message,
      });
    }
  }

  // =========================================================================
  // Internal helpers
  // =========================================================================

  /**
   * Compute a percentile from the current fee window.
   *
   * Uses nearest-rank interpolation on a sorted copy of the data.  If the
   * window is empty, returns 0.
   *
   * @param p - Percentile as a fraction (0–1).
   * @returns Fee value at the requested percentile.
   */
  private computePercentile(p: number): number {
    if (this.feeWindow.length === 0) return 0;

    const sorted = [...this.feeWindow].sort((a, b) => a - b);
    const idx = Math.max(0, Math.ceil(p * sorted.length) - 1);
    return sorted[idx];
  }
}
