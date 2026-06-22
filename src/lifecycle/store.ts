/**
 * SQLite Lifecycle Store — Persistent storage for transaction lifecycle data.
 *
 * Replaces the JSON file-based LifecycleLogger with a proper database that
 * supports fast queries, aggregation, and dashboard integration.
 *
 * Schema:
 * - `bundles` — One row per bundle submission (core lifecycle data)
 * - `ai_decisions` — One row per AI agent decision (linked to bundle)
 *
 * @module lifecycle/store
 */

import Database from 'better-sqlite3';
import { mkdirSync, existsSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import winston from 'winston';
import type {
  LifecycleLogEntry,
  TransactionLifecycle,
  FailureInfo,
  FailureCategory,
  AgentDecision,
  NetworkConditions,
} from '../types.js';

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) =>
      `${timestamp} [LifecycleStore] ${level}: ${message}`
    ),
  ),
  transports: [new winston.transports.Console()],
});

// ---------------------------------------------------------------------------
// SQL Schema
// ---------------------------------------------------------------------------

const CREATE_BUNDLES_TABLE = `
CREATE TABLE IF NOT EXISTS bundles (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id             TEXT    NOT NULL UNIQUE,
  tx_signature          TEXT    NOT NULL,
  tip_lamports          INTEGER NOT NULL,
  tip_account           TEXT    NOT NULL,
  blockhash             TEXT    NOT NULL,

  -- Lifecycle timestamps (ISO 8601)
  submitted_at          TEXT    NOT NULL,
  submitted_slot        INTEGER NOT NULL,
  processed_at          TEXT,
  processed_slot        INTEGER,
  confirmed_at          TEXT,
  confirmed_slot        INTEGER,
  finalized_at          TEXT,
  finalized_slot        INTEGER,

  -- Latencies (ms, slot-based estimates)
  latency_s2p_ms        INTEGER,
  latency_p2c_ms        INTEGER,
  latency_c2f_ms        INTEGER,
  latency_total_ms      INTEGER,

  -- Outcome
  status                TEXT    NOT NULL CHECK(status IN ('success', 'failed', 'pending')),
  failure_category      TEXT,
  failure_details       TEXT,
  retry_count           INTEGER NOT NULL DEFAULT 0,

  -- Network context
  network_skip_rate     REAL,
  network_avg_fee       INTEGER,
  network_slot          INTEGER,

  -- Fault injection
  fault_injected        INTEGER NOT NULL DEFAULT 0,
  fault_type            TEXT,

  -- Metadata
  created_at            TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at            TEXT    NOT NULL DEFAULT (datetime('now'))
);
`;

const CREATE_AI_DECISIONS_TABLE = `
CREATE TABLE IF NOT EXISTS ai_decisions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_id       TEXT    NOT NULL,
  action          TEXT    NOT NULL,
  reasoning       TEXT    NOT NULL,
  confidence      REAL    NOT NULL,
  model           TEXT,
  tokens_used     INTEGER,
  modifications   TEXT,  -- JSON blob
  decided_at      TEXT    NOT NULL,
  FOREIGN KEY (bundle_id) REFERENCES bundles(bundle_id)
);
`;

