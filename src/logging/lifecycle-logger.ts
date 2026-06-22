/**
 * Lifecycle Logger — writes structured lifecycle logs for all bundle submissions.
 * Produces both machine-readable JSON and human-readable summaries.
 */

import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import winston from 'winston';
import type {
  LifecycleLogEntry,
  TransactionLifecycle,
  BundleSubmission,
  FailureInfo,
  AgentDecision,
  NetworkConditions,
} from '../types.js';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) => `${timestamp} [LifecycleLogger] ${level}: ${message}`)
  ),
  transports: [new winston.transports.Console()],
});

export class LifecycleLogger {
  private entries: LifecycleLogEntry[] = [];
  private readonly logDir: string;
  private readonly jsonPath: string;
  private readonly summaryPath: string;

  constructor(logDir: string = './logs') {
    this.logDir = logDir;
    this.jsonPath = join(logDir, 'lifecycle.json');
    this.summaryPath = join(logDir, 'lifecycle-summary.txt');

    // Ensure the log directory exists
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true });
      logger.info(`Created log directory: ${logDir}`);
    }
  }

  /**
   * Record a completed transaction lifecycle as a log entry.
   */
  recordEntry(
    lifecycle: TransactionLifecycle,
    failure?: FailureInfo,
    aiDecisions: AgentDecision[] = [],
    networkConditions?: NetworkConditions,
  ): LifecycleLogEntry {
    const bundle = lifecycle.bundle;
    const stages = lifecycle.stages;

    // Find each stage
    const submitted = stages.find((s) => s.stage === 'submitted');
    const processed = stages.find((s) => s.stage === 'processed');
    const confirmed = stages.find((s) => s.stage === 'confirmed');
    const finalized = stages.find((s) => s.stage === 'finalized');

    // Prefer slot-based latency estimates over observation time.
    // Observation time can show 0ms when multiple stages are discovered
    // in the same poll cycle. Slot-based timing is more accurate.
    const getLatency = (
      fromStage: typeof submitted,
      toStage: typeof submitted,
    ): number | undefined => {
      if (!fromStage || !toStage) return undefined;
      // Use slot-based estimate if available on the "to" stage
      if (toStage.slotDeltaEstimateMs !== undefined && toStage.slotDeltaEstimateMs > 0) {
        return toStage.slotDeltaEstimateMs;
      }
      // Fall back to observation time
      const fromTime = new Date(fromStage.timestamp).getTime();
      const toTime = new Date(toStage.timestamp).getTime();
      const observedDelta = toTime - fromTime;
      // If observation delta is 0 but slots differ, compute from slots
      if (observedDelta === 0 && toStage.slot > fromStage.slot) {
        return (toStage.slot - fromStage.slot) * 400; // avg 400ms per slot
      }
      return observedDelta > 0 ? observedDelta : undefined;
    };

    const s2p = getLatency(submitted, processed);
    const p2c = getLatency(processed, confirmed);
    const c2f = getLatency(confirmed, finalized);

    // Total latency: sum of stages or observation-based end-to-end
    const lastStage = finalized || confirmed || processed;
    const totalLatency = (() => {
      if (s2p !== undefined || p2c !== undefined || c2f !== undefined) {
        return (s2p || 0) + (p2c || 0) + (c2f || 0);
      }
      if (submitted && lastStage) {
        const start = new Date(submitted.timestamp).getTime();
        const end = new Date(lastStage.timestamp).getTime();
        return end - start > 0 ? end - start : undefined;
      }
      return undefined;
    })();

    const entry: LifecycleLogEntry = {
      bundleId: bundle.bundleId,
      transactionSignature: lifecycle.signature,
      tipAmountLamports: bundle.tipAmountLamports,
      tipAccount: bundle.tipAccount,
      blockhash: bundle.blockhash,

      submittedAt: submitted?.timestamp || bundle.submittedAt,
      submittedSlot: submitted?.slot || bundle.submissionSlot,

      processedAt: processed?.timestamp,
      processedSlot: processed?.slot,

      confirmedAt: confirmed?.timestamp,
      confirmedSlot: confirmed?.slot,

      finalizedAt: finalized?.timestamp,
      finalizedSlot: finalized?.slot,

      latencySubmittedToProcessedMs: s2p,
      latencyProcessedToConfirmedMs: p2c,
      latencyConfirmedToFinalizedMs: c2f,
      latencyTotalMs: totalLatency,

      status: failure ? 'failed' : 'success',
      failureClassification: failure?.category,
      failureDetails: failure?.details,

      aiDecisions,
      retryCount: failure?.retryCount || 0,

      networkContext: {
        skipRate: networkConditions?.skipRate || 0,
        avgFeeMicrolamports: networkConditions?.avgPriorityFee || 0,
        clusterSlot: networkConditions?.currentSlot || 0,
      },

      faultInjected: bundle.faultInjected,
      faultType: bundle.faultType,
    };

    this.entries.push(entry);
    this.flush();

    logger.info(
      `Recorded lifecycle entry: ${entry.transactionSignature.slice(0, 16)}... ` +
        `status=${entry.status} latency=${entry.latencyTotalMs || 'N/A'}ms`
    );

    return entry;
  }

  /**
   * Write all entries to disk.
   */
  flush(): void {
    // Write JSON log
    writeFileSync(this.jsonPath, JSON.stringify(this.entries, null, 2), 'utf-8');

    // Write human-readable summary
    const summary = this.generateSummary();
    writeFileSync(this.summaryPath, summary, 'utf-8');
  }

  /**
   * Generate a human-readable summary of all lifecycle entries.
   */
  private generateSummary(): string {
    const lines: string[] = [];
    lines.push('═══════════════════════════════════════════════════════════════');
    lines.push('  MADDA-TRACK — LIFECYCLE SUMMARY');
    lines.push('═══════════════════════════════════════════════════════════════');
    lines.push(`  Generated: ${new Date().toISOString()}`);
    lines.push(`  Total Submissions: ${this.entries.length}`);
    lines.push('');

    // Aggregate stats
    const successful = this.entries.filter((e) => e.status === 'success');
    const failed = this.entries.filter((e) => e.status === 'failed');
    const faultInjected = this.entries.filter((e) => e.faultInjected);

    lines.push('  ── AGGREGATE STATISTICS ──');
    lines.push(`  Successful: ${successful.length}/${this.entries.length}`);
    lines.push(`  Failed:     ${failed.length}/${this.entries.length}`);
    lines.push(`  Fault-Injected: ${faultInjected.length}`);
    lines.push('');

    // Latency stats for successful transactions (using slot-based estimates)
    if (successful.length > 0) {
      const s2p = successful.map((e) => e.latencySubmittedToProcessedMs).filter(Boolean) as number[];
      const p2c = successful.map((e) => e.latencyProcessedToConfirmedMs).filter(Boolean) as number[];
      const c2f = successful.map((e) => e.latencyConfirmedToFinalizedMs).filter(Boolean) as number[];
      const total = successful.map((e) => e.latencyTotalMs).filter(Boolean) as number[];

      const avg = (arr: number[]) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
      const min = (arr: number[]) => arr.length ? Math.min(...arr) : 0;
      const max = (arr: number[]) => arr.length ? Math.max(...arr) : 0;

      lines.push('  ── LATENCY (slot-based estimates) ──');
      lines.push(`  Submitted → Processed:  avg=${avg(s2p)}ms  min=${min(s2p)}ms  max=${max(s2p)}ms`);
      lines.push(`  Processed → Confirmed:  avg=${avg(p2c)}ms  min=${min(p2c)}ms  max=${max(p2c)}ms`);
      lines.push(`  Confirmed → Finalized:  avg=${avg(c2f)}ms  min=${min(c2f)}ms  max=${max(c2f)}ms`);
      lines.push(`  Total:                  avg=${avg(total)}ms  min=${min(total)}ms  max=${max(total)}ms`);
      lines.push('');
    }

    // Failure breakdown
    if (failed.length > 0) {
      lines.push('  ── FAILURE BREAKDOWN ──');
      const failureCounts: Record<string, number> = {};
      for (const entry of failed) {
        const cat = entry.failureClassification || 'UNKNOWN';
        failureCounts[cat] = (failureCounts[cat] || 0) + 1;
      }
      for (const [category, count] of Object.entries(failureCounts)) {
        lines.push(`  ${category}: ${count}`);
      }
      lines.push('');
    }

    // Individual entries
    lines.push('  ── INDIVIDUAL SUBMISSIONS ──');
    lines.push('');

    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      lines.push(`  ┌─ Submission #${i + 1} ${e.faultInjected ? '⚠️  [FAULT INJECTED: ' + e.faultType + ']' : ''}`);
      lines.push(`  │  Bundle ID:    ${e.bundleId}`);
      lines.push(`  │  Signature:    ${e.transactionSignature}`);
      lines.push(`  │  Status:       ${e.status.toUpperCase()}`);
      lines.push(`  │  Tip:          ${e.tipAmountLamports} lamports`);
      lines.push(`  │  Blockhash:    ${e.blockhash.slice(0, 20)}...`);
      lines.push(`  │`);
      lines.push(`  │  Lifecycle:`);
      lines.push(`  │    Submitted:  slot ${e.submittedSlot}  at ${e.submittedAt}`);
      if (e.processedAt) {
        lines.push(`  │    Processed:  slot ${e.processedSlot}  at ${e.processedAt}  (+${e.latencySubmittedToProcessedMs ?? '?'}ms)`);
      }
      if (e.confirmedAt) {
        lines.push(`  │    Confirmed:  slot ${e.confirmedSlot}  at ${e.confirmedAt}  (+${e.latencyProcessedToConfirmedMs ?? '?'}ms from processed)`);
      }
      if (e.finalizedAt) {
        lines.push(`  │    Finalized:  slot ${e.finalizedSlot}  at ${e.finalizedAt}  (+${e.latencyConfirmedToFinalizedMs ?? '?'}ms from confirmed)`);
      }
      if (e.status === 'failed') {
        lines.push(`  │`);
        lines.push(`  │  Failure: ${e.failureClassification}`);
        lines.push(`  │  Details: ${e.failureDetails}`);
      }
      if (e.aiDecisions.length > 0) {
        lines.push(`  │`);
        lines.push(`  │  AI Decisions (${e.aiDecisions.length}):`);
        for (const d of e.aiDecisions) {
          lines.push(`  │    [${d.timestamp}] ${d.action} (confidence: ${d.confidence})`);
          lines.push(`  │    Reasoning: ${d.reasoning.slice(0, 200)}${d.reasoning.length > 200 ? '...' : ''}`);
        }
      }
      lines.push(`  │  Network: slot=${e.networkContext.clusterSlot} skipRate=${e.networkContext.skipRate.toFixed(3)} avgFee=${e.networkContext.avgFeeMicrolamports}μl`);
      lines.push(`  └──────────────────────────────────────────────────`);
      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * Get all recorded entries.
   */
  getEntries(): LifecycleLogEntry[] {
    return [...this.entries];
  }

  /**
   * Load existing entries from the JSON log file (for resume).
   */
  loadExisting(): void {
    if (existsSync(this.jsonPath)) {
      try {
        const data = readFileSync(this.jsonPath, 'utf-8');
        this.entries = JSON.parse(data);
        logger.info(`Loaded ${this.entries.length} existing lifecycle entries`);
      } catch (e) {
        logger.warn(`Failed to load existing log: ${e}`);
      }
    }
  }
}
