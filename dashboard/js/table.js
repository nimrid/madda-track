/**
 * Latency breakdown table renderer.
 * @module table
 */

import { truncate, formatNumber, $ } from './utils.js';

/** Latencies above this threshold (ms) are highlighted as anomalous. */
const ANOMALY_THRESHOLD_MS = 10_000;

/**
 * Render the latency breakdown table.
 * @param {Array} entries - Array of lifecycle log entries.
 */
export function renderLatencyTable(entries) {
  const sorted = [...entries].sort((a, b) => a.submittedSlot - b.submittedSlot);
  const tbody = $('latencyTbody');
  $('tableCount').textContent = `${sorted.length} rows`;

  tbody.innerHTML = sorted.map(buildRowHtml).join('');
}

/**
 * Build an HTML <tr> for a single entry.
 * @param {object} entry
 * @returns {string}
 */
function buildRowHtml(entry) {
  const s2p = entry.latencySubmittedToProcessedMs;
  const p2c = entry.latencyProcessedToConfirmedMs;
  const c2f = entry.latencyConfirmedToFinalizedMs;
  const total = entry.latencyTotalMs;

  const isAnomaly = (p2c && p2c > ANOMALY_THRESHOLD_MS)
    || (total && total > ANOMALY_THRESHOLD_MS);

  const statusClass = entry.status === 'success' ? 'status-ok' : 'status-fail';
  const statusLabel = entry.status === 'success' ? '✓ OK' : '✗ FAIL';

  const rowStyle = isAnomaly ? ' style="background: rgba(255, 170, 0, 0.05);"' : '';

  const faultLabel = entry.faultInjected ? `<span class="badge badge-fault" style="font-size: 0.75rem; padding: 2px 6px;">⚡ ${entry.faultType}</span>` : '<span style="color: var(--text-muted);">—</span>';

  return `<tr${rowStyle}>
    <td style="color: var(--text-primary); font-weight: 500;">${truncate(entry.bundleId, 18)}</td>
    <td><a href="https://solscan.io/tx/${entry.transactionSignature}" target="_blank" rel="noopener"
           style="color: var(--cyan); text-decoration: none;">${truncate(entry.transactionSignature, 10)}</a></td>
    <td>${formatNumber(entry.submittedSlot)}</td>
    <td class="${isAnomalyVal(s2p) ? 'anomaly' : ''}">${formatOrDash(s2p)}</td>
    <td class="${isAnomalyVal(p2c) ? 'anomaly' : ''}">${formatOrDash(p2c)}</td>
    <td>${formatOrDash(c2f)}</td>
    <td class="${isAnomaly ? 'anomaly' : ''}" style="font-weight: 600;">${formatOrDash(total)}</td>
    <td style="color: var(--yellow);">${formatNumber(entry.tipAmountLamports)}</td>
    <td>${faultLabel}</td>
    <td class="${statusClass}">${statusLabel}</td>
    <td>${entry.retryCount > 0 ? `<span style="color: var(--yellow);">${entry.retryCount}</span>` : '0'}</td>
  </tr>`;
}

function isAnomalyVal(val) {
  return val != null && val > ANOMALY_THRESHOLD_MS;
}

function formatOrDash(val) {
  return val != null ? formatNumber(val) : '—';
}
