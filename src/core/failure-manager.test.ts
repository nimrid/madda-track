/**
 * Unit tests for the FailureManager / failure classifier.
 *
 * Tests each failure type with sample error messages to ensure
 * correct classification, retryability, and wait slot recommendations.
 *
 * Run: npx tsx src/core/failure-manager.test.ts
 */

import { FailureManager } from './failure-manager.js';
import type { FailureCategory } from '../types.js';

const fm = new FailureManager();

interface TestCase {
  name: string;
  error: unknown;
  logs?: string[];
  expectedCategory: FailureCategory;
  expectedRetryable: boolean;
  expectedWaitSlots: number;
}

const testCases: TestCase[] = [
  // ---- BLOCKHASH_EXPIRED --------------------------------------------------
  {
    name: 'BlockhashNotFound error',
    error: new Error('BlockhashNotFound'),
    expectedCategory: 'BLOCKHASH_EXPIRED',
    expectedRetryable: true,
    expectedWaitSlots: 0,
  },
  {
    name: 'TransactionExpiredBlockheightExceeded',
    error: new Error('TransactionExpiredBlockheightExceeded: blockhash expired at slot 12345'),
    expectedCategory: 'BLOCKHASH_EXPIRED',
    expectedRetryable: true,
    expectedWaitSlots: 0,
  },
  {
    name: 'blockhash not found (lowercase)',
    error: 'blockhash was not found',
    expectedCategory: 'BLOCKHASH_EXPIRED',
    expectedRetryable: true,
    expectedWaitSlots: 0,
  },
  {
    name: 'block height exceeded',
    error: new Error('block height exceeded'),
    expectedCategory: 'BLOCKHASH_EXPIRED',
    expectedRetryable: true,
    expectedWaitSlots: 0,
  },
  {
    name: 'blockhash expired (plain)',
    error: new Error('blockhash expired'),
    expectedCategory: 'BLOCKHASH_EXPIRED',
    expectedRetryable: true,
    expectedWaitSlots: 0,
  },

  // ---- SIMULATION_FAILED --------------------------------------------------
  {
    name: 'simulation failed',
    error: new Error('Transaction simulation failed'),
    expectedCategory: 'SIMULATION_FAILED',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },
  {
    name: 'simulation failed via logs',
    error: new Error('unknown error'),
    logs: ['Program ABC123 failed: custom program error: 0x10'],
    expectedCategory: 'SIMULATION_FAILED',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },

  // ---- COMPUTE_EXCEEDED ---------------------------------------------------
  {
    name: 'compute budget exceeded',
    error: new Error('ComputationalBudgetExceeded'),
    expectedCategory: 'COMPUTE_EXCEEDED',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },
  {
    name: 'exceeded CU meter (in logs)',
    error: new Error('Program error'),
    logs: ['Program consumed 200001 of 200000 compute units', 'exceeded CU meter'],
    expectedCategory: 'COMPUTE_EXCEEDED',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },

  // ---- INSUFFICIENT_FUNDS -------------------------------------------------
  {
    name: 'insufficient funds',
    error: new Error('insufficient funds for fee'),
    expectedCategory: 'INSUFFICIENT_FUNDS',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },
  {
    name: 'insufficient lamports',
    error: new Error('insufficient lamports'),
    expectedCategory: 'INSUFFICIENT_FUNDS',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },

  // ---- LEADER_SKIPPED -----------------------------------------------------
  {
    name: 'leader skipped slot',
    error: new Error('leader skipped slot 12345'),
    expectedCategory: 'LEADER_SKIPPED',
    expectedRetryable: true,
    expectedWaitSlots: 2,
  },

  // ---- BUNDLE_FAILURE -----------------------------------------------------
  {
    name: 'bundle dropped',
    error: new Error('bundle dropped by block engine'),
    expectedCategory: 'BUNDLE_FAILURE',
    expectedRetryable: true,
    expectedWaitSlots: 2,
  },
  {
    name: 'bundle rejected',
    error: new Error('bundle rejected: tip too low'),
    expectedCategory: 'BUNDLE_FAILURE',
    expectedRetryable: true,
    expectedWaitSlots: 2,
  },

  // ---- NETWORK_ERROR ------------------------------------------------------
  {
    name: 'ECONNREFUSED',
    error: new Error('connect ECONNREFUSED 127.0.0.1:8899'),
    expectedCategory: 'NETWORK_ERROR',
    expectedRetryable: true,
    expectedWaitSlots: 1,
  },
  {
    name: 'ECONNRESET',
    error: new Error('read ECONNRESET'),
    expectedCategory: 'NETWORK_ERROR',
    expectedRetryable: true,
    expectedWaitSlots: 1,
  },
  {
    name: 'HTTP 429 Too Many Requests',
    error: new Error('429 Too Many Requests'),
    expectedCategory: 'NETWORK_ERROR',
    expectedRetryable: true,
    expectedWaitSlots: 1,
  },

  // ---- TIMEOUT ------------------------------------------------------------
  {
    name: 'timeout',
    error: new Error('Transaction confirmation timeout after 90s'),
    expectedCategory: 'TIMEOUT',
    expectedRetryable: true,
    expectedWaitSlots: 1,
  },
  {
    name: 'TransactionExpiredTimeoutError',
    error: new Error('TransactionExpiredTimeoutError'),
    expectedCategory: 'TIMEOUT',
    expectedRetryable: true,
    expectedWaitSlots: 1,
  },

  // ---- UNKNOWN ------------------------------------------------------------
  {
    name: 'completely unknown error',
    error: new Error('something completely unexpected happened'),
    expectedCategory: 'UNKNOWN',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },
  {
    name: 'non-Error object',
    error: { code: 999, msg: 'alien error format' },
    expectedCategory: 'UNKNOWN',
    expectedRetryable: false,
    expectedWaitSlots: 0,
  },
];

