/**
 * Generates sample lifecycle.json data for dashboard preview.
 * Run: npx tsx dashboard/generate-sample.ts
 */

import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const LOGS_DIR = join(__dirname, '..', 'logs');

function randomId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

function randomSig(): string {
  const chars = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  return Array.from({ length: 88 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

function generateEntries() {
  const baseSlot = 312_000_000;
  const baseTime = Date.now() - 120_000; // 2 minutes ago
  const entries = [];

  const scenarios = [
    { status: 'success', fault: false, retries: 0, tip: 15000, s2p: 1800, p2c: 2400, c2f: 12000 },
    { status: 'success', fault: false, retries: 0, tip: 22000, s2p: 1200, p2c: 1800, c2f: 11000 },
    { status: 'success', fault: false, retries: 0, tip: 18500, s2p: 2200, p2c: 3100, c2f: 13000 },
    { status: 'success', fault: false, retries: 0, tip: 25000, s2p: 900,  p2c: 1500, c2f: 10000 },
    { status: 'success', fault: false, retries: 0, tip: 12000, s2p: 3100, p2c: 4200, c2f: 14000 },
    { status: 'success', fault: false, retries: 0, tip: 30000, s2p: 800,  p2c: 1200, c2f: 9000 },
    { status: 'success', fault: false, retries: 0, tip: 16000, s2p: 2500, p2c: 3800, c2f: 12500 },
    { status: 'success', fault: false, retries: 0, tip: 20000, s2p: 1400, p2c: 2100, c2f: 11500 },
    { status: 'success', fault: false, retries: 0, tip: 14000, s2p: 1600, p2c: 2800, c2f: 12800 },
    { status: 'success', fault: false, retries: 0, tip: 28000, s2p: 1100, p2c: 1700, c2f: 10500 },
    // Fault-injected: stale blockhash
    {
      status: 'failed', fault: true, faultType: 'stale_blockhash', retries: 2, tip: 18000,
      s2p: 5600, p2c: 0, c2f: 0,
      failure: 'BLOCKHASH_EXPIRED', failureDetails: 'Blockhash not found after 150 slots',
      aiDecisions: [
        {
          action: 'retry',
          reasoning: 'Blockhash expired — this is a transient failure. The transaction used a blockhash that has passed its 150-slot validity window. Recommend immediate retry with fresh blockhash. Network conditions are stable with 3.2% skip rate.',
          confidence: 0.92,
          model: 'claude-sonnet-4-20250514',
          tokensUsed: 847,
          timestamp: new Date(baseTime + 72000).toISOString(),
          modifications: { refreshBlockhash: true, newTipAmount: 25000 },
        },
        {
          action: 'retry_modified',
          reasoning: 'Second attempt also failed with expired blockhash. This suggests slot progression is faster than expected. Increasing tip to improve priority and switching to confirmed commitment for blockhash fetch.',
          confidence: 0.78,
          model: 'claude-sonnet-4-20250514',
          tokensUsed: 923,
          timestamp: new Date(baseTime + 78000).toISOString(),
          modifications: { refreshBlockhash: true, newTipAmount: 40000, delayMs: 2000 },
        },
      ],
    },
    // Fault-injected: low tip
    {
      status: 'failed', fault: true, faultType: 'low_tip', retries: 1, tip: 1000,
      s2p: 0, p2c: 0, c2f: 0,
      failure: 'FEE_TOO_LOW', failureDetails: 'Transaction not confirmed within timeout — likely insufficient priority fee',
      aiDecisions: [
        {
          action: 'abort',
          reasoning: 'Transaction timed out with only 1,000 lamport tip during moderate congestion (skip rate 4.1%). The tip is far below the p50 of 15,000 lamports. However, this appears to be a deliberate fault injection test. Aborting to preserve the fault-injection signal in logs.',
          confidence: 0.88,
          model: 'claude-sonnet-4-20250514',
          tokensUsed: 1102,
          timestamp: new Date(baseTime + 95000).toISOString(),
          modifications: null,
        },
      ],
    },
  ];

  for (let i = 0; i < scenarios.length; i++) {
    const s = scenarios[i];
    const slot = baseSlot + i * 8;
    const ts = new Date(baseTime + i * 8000).toISOString();

    entries.push({
      bundleId: randomId('bundle'),
      transactionSignature: randomSig(),
      tipAmountLamports: s.tip,
      tipAccount: 'DfXygSm4jCyNCzbzYAKk59CeibLEkXRB14mqXx1KfCQ9',
      blockhash: randomId('blockhash'),
      submittedAt: ts,
      submittedSlot: slot,
      processedAt: s.s2p > 0 ? new Date(new Date(ts).getTime() + s.s2p).toISOString() : undefined,
      processedSlot: s.s2p > 0 ? slot + 4 : undefined,
      confirmedAt: s.p2c > 0 ? new Date(new Date(ts).getTime() + s.s2p + s.p2c).toISOString() : undefined,
      confirmedSlot: s.p2c > 0 ? slot + 8 : undefined,
      finalizedAt: s.c2f > 0 ? new Date(new Date(ts).getTime() + s.s2p + s.p2c + s.c2f).toISOString() : undefined,
      finalizedSlot: s.c2f > 0 ? slot + 32 : undefined,
      latencySubmittedToProcessedMs: s.s2p || undefined,
      latencyProcessedToConfirmedMs: s.p2c || undefined,
      latencyConfirmedToFinalizedMs: s.c2f || undefined,
      latencyTotalMs: (s.s2p + s.p2c + s.c2f) || undefined,
      status: s.status,
      failureClassification: (s as any).failure || undefined,
      failureDetails: (s as any).failureDetails || undefined,
      aiDecisions: (s as any).aiDecisions || [],
      retryCount: s.retries,
      networkContext: {
        skipRate: 0.028 + Math.random() * 0.025,
        avgFeeMicrolamports: 15000 + Math.floor(Math.random() * 10000),
        clusterSlot: slot + Math.floor(Math.random() * 4),
      },
      faultInjected: s.fault,
      faultType: (s as any).faultType || undefined,
    });
  }

  return entries;
}

function generateStats(entries: any[]) {
  const successes = entries.filter(e => e.status === 'success');
  const failures = entries.filter(e => e.status === 'failed');
  const faults = entries.filter(e => e.faultInjected);

  const latencies = successes.map(e => e.latencyTotalMs).filter(Boolean);
  const tips = entries.map(e => e.tipAmountLamports);

  const failureBreakdown: Record<string, number> = {};
  failures.forEach(e => {
    if (e.failureClassification) {
      failureBreakdown[e.failureClassification] = (failureBreakdown[e.failureClassification] || 0) + 1;
    }
  });

  return {
    total: entries.length,
    successes: successes.length,
    failures: failures.length,
    faults: faults.length,
    avgLatency: {
      s2p: Math.round(successes.reduce((a, e) => a + (e.latencySubmittedToProcessedMs || 0), 0) / successes.length),
      p2c: Math.round(successes.reduce((a, e) => a + (e.latencyProcessedToConfirmedMs || 0), 0) / successes.length),
      c2f: Math.round(successes.reduce((a, e) => a + (e.latencyConfirmedToFinalizedMs || 0), 0) / successes.length),
      total: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    },
    minTotal: Math.min(...latencies),
    maxTotal: Math.max(...latencies),
    avgTip: Math.round(tips.reduce((a, b) => a + b, 0) / tips.length),
    landingRate: successes.length / entries.length,
    failureBreakdown,
  };
}

// Generate and write
const entries = generateEntries();
const stats = generateStats(entries);
const output = JSON.stringify({ stats, entries }, null, 2);

if (!existsSync(LOGS_DIR)) mkdirSync(LOGS_DIR, { recursive: true });
writeFileSync(join(LOGS_DIR, 'lifecycle.json'), output);

console.log(`✅ Generated ${entries.length} sample entries → logs/lifecycle.json`);
console.log(`   ${stats.successes} success, ${stats.failures} failed, ${stats.faults} fault-injected`);
console.log(`   Avg latency: ${stats.avgLatency.total}ms, Avg tip: ${stats.avgTip} lamports`);
console.log(`\n   Run "npm run dashboard" to view.`);
