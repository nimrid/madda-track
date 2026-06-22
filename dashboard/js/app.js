/**
 * App entry point — wires data loading, auto-refresh, and all renderers.
 * @module app
 */

import { $ } from './utils.js';
import { renderStats } from './stats.js';
import { renderTimeline } from './timeline.js';
import { renderAIPanel, renderAIPanelEmpty } from './ai-panel.js';
import { renderChart } from './chart.js';
import { renderLatencyTable } from './table.js';

// ── State ────────────────────────────────────────────────────────
let data = null;
let autoRefresh = true;
let refreshTimer = null;

// ── Clock ────────────────────────────────────────────────────────
function updateClock() {
  const el = $('clock');
  if (el) el.textContent = new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
}

// ── Data loading ─────────────────────────────────────────────────
async function loadData() {
  const dot = $('statusDot');
  try {
    const resp = await fetch('lifecycle.json?t=' + Date.now());
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    data = await resp.json();
    dot.className = 'status-dot';
    dot.title = 'Connected';
    renderAll();
    $('lastUpdate').textContent = `Last update: ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    dot.className = 'status-dot offline';
    dot.title = 'Failed to load: ' + err.message;
    console.error('Failed to load lifecycle data:', err);
    if (!data) showEmptyState();
  }
}

function showEmptyState() {
  $('timelineBody').innerHTML = `
    <div class="ai-empty" style="padding: 60px 20px;">
      <div class="ai-empty-icon">📡</div>
      <div style="margin-bottom: 12px;">No lifecycle data found</div>
      <div style="font-size: 11px; color: var(--text-muted); max-width: 320px; margin: 0 auto;">
        Run <code style="color: var(--green);">npm run dev:submit</code> to generate data,
        then refresh.<br><br>
        Expected: <code style="color: var(--yellow);">logs/lifecycle.json</code>
      </div>
    </div>
  `;
}

// ── Render orchestration ─────────────────────────────────────────
function renderAll() {
  if (!data) return;
  renderStats(data);
  renderTimeline(data.entries, onBundleSelect);
  renderChart(data.entries);
  renderLatencyTable(data.entries);
  renderAIPanelEmpty();
}

function onBundleSelect(idx) {
  if (!data) return;
  renderAIPanel(data.entries[idx]);
}

// ── Auto-refresh ─────────────────────────────────────────────────
function startAutoRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(loadData, 30_000);
}

function toggleAutoRefresh() {
  autoRefresh = !autoRefresh;
  const label = $('refreshLabel');
  const btn = $('refreshBtn');

  if (autoRefresh) {
    btn.classList.add('active');
    label.textContent = 'AUTO 30s';
    startAutoRefresh();
  } else {
    btn.classList.remove('active');
    label.textContent = 'MANUAL';
    if (refreshTimer) clearInterval(refreshTimer);
  }
}

// Expose to onclick attribute in HTML
window.toggleAutoRefresh = toggleAutoRefresh;

// ── Init ─────────────────────────────────────────────────────────
updateClock();
setInterval(updateClock, 1000);
loadData();
startAutoRefresh();
