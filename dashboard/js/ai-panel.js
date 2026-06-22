/**
 * AI Reasoning panel renderer — shows agent decisions for a selected bundle.
 * @module ai-panel
 */

import { truncate, formatNumber, escapeHtml, $ } from './utils.js';

/**
 * Render the AI reasoning panel for a given entry.
 * @param {object} entry - A lifecycle log entry.
 */
export function renderAIPanel(entry) {
  const container = $('aiBody');
  const decisions = entry.aiDecisions || [];

  $('aiCount').textContent = `${decisions.length} decision${decisions.length !== 1 ? 's' : ''}`;

  const networkHtml = buildNetworkContext(entry);

  if (decisions.length === 0) {
    container.innerHTML = buildNodDecisionsHtml(entry) + networkHtml;
    return;
  }

  const headerHtml = `
    <div style="font-size: 11px; color: var(--green); margin-bottom: 12px; font-weight: 600;">
      ${truncate(entry.bundleId, 28)}
      <span style="color: var(--text-muted); font-weight: 400; margin-left: 8px;">
        ${entry.retryCount} retries
      </span>
    </div>
  `;

  const decisionsHtml = decisions.map((d, i) => buildDecisionHtml(d, i)).join('');

  container.innerHTML = headerHtml + decisionsHtml + networkHtml;
}

/**
 * Show the default empty state when no bundle is selected.
 */
export function renderAIPanelEmpty() {
  $('aiBody').innerHTML = `
    <div class="ai-empty">
      <div class="ai-empty-icon">🤖</div>
      <div>Click a bundle to inspect<br>AI agent decisions</div>
    </div>
  `;
  $('aiCount').textContent = '—';
}

// ── Private helpers ──────────────────────────────────────────────

function buildNodDecisionsHtml(entry) {
  const statusColor = entry.status === 'success' ? 'var(--green)' : 'var(--red)';
  const statusMsg = entry.status === 'success'
    ? 'confirmed without issues'
    : 'failed before AI analysis';

  return `
    <div style="padding: 12px; background: var(--bg-tertiary); border-radius: var(--radius); margin-bottom: 12px;">
      <div style="font-size: 11px; color: var(--text-secondary); margin-bottom: 8px;">
        <strong style="color: var(--green);">Bundle: ${truncate(entry.bundleId, 20)}</strong>
      </div>
      <div style="font-size: 11px; color: var(--text-muted);">
        Status: <span style="color: ${statusColor}">${entry.status.toUpperCase()}</span>
      </div>
      <div style="font-size: 11px; color: var(--text-muted); margin-top: 4px;">
        No AI decisions — transaction ${statusMsg}
      </div>
    </div>
  `;
}

function buildDecisionHtml(d, index) {
  const confidencePct = Math.round((d.confidence || 0) * 100);
  const borderColor = d.action === 'abort' ? 'var(--red)'
    : d.action.includes('retry') ? 'var(--yellow)'
    : 'var(--cyan)';
  const barColor = confidencePct > 70 ? 'var(--green)'
    : confidencePct > 40 ? 'var(--yellow)'
    : 'var(--red)';

  const modsHtml = d.modifications
    ? `<div class="ai-modifications"><strong>Modifications:</strong> ${escapeHtml(JSON.stringify(d.modifications))}</div>`
    : '';

  const modelInfo = [
    d.model || 'unknown',
    d.tokensUsed ? `${d.tokensUsed} tokens` : '',
    d.timestamp ? new Date(d.timestamp).toLocaleTimeString() : '',
  ].filter(Boolean).join(' · ');

  return `
    <div class="ai-decision fade-in" style="animation-delay: ${index * 100}ms; border-left-color: ${borderColor};">
      <div class="ai-decision-header">
        <span class="ai-action ${d.action}">${d.action}</span>
        <span class="ai-confidence">
          ${confidencePct}%
          <span class="ai-confidence-bar">
            <span class="ai-confidence-fill" style="width: ${confidencePct}%; background: ${barColor};"></span>
          </span>
        </span>
      </div>
      <div class="ai-reasoning">${escapeHtml(d.reasoning || '')}</div>
      ${modsHtml}
      <div class="ai-model">${modelInfo}</div>
    </div>
  `;
}

function buildNetworkContext(entry) {
  const ctx = entry.networkContext || {};
  return `
    <div class="ai-network-context">
      <div class="ai-network-label">Network Context</div>
      <div class="ai-network-data">
        Skip rate: ${((ctx.skipRate || 0) * 100).toFixed(1)}%<br>
        Avg fee: ${formatNumber(ctx.avgFeeMicrolamports || 0)} μl<br>
        Cluster slot: ${formatNumber(ctx.clusterSlot || 0)}
      </div>
    </div>
  `;
}
