/**
 * Timeline renderer — builds the horizontal lifecycle bars for each bundle.
 * @module timeline
 */

import { truncate, formatNumber, $ } from './utils.js';

/**
 * Compute proportional widths for each lifecycle stage segment.
 * @param {object} entry - A lifecycle log entry.
 * @returns {Array<{name: string, left: number, width: number, ms: number|null, label: string}>}
 */
function computeStageWidths(entry) {
  const isFailed = entry.status === 'failed';
  const s2p = entry.latencySubmittedToProcessedMs || 0;
  const p2c = entry.latencyProcessedToConfirmedMs || 0;
  const c2f = entry.latencyConfirmedToFinalizedMs || 0;
  const total = s2p + p2c + c2f;

  if (total === 0) {
    return [{
      name: isFailed ? 'failed' : 'submitted',
      left: 0, width: 100, ms: null,
      label: isFailed ? (entry.failureClassification || 'FAILED') : 'SUBMITTED',
    }];
  }

  const stages = [];
  let left = 0;

  if (s2p > 0) {
    const w = Math.max((s2p / total) * 100, 5);
    stages.push({ name: 'processed', left, width: w, ms: s2p, label: `${s2p}ms` });
    left += w;
  }
  if (p2c > 0) {
    const w = Math.max((p2c / total) * 100, 5);
    stages.push({ name: isFailed ? 'failed' : 'confirmed', left, width: w, ms: p2c, label: `${p2c}ms` });
    left += w;
  }
  if (c2f > 0) {
    const w = Math.max((c2f / total) * 100, 5);
    stages.push({ name: 'finalized', left, width: w, ms: c2f, label: `${c2f}ms` });
    left += w;
  }

  // Normalize so widths sum to exactly 100%
  const totalW = stages.reduce((a, s) => a + s.width, 0);
  if (totalW > 0 && totalW !== 100) {
    const scale = 100 / totalW;
    let newLeft = 0;
    for (const s of stages) {
      s.width *= scale;
      s.left = newLeft;
      newLeft += s.width;
    }
  }

  return stages;
}

/**
 * Build the HTML for a single timeline entry row.
 * @param {object} entry
 * @param {number} idx
 * @returns {string}
 */
function buildEntryHtml(entry, idx) {
  const isFailed = entry.status === 'failed';
  const stages = computeStageWidths(entry);
  const totalLatency = entry.latencyTotalMs;

  const segmentsHtml = stages.map(s => `
    <div class="timeline-bar-segment seg-${s.name}"
         style="left: ${s.left}%; width: ${s.width}%;"
         title="${s.name}: ${s.ms ? s.ms + 'ms' : 'N/A'}">
      ${s.width > 12 ? s.label : ''}
    </div>
  `).join('');

  const badges = [
    `<span class="badge ${isFailed ? 'badge-failed' : 'badge-success'}">${isFailed ? '✗ ' + (entry.failureClassification || 'FAILED') : '✓ CONFIRMED'}</span>`,
    entry.faultInjected ? `<span class="badge badge-fault">⚡ ${entry.faultType || 'FAULT'}</span>` : '',
    entry.retryCount > 0 ? `<span class="badge badge-retry">↻ ${entry.retryCount} retries</span>` : '',
    entry.aiDecisions?.length > 0 ? `<span class="badge badge-ai">🤖 ${entry.aiDecisions.length} AI</span>` : '',
  ].filter(Boolean).join('');

  return `
    <div class="timeline-entry fade-in" style="animation-delay: ${idx * 50}ms"
         data-index="${idx}">
      <div class="timeline-meta">
        <div>
          <span class="timeline-id">${truncate(entry.bundleId, 24)}</span>
          <span class="timeline-sig">${truncate(entry.transactionSignature, 12)}</span>
        </div>
        <div class="timeline-tip">
          ◆ ${formatNumber(entry.tipAmountLamports)} lamp
          ${totalLatency ? `<span style="color: var(--text-muted); margin-left: 8px;">${formatNumber(totalLatency)}ms</span>` : ''}
        </div>
      </div>
      <div class="timeline-bar-container">${segmentsHtml}</div>
      <div class="timeline-slots">
        <span>slot ${formatNumber(entry.submittedSlot)}</span>
        ${entry.confirmedSlot ? `<span>→ ${formatNumber(entry.confirmedSlot)}</span>` : ''}
        ${entry.finalizedSlot ? `<span>→ ${formatNumber(entry.finalizedSlot)}</span>` : ''}
      </div>
      <div class="timeline-badges">${badges}</div>
    </div>
  `;
}

/**
 * Render the full timeline into the DOM.
 * @param {Array} entries - Array of lifecycle log entries.
 * @param {function} onSelect - Callback when an entry is clicked. Receives index.
 */
export function renderTimeline(entries, onSelect) {
  const container = $('timelineBody');
  $('timelineCount').textContent = `${entries.length} bundles`;

  if (entries.length === 0) {
    container.innerHTML = `
      <div class="ai-empty" style="padding: 60px 20px;">
        <div class="ai-empty-icon">📡</div>
        <div style="margin-bottom: 12px;">No lifecycle data found</div>
        <div style="font-size: 11px; color: var(--text-muted); max-width: 320px; margin: 0 auto;">
          Run <code style="color: var(--green);">npm run dev:submit</code> to generate
          transaction data, then refresh this dashboard.<br><br>
          Expected file: <code style="color: var(--yellow);">logs/lifecycle.json</code>
        </div>
      </div>
    `;
    return;
  }

  const mapped = entries.map((entry, idx) => ({ entry, idx }));
  mapped.reverse();
  container.innerHTML = mapped.map(item => buildEntryHtml(item.entry, item.idx)).join('');

  // Attach click handlers via delegation
  container.addEventListener('click', (e) => {
    const row = e.target.closest('.timeline-entry');
    if (!row) return;

    const idx = parseInt(row.dataset.index, 10);

    // Update visual selection
    container.querySelectorAll('.timeline-entry').forEach(el => el.classList.remove('selected'));
    row.classList.add('selected');

    onSelect(idx);
  });
}