const CREATE_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_bundles_status      ON bundles(status);
CREATE INDEX IF NOT EXISTS idx_bundles_submitted_at ON bundles(submitted_at);
CREATE INDEX IF NOT EXISTS idx_ai_decisions_bundle  ON ai_decisions(bundle_id);
`;

// ---------------------------------------------------------------------------
// LifecycleStore
// ---------------------------------------------------------------------------

export class LifecycleStore {
  private readonly db: Database.Database;
  private readonly dbPath: string;

  // Prepared statements (cached for performance)
  private readonly stmtInsertBundle: Database.Statement;
  private readonly stmtUpdateBundle: Database.Statement;
  private readonly stmtInsertDecision: Database.Statement;
  private readonly stmtGetBundle: Database.Statement;
  private readonly stmtGetAllBundles: Database.Statement;
  private readonly stmtGetDecisions: Database.Statement;
  private readonly stmtGetStats: Database.Statement;

  constructor(logDir: string = './logs') {
    // Ensure directory exists
    if (!existsSync(logDir)) {
      mkdirSync(logDir, { recursive: true });
    }

    this.dbPath = join(logDir, 'lifecycle.db');
    this.db = new Database(this.dbPath);

    // Enable WAL mode for concurrent read/write performance
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');

    // Create tables
    this.db.exec(CREATE_BUNDLES_TABLE);
    this.db.exec(CREATE_AI_DECISIONS_TABLE);
    this.db.exec(CREATE_INDEXES);

    // Prepare statements
    this.stmtInsertBundle = this.db.prepare(`
      INSERT OR REPLACE INTO bundles (
        bundle_id, tx_signature, tip_lamports, tip_account, blockhash,
        submitted_at, submitted_slot, processed_at, processed_slot,
        confirmed_at, confirmed_slot, finalized_at, finalized_slot,
        latency_s2p_ms, latency_p2c_ms, latency_c2f_ms, latency_total_ms,
        status, failure_category, failure_details, retry_count,
        network_skip_rate, network_avg_fee, network_slot,
        fault_injected, fault_type, updated_at
      ) VALUES (
        @bundleId, @txSignature, @tipLamports, @tipAccount, @blockhash,
        @submittedAt, @submittedSlot, @processedAt, @processedSlot,
        @confirmedAt, @confirmedSlot, @finalizedAt, @finalizedSlot,
        @latencyS2P, @latencyP2C, @latencyC2F, @latencyTotal,
        @status, @failureCategory, @failureDetails, @retryCount,
        @networkSkipRate, @networkAvgFee, @networkSlot,
        @faultInjected, @faultType, datetime('now')
      )
    `);

    this.stmtUpdateBundle = this.db.prepare(`
      UPDATE bundles SET
        processed_at = @processedAt, processed_slot = @processedSlot,
        confirmed_at = @confirmedAt, confirmed_slot = @confirmedSlot,
        finalized_at = @finalizedAt, finalized_slot = @finalizedSlot,
        latency_s2p_ms = @latencyS2P, latency_p2c_ms = @latencyP2C,
        latency_c2f_ms = @latencyC2F, latency_total_ms = @latencyTotal,
        status = @status, failure_category = @failureCategory,
        failure_details = @failureDetails, retry_count = @retryCount,
        updated_at = datetime('now')
      WHERE bundle_id = @bundleId
    `);

    this.stmtInsertDecision = this.db.prepare(`
      INSERT INTO ai_decisions (
        bundle_id, action, reasoning, confidence, model, tokens_used,
        modifications, decided_at
      ) VALUES (
        @bundleId, @action, @reasoning, @confidence, @model, @tokensUsed,
        @modifications, @decidedAt
      )
    `);

    this.stmtGetBundle = this.db.prepare(`
      SELECT * FROM bundles WHERE bundle_id = ?
    `);

    this.stmtGetAllBundles = this.db.prepare(`
      SELECT * FROM bundles ORDER BY submitted_at ASC
    `);

    this.stmtGetDecisions = this.db.prepare(`
      SELECT * FROM ai_decisions WHERE bundle_id = ? ORDER BY decided_at ASC
    `);

    this.stmtGetStats = this.db.prepare(`
      SELECT
        COUNT(*)                                                AS total,
        SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END)    AS successes,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)     AS failures,
        SUM(CASE WHEN fault_injected = 1 THEN 1 ELSE 0 END)    AS faults,
        AVG(CASE WHEN status = 'success' THEN latency_s2p_ms END) AS avg_s2p,
        AVG(CASE WHEN status = 'success' THEN latency_p2c_ms END) AS avg_p2c,
        AVG(CASE WHEN status = 'success' THEN latency_c2f_ms END) AS avg_c2f,
        AVG(CASE WHEN status = 'success' THEN latency_total_ms END) AS avg_total,
        MIN(CASE WHEN status = 'success' THEN latency_total_ms END) AS min_total,
        MAX(CASE WHEN status = 'success' THEN latency_total_ms END) AS max_total,
        AVG(tip_lamports)                                       AS avg_tip
      FROM bundles
    `);

    logger.info(`SQLite store initialised: ${this.dbPath}`);
  }

  // =========================================================================
  // Write Operations
  // =========================================================================

  /**
   * Record a complete lifecycle entry (bundle + AI decisions).
   * This is the primary write method — drop-in replacement for
   * LifecycleLogger.recordEntry().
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

    // Compute slot-based latencies (same logic as lifecycle-logger)
    const getLatency = (
      fromStage: typeof submitted,
      toStage: typeof submitted,
    ): number | undefined => {
      if (!fromStage || !toStage) return undefined;
      if (toStage.slotDeltaEstimateMs !== undefined && toStage.slotDeltaEstimateMs > 0) {
        return toStage.slotDeltaEstimateMs;
      }
      const fromTime = new Date(fromStage.timestamp).getTime();
      const toTime = new Date(toStage.timestamp).getTime();
      const observedDelta = toTime - fromTime;
      if (observedDelta === 0 && toStage.slot > fromStage.slot) {
        return (toStage.slot - fromStage.slot) * 400;
      }
      return observedDelta > 0 ? observedDelta : undefined;
    };

    const s2p = getLatency(submitted, processed);
    const p2c = getLatency(processed, confirmed);
    const c2f = getLatency(confirmed, finalized);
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

    // Build the log entry (for return value compatibility)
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

    // Write to SQLite in a single transaction
    const insertAll = this.db.transaction(() => {
      this.stmtInsertBundle.run({
        bundleId: entry.bundleId,
        txSignature: entry.transactionSignature,
        tipLamports: entry.tipAmountLamports,
        tipAccount: entry.tipAccount,
        blockhash: entry.blockhash,
        submittedAt: entry.submittedAt,
        submittedSlot: entry.submittedSlot,
        processedAt: entry.processedAt ?? null,
        processedSlot: entry.processedSlot ?? null,
        confirmedAt: entry.confirmedAt ?? null,
        confirmedSlot: entry.confirmedSlot ?? null,
        finalizedAt: entry.finalizedAt ?? null,
        finalizedSlot: entry.finalizedSlot ?? null,
        latencyS2P: s2p ?? null,
        latencyP2C: p2c ?? null,
        latencyC2F: c2f ?? null,
        latencyTotal: totalLatency ?? null,
        status: entry.status,
        failureCategory: entry.failureClassification ?? null,
        failureDetails: entry.failureDetails ?? null,
        retryCount: entry.retryCount,
        networkSkipRate: entry.networkContext.skipRate,
        networkAvgFee: entry.networkContext.avgFeeMicrolamports,
        networkSlot: entry.networkContext.clusterSlot,
        faultInjected: entry.faultInjected ? 1 : 0,
        faultType: entry.faultType ?? null,
      });

      // Insert AI decisions
      for (const d of aiDecisions) {
        this.stmtInsertDecision.run({
          bundleId: entry.bundleId,
          action: d.action,
          reasoning: d.reasoning,
          confidence: d.confidence,
          model: d.model ?? null,
          tokensUsed: d.tokensUsed ?? null,
          modifications: d.modifications ? JSON.stringify(d.modifications) : null,
          decidedAt: d.timestamp,
        });
      }
    });

    insertAll();

    logger.info(
      `Recorded: ${entry.transactionSignature.slice(0, 16)}... ` +
      `status=${entry.status} latency=${entry.latencyTotalMs ?? 'N/A'}ms`
    );

    return entry;
  }

  /**
   * Update a bundle's lifecycle stages (e.g. when finalized tracking completes).
   */
  updateLifecycle(
    bundleId: string,
    lifecycle: TransactionLifecycle,
    failure?: FailureInfo,
  ): void {
    const stages = lifecycle.stages;
    const processed = stages.find((s) => s.stage === 'processed');
    const confirmed = stages.find((s) => s.stage === 'confirmed');
    const finalized = stages.find((s) => s.stage === 'finalized');
    const submitted = stages.find((s) => s.stage === 'submitted');

    const getLatency = (
      fromStage: typeof submitted,
      toStage: typeof submitted,
    ): number | undefined => {
      if (!fromStage || !toStage) return undefined;
      if (toStage.slotDeltaEstimateMs !== undefined && toStage.slotDeltaEstimateMs > 0) {
        return toStage.slotDeltaEstimateMs;
      }
      const d = new Date(toStage.timestamp).getTime() - new Date(fromStage.timestamp).getTime();
      if (d === 0 && toStage.slot > fromStage.slot) return (toStage.slot - fromStage.slot) * 400;
      return d > 0 ? d : undefined;
    };

    const s2p = getLatency(submitted, processed);
    const p2c = getLatency(processed, confirmed);
    const c2f = getLatency(confirmed, finalized);
    const total = (s2p || 0) + (p2c || 0) + (c2f || 0) || undefined;

    this.stmtUpdateBundle.run({
      bundleId,
      processedAt: processed?.timestamp ?? null,
      processedSlot: processed?.slot ?? null,
      confirmedAt: confirmed?.timestamp ?? null,
      confirmedSlot: confirmed?.slot ?? null,
      finalizedAt: finalized?.timestamp ?? null,
      finalizedSlot: finalized?.slot ?? null,
      latencyS2P: s2p ?? null,
      latencyP2C: p2c ?? null,
      latencyC2F: c2f ?? null,
      latencyTotal: total ?? null,
      status: failure ? 'failed' : (finalized ? 'success' : 'pending'),
      failureCategory: failure?.category ?? null,
      failureDetails: failure?.details ?? null,
      retryCount: failure?.retryCount ?? 0,
    });
  }

  // =========================================================================
  // Read Operations
  // =========================================================================

  /**
   * Get a single bundle by ID.
   */
  getBundle(bundleId: string): LifecycleLogEntry | null {
    const row = this.stmtGetBundle.get(bundleId) as Record<string, any> | undefined;
    if (!row) return null;
    return this.rowToEntry(row);
  }

  /**
   * Get all bundles as LifecycleLogEntry objects.
   */
  getEntries(): LifecycleLogEntry[] {
    const rows = this.stmtGetAllBundles.all() as Record<string, any>[];
    return rows.map((row) => this.rowToEntry(row));
  }

  /**
   * Get aggregate statistics for the dashboard.
   */
  getStats(): {
    total: number;
    successes: number;
    failures: number;
    faults: number;
    avgLatency: { s2p: number; p2c: number; c2f: number; total: number };
    minTotal: number;
    maxTotal: number;
    avgTip: number;
    landingRate: number;
    failureBreakdown: Record<string, number>;
  } {
    const row = this.stmtGetStats.get() as Record<string, any>;

    // Failure breakdown
    const failureRows = this.db.prepare(`
      SELECT failure_category, COUNT(*) as count
      FROM bundles WHERE status = 'failed' AND failure_category IS NOT NULL
      GROUP BY failure_category
    `).all() as { failure_category: string; count: number }[];

    const failureBreakdown: Record<string, number> = {};
    for (const r of failureRows) {
      failureBreakdown[r.failure_category] = r.count;
    }

    return {
      total: row.total ?? 0,
      successes: row.successes ?? 0,
      failures: row.failures ?? 0,
      faults: row.faults ?? 0,
      avgLatency: {
        s2p: Math.round(row.avg_s2p ?? 0),
        p2c: Math.round(row.avg_p2c ?? 0),
        c2f: Math.round(row.avg_c2f ?? 0),
        total: Math.round(row.avg_total ?? 0),
      },
      minTotal: row.min_total ?? 0,
      maxTotal: row.max_total ?? 0,
      avgTip: Math.round(row.avg_tip ?? 0),
      landingRate: row.total > 0 ? (row.successes ?? 0) / row.total : 0,
      failureBreakdown,
    };
  }

  /**
   * Export all data as JSON (for dashboard API / file export).
   */
  exportJSON(): string {
    const entries = this.getEntries();
    const stats = this.getStats();
    return JSON.stringify({ stats, entries }, null, 2);
  }

  /**
   * Export to JSON file at the given path.
   */
  exportToFile(outputPath: string): void {
    const dir = dirname(outputPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    writeFileSync(outputPath, this.exportJSON(), 'utf-8');
    logger.info(`Exported lifecycle data to ${outputPath}`);
  }

  /**
   * Get recent entries (for live dashboard polling).
   */
  getRecent(limit: number = 20): LifecycleLogEntry[] {
    const rows = this.db.prepare(`
      SELECT * FROM bundles ORDER BY submitted_at DESC LIMIT ?
    `).all(limit) as Record<string, any>[];
    return rows.map((r) => this.rowToEntry(r));
  }

  /**
   * Get latency timeseries data (for chart rendering).
   */
  getLatencyTimeseries(): Array<{
    bundleId: string;
    submittedAt: string;
    s2p: number | null;
    p2c: number | null;
    c2f: number | null;
    total: number | null;
    tipLamports: number;
    status: string;
  }> {
    return this.db.prepare(`
      SELECT
        bundle_id      AS bundleId,
        submitted_at   AS submittedAt,
        latency_s2p_ms AS s2p,
        latency_p2c_ms AS p2c,
        latency_c2f_ms AS c2f,
        latency_total_ms AS total,
        tip_lamports   AS tipLamports,
        status
      FROM bundles
      ORDER BY submitted_at ASC
    `).all() as any[];
  }

  // =========================================================================
  // Lifecycle management
  // =========================================================================

  /** Close the database connection. */
  close(): void {
    this.db.close();
    logger.info('SQLite store closed');
  }

  /** Flush WAL to main database file (useful before reads). */
  flush(): void {
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }

  // =========================================================================
  // Internal helpers
  // =========================================================================

  /**
   * Convert a raw SQLite row to a LifecycleLogEntry.
   */
  private rowToEntry(row: Record<string, any>): LifecycleLogEntry {
    // Fetch AI decisions for this bundle
    const decisionRows = this.stmtGetDecisions.all(row.bundle_id) as Record<string, any>[];
    const aiDecisions: AgentDecision[] = decisionRows.map((d) => ({
      action: d.action as AgentDecision['action'],
      reasoning: d.reasoning,
      confidence: d.confidence,
      model: d.model ?? 'unknown',
      tokensUsed: d.tokens_used ?? undefined,
      modifications: d.modifications ? JSON.parse(d.modifications) : undefined,
      timestamp: d.decided_at,
    }));

    return {
      bundleId: row.bundle_id,
      transactionSignature: row.tx_signature,
      tipAmountLamports: row.tip_lamports,
      tipAccount: row.tip_account,
      blockhash: row.blockhash,
      submittedAt: row.submitted_at,
      submittedSlot: row.submitted_slot,
      processedAt: row.processed_at ?? undefined,
      processedSlot: row.processed_slot ?? undefined,
      confirmedAt: row.confirmed_at ?? undefined,
      confirmedSlot: row.confirmed_slot ?? undefined,
      finalizedAt: row.finalized_at ?? undefined,
      finalizedSlot: row.finalized_slot ?? undefined,
      latencySubmittedToProcessedMs: row.latency_s2p_ms ?? undefined,
      latencyProcessedToConfirmedMs: row.latency_p2c_ms ?? undefined,
      latencyConfirmedToFinalizedMs: row.latency_c2f_ms ?? undefined,
      latencyTotalMs: row.latency_total_ms ?? undefined,
      status: row.status as 'success' | 'failed',
      failureClassification: row.failure_category as FailureCategory | undefined,
      failureDetails: row.failure_details ?? undefined,
      aiDecisions,
      retryCount: row.retry_count,
      networkContext: {
        skipRate: row.network_skip_rate ?? 0,
        avgFeeMicrolamports: row.network_avg_fee ?? 0,
        clusterSlot: row.network_slot ?? 0,
      },
      faultInjected: row.fault_injected === 1,
      faultType: row.fault_type ?? undefined,
    };
  }
}
