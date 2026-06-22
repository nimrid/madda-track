/**
 * Integration test for the SQLite LifecycleStore.
 * Verifies CRUD operations, stats aggregation, and JSON export.
 *
 * Run: npx tsx src/lifecycle/store.test.ts
 */

import { LifecycleStore } from './store.js';
import { rmSync, existsSync } from 'fs';
import { join } from 'path';
import type { TransactionLifecycle, BundleSubmission, FailureInfo, AgentDecision } from '../types.js';

const TEST_DIR = './logs/test-sqlite';

// Clean up from previous test runs
if (existsSync(TEST_DIR)) {
  rmSync(TEST_DIR, { recursive: true });
}

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ ${message}`);
    passed++;
  } else {
    console.log(`  ❌ ${message}`);
    failed++;
  }
}

console.log('\n╔═══════════════════════════════════════════════════════════╗');
console.log('║       SQLITE LIFECYCLE STORE — INTEGRATION TESTS        ║');
console.log('╚═══════════════════════════════════════════════════════════╝\n');

// ---- Test 1: Initialize store ─────────────────────────────────────────
console.log('  ── Initialize ──');
const store = new LifecycleStore(TEST_DIR);
assert(existsSync(join(TEST_DIR, 'lifecycle.db')), 'Database file created');

// ---- Test 2: Record a successful entry ─────────────────────────────
console.log('\n  ── Record successful entry ──');

const mockBundle: BundleSubmission = {
  bundleId: 'bundle-001',
  signatures: ['sig-001'],
  blockhash: 'abc123blockhash',
  lastValidBlockHeight: 200000,
  tipAmountLamports: 10000,
  tipAccount: 'TipAccountPubkey',
  submissionSlot: 100000,
  submittedAt: new Date().toISOString(),
  faultInjected: false,
};

const mockLifecycle: TransactionLifecycle = {
  signature: 'sig-001-abcdef',
  bundle: mockBundle,
  stages: [
    { stage: 'submitted', timestamp: new Date(Date.now() - 5000).toISOString(), slot: 100000 },
    { stage: 'processed', timestamp: new Date(Date.now() - 3000).toISOString(), slot: 100005, deltaFromPreviousMs: 2000, slotDeltaEstimateMs: 2000 },
    { stage: 'confirmed', timestamp: new Date(Date.now() - 1000).toISOString(), slot: 100012, deltaFromPreviousMs: 2000, slotDeltaEstimateMs: 2800 },
  ],
  currentStage: 'confirmed',
  isComplete: false,
};

const entry1 = store.recordEntry(mockLifecycle);
assert(entry1.status === 'success', 'Entry status is success');
assert(entry1.bundleId === 'bundle-001', 'Bundle ID matches');
assert(entry1.latencySubmittedToProcessedMs === 2000, `S2P latency = ${entry1.latencySubmittedToProcessedMs}ms`);
assert(entry1.latencyProcessedToConfirmedMs === 2800, `P2C latency = ${entry1.latencyProcessedToConfirmedMs}ms`);

// ---- Test 3: Record a failed entry with AI decisions ───────────────
console.log('\n  ── Record failed entry with AI decisions ──');

const mockBundle2: BundleSubmission = {
  bundleId: 'bundle-002',
  signatures: ['sig-002'],
  blockhash: 'def456blockhash',
  lastValidBlockHeight: 200100,
  tipAmountLamports: 5000,
  tipAccount: 'TipAccountPubkey',
  submissionSlot: 100100,
  submittedAt: new Date().toISOString(),
  faultInjected: true,
  faultType: 'stale_blockhash',
};

const mockLifecycle2: TransactionLifecycle = {
  signature: 'sig-002-ghijkl',
  bundle: mockBundle2,
  stages: [
    { stage: 'submitted', timestamp: new Date().toISOString(), slot: 100100 },
  ],
  currentStage: 'submitted',
  isComplete: true,
};

const mockFailure: FailureInfo = {
  category: 'BLOCKHASH_EXPIRED',
  rawError: 'TransactionExpiredBlockheightExceeded',
  details: 'Blockhash expired before processing',
  is_retryable: true,
  suggested_wait_slots: 0,
  retryCount: 1,
};

const mockDecisions: AgentDecision[] = [
  {
    action: 'retry_modified',
    reasoning: 'Blockhash expired, need to refresh and retry with higher tip',
    modifications: { refreshBlockhash: true, newTipAmount: 15000 },
    confidence: 0.85,
    timestamp: new Date().toISOString(),
    model: 'claude-sonnet-4-20250514',
    tokensUsed: 450,
  },
  {
    action: 'abort',
    reasoning: 'Second failure, aborting to prevent further cost',
    confidence: 0.9,
    timestamp: new Date().toISOString(),
    model: 'claude-sonnet-4-20250514',
    tokensUsed: 320,
  },
];

const entry2 = store.recordEntry(mockLifecycle2, mockFailure, mockDecisions);
assert(entry2.status === 'failed', 'Entry status is failed');
assert(entry2.failureClassification === 'BLOCKHASH_EXPIRED', 'Failure category matches');
assert(entry2.faultInjected === true, 'Fault injection flag preserved');
assert(entry2.retryCount === 1, 'Retry count matches');

// ---- Test 4: Query all entries ─────────────────────────────────────
console.log('\n  ── Query operations ──');

const allEntries = store.getEntries();
assert(allEntries.length === 2, `Total entries = ${allEntries.length}`);

const retrieved = store.getBundle('bundle-002');
assert(retrieved !== null, 'Retrieved bundle by ID');
assert(retrieved!.aiDecisions.length === 2, `AI decisions count = ${retrieved!.aiDecisions.length}`);
assert(retrieved!.aiDecisions[0].action === 'retry_modified', 'First decision action matches');
assert(retrieved!.aiDecisions[0].modifications?.newTipAmount === 15000, 'Decision modifications preserved');

// ---- Test 5: Stats aggregation ─────────────────────────────────────
console.log('\n  ── Stats aggregation ──');

const stats = store.getStats();
assert(stats.total === 2, `Total = ${stats.total}`);
assert(stats.successes === 1, `Successes = ${stats.successes}`);
assert(stats.failures === 1, `Failures = ${stats.failures}`);
assert(stats.faults === 1, `Faults = ${stats.faults}`);
assert(stats.landingRate === 0.5, `Landing rate = ${stats.landingRate}`);
assert(stats.failureBreakdown['BLOCKHASH_EXPIRED'] === 1, 'Failure breakdown correct');

// ---- Test 6: Latency timeseries ────────────────────────────────────
console.log('\n  ── Latency timeseries ──');

const timeseries = store.getLatencyTimeseries();
assert(timeseries.length === 2, `Timeseries rows = ${timeseries.length}`);
assert(timeseries[0].status === 'success', 'First row is success');
assert(typeof timeseries[0].s2p === 'number', 'S2P is a number');

// ---- Test 7: JSON export ───────────────────────────────────────────
console.log('\n  ── JSON export ──');

const json = store.exportJSON();
const parsed = JSON.parse(json);
assert(parsed.stats.total === 2, 'JSON export has stats');
assert(parsed.entries.length === 2, 'JSON export has entries');

// ---- Test 8: Recent entries ────────────────────────────────────────
console.log('\n  ── Recent entries ──');

const recent = store.getRecent(1);
assert(recent.length === 1, `Recent returns limited result = ${recent.length}`);

// ---- Cleanup ───────────────────────────────────────────────────────
store.close();
rmSync(TEST_DIR, { recursive: true });

// ---- Report ────────────────────────────────────────────────────────
console.log('\n═══════════════════════════════════════════════════════════');
console.log(`  Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log('═══════════════════════════════════════════════════════════\n');

process.exit(failed > 0 ? 1 : 0);
