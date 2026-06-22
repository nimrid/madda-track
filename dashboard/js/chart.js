/**
 * Tip market SVG bar chart renderer.
 * @module chart
 */

import { formatCompact, $ } from './utils.js';

/** Chart layout constants */
const PAD = { left: 50, right: 10, top: 20, bottom: 30 };
const SVG_W = 340;
const SVG_H = 170;
const CHART_W = SVG_W - PAD.left - PAD.right;
const CHART_H = SVG_H - PAD.top - PAD.bottom;

/**
 * Render the tip market bar chart.
 * @param {Array} entries - Array of lifecycle log entries.
 */
export function renderChart(entries) {
  const last = entries.slice(-15);
  $('chartRange').textContent = `last ${last.length}`;

  const svg = $('tipChart');

  if (last.length === 0) {
    svg.innerHTML = `
      <text x="50%" y="50%" text-anchor="middle" fill="#555"
            font-family="var(--font-data)" font-size="12">
        No data yet
      </text>`;
    return;
  }

  const maxTip = Math.max(...last.map(e => e.tipAmountLamports), 1000);
  const barW = Math.max(Math.floor(CHART_W / last.length) - 4, 6);

  const parts = [];
  parts.push(`<svg viewBox="0 0 ${SVG_W} ${SVG_H}" preserveAspectRatio="xMidYMid meet">`);

  // Grid lines + Y-axis labels
  for (let i = 0; i <= 4; i++) {
    const y = PAD.top + (CHART_H / 4) * i;
    const val = Math.round(maxTip * (1 - i / 4));
    parts.push(`<line x1="${PAD.left}" y1="${y}" x2="${SVG_W - PAD.right}" y2="${y}" class="chart-grid"/>`);
    parts.push(`<text x="${PAD.left - 6}" y="${y + 3}" class="chart-label" text-anchor="end">${formatCompact(val)}</text>`);
  }

  // Axes
  parts.push(`<line x1="${PAD.left}" y1="${PAD.top}" x2="${PAD.left}" y2="${SVG_H - PAD.bottom}" class="chart-axis"/>`);
  parts.push(`<line x1="${PAD.left}" y1="${SVG_H - PAD.bottom}" x2="${SVG_W - PAD.right}" y2="${SVG_H - PAD.bottom}" class="chart-axis"/>`);

  // Bars
  last.forEach((entry, i) => {
    const slotW = CHART_W / last.length;
    const x = PAD.left + slotW * i + (slotW - barW) / 2;
    const h = (entry.tipAmountLamports / maxTip) * CHART_H;
    const y = PAD.top + CHART_H - h;
    const fill = entry.status === 'success' ? 'var(--green-dim)' : 'var(--red-dim)';
    const hover = entry.status === 'success' ? 'var(--green)' : 'var(--red)';

    parts.push(`
      <rect class="chart-bar" x="${x}" y="${y}" width="${barW}" height="${h}"
            fill="${fill}" rx="2"
            onmouseover="this.setAttribute('fill','${hover}')"
            onmouseout="this.setAttribute('fill','${fill}')">
        <title>#${i + 1}: ${entry.tipAmountLamports} lamp (${entry.status})</title>
      </rect>
    `);

    if (h > 15) {
      parts.push(`<text x="${x + barW / 2}" y="${y - 4}" class="chart-value">${formatCompact(entry.tipAmountLamports)}</text>`);
    }

    parts.push(`<text x="${x + barW / 2}" y="${SVG_H - PAD.bottom + 14}" class="chart-label" text-anchor="middle">#${i + 1}</text>`);
  });

  parts.push('</svg>');
  svg.innerHTML = parts.join('');
}
