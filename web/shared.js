import { createElement } from 'lucide';
export const $ = (id) => document.getElementById(id);
export const icon = (shape, size = 17) => {
  const svg = createElement(shape);
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true');
  return svg.outerHTML;
};
export const escape = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
export const short = (id) => (id ? '#' + id.slice(0, 6).toUpperCase() : '—');
export const clock = (d) => new Date(d).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' });
export const label = (s) => (s ? s[0] + s.slice(1).toLowerCase().replaceAll('_', ' ') : '—');
export const active = (o) => !['DELIVERED', 'CANCELLED'].includes(o.status);
export const attributes = (pairs) =>
  '<dl>' + pairs.map(([k, v]) => `<dt>${k}</dt><dd>${escape(v ?? '—')}</dd>`).join('') + '</dl>';
export const availability = (r) => (r.active ? 'On delivery' : r.reserved ? 'Reserved' : 'Idle');
export const tones = { 'On delivery': 'blue', Reserved: 'orange', Idle: 'green', Restaurant: 'coral' };