// ---- Run tests ------------------------------------------------------------

let passed = 0;
let failed = 0;

console.log('\n╔═══════════════════════════════════════════════════════════╗');
console.log('║       FAILURE CLASSIFIER — UNIT TESTS                   ║');
console.log('╚═══════════════════════════════════════════════════════════╝\n');

for (const tc of testCases) {
  const result = fm.classifyError(tc.error, tc.logs);

  const categoryOk = result.category === tc.expectedCategory;
  const retryableOk = result.is_retryable === tc.expectedRetryable;
  const waitOk = result.suggested_wait_slots === tc.expectedWaitSlots;
  const allOk = categoryOk && retryableOk && waitOk;

  if (allOk) {
    console.log(`  ✅ ${tc.name}`);
    passed++;
  } else {
    console.log(`  ❌ ${tc.name}`);
    if (!categoryOk)  console.log(`     Category: expected ${tc.expectedCategory}, got ${result.category}`);
    if (!retryableOk) console.log(`     Retryable: expected ${tc.expectedRetryable}, got ${result.is_retryable}`);
    if (!waitOk)      console.log(`     WaitSlots: expected ${tc.expectedWaitSlots}, got ${result.suggested_wait_slots}`);
    failed++;
  }
}

// ---- Test classifyTimeout -------------------------------------------------
console.log('\n  ── Timeout classification ──');

const timeout0 = fm.classifyTimeout(0);
const t0Ok = timeout0.category === 'TIMEOUT' && timeout0.is_retryable === true;
console.log(t0Ok ? '  ✅ First timeout → TIMEOUT' : `  ❌ First timeout → ${timeout0.category}`);
if (t0Ok) passed++; else failed++;

const timeout1 = fm.classifyTimeout(1);
const t1Ok = timeout1.category === 'FEE_TOO_LOW' && timeout1.is_retryable === true;
console.log(t1Ok ? '  ✅ Repeated timeout → FEE_TOO_LOW' : `  ❌ Repeated timeout → ${timeout1.category}`);
if (t1Ok) passed++; else failed++;

// ---- Test getFailureSummary -----------------------------------------------
console.log('\n  ── Failure summary ──');

const summaryInput = [timeout0, timeout1, fm.classifyError(new Error('BlockhashNotFound'))];
const summary = fm.getFailureSummary(summaryInput);
const summaryOk = summary.TIMEOUT === 1 && summary.FEE_TOO_LOW === 1 && summary.BLOCKHASH_EXPIRED === 1;
console.log(summaryOk ? '  ✅ Summary counts correct' : '  ❌ Summary counts wrong');
if (summaryOk) passed++; else failed++;

// ---- Final report ---------------------------------------------------------
console.log('\n═══════════════════════════════════════════════════════════');
console.log(`  Results: ${passed} passed, ${failed} failed, ${passed + failed} total`);
console.log('═══════════════════════════════════════════════════════════\n');

process.exit(failed > 0 ? 1 : 0);
