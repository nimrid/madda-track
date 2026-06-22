/**
 * Shared utility functions for the dashboard.
 * @module utils
 */

/**
 * Truncate a string to the given length, appending an ellipsis.
 * @param {string} str
 * @param {number} len
 * @returns {string}
 */
export function truncate(str, len) {
  if (!str) return '—';
  return str.length > len ? str.slice(0, len) + '…' : str;
}

/**
 * Format a number with locale-aware thousand separators.
 * @param {number|null|undefined} n
 * @returns {string}
 */
export function formatNumber(n) {
  if (n == null) return '—';
  return n.toLocaleString();
}

/**
 * Format a number into a compact human-readable form (1.2K, 3.4M).
 * @param {number} n
 * @returns {string}
 */
export function formatCompact(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return String(n);
}

/**
 * Escape HTML entities to prevent XSS in dynamic content.
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

/**
 * Convenience shortcut for document.getElementById.
 * @param {string} id
 * @returns {HTMLElement|null}
 */
export function $(id) {
  return document.getElementById(id);
}
