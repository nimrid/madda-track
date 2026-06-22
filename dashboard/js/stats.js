/**
 * Stats bar renderer — populates the top KPI cards.
 * @module stats
 */

import { formatNumber, $ } from './utils.js';

/**
 * Render the stats bar from lifecycle data.
 * @param {{ stats: object, entries: Array }} data
 */
export function renderStats(data) {
  const { stats, entries } = data;

  $('statTotal').textContent = stats.total;
  $('statTotalSub').textContent =
    entries.length > 0 ? `${entries.filter(e => e.faultInjected).length} fault-injected` : '';

  $('statConfirmed').textContent = stats.successes;
  $('statLandingRate').textContent =
    stats.total > 0 ? `${(stats.landingRate * 100).toFixed(1)}% landing rate` : '';

  $('statFailed').textContent = stats.failures;
  const topFailure = Object.entries(stats.failureBreakdown || {})
    .sort((a, b) => b[1] - a[1])[0];
  $('statFailedSub').textContent = topFailure ? `top: ${topFailure[0]}` : '';

  $('statAvgTip').textContent = stats.avgTip ? formatNumber(stats.avgTip) : '—';

  $('statAvgLatency').textContent =
    stats.avgLatency?.total ? `${formatNumber(stats.avgLatency.total)}ms` : '—';

  $('statFaults').textContent = stats.faults || 0;
  $('statFaultsSub').textContent = stats.faults > 0 ? 'for AI testing' : 'none';

  // Average skip rate across entries
  const skipRates = entries
    .map(e => e.networkContext?.skipRate)
    .filter(s => s != null);
  const avgSkip = skipRates.length > 0
    ? (skipRates.reduce((a, b) => a + b, 0) / skipRates.length * 100).toFixed(1)
    : null;
  $('statSkipRate').textContent = avgSkip ? `${avgSkip}%` : '—';

  $('statLatencyRange').textContent =
    (stats.minTotal && stats.maxTotal)
      ? `${formatNumber(stats.minTotal)} — ${formatNumber(stats.maxTotal)}`
      : '—';
}
