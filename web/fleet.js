import L from 'leaflet';
import { Motorbike, Utensils, LocateFixed, Expand, Shrink } from 'lucide';
import { $, icon, short, tones, availability, active } from './shared';

export function createFleet() {
  const map = L.map('map', { scrollWheelZoom: false, attributionControl: false }).setView(
    [21.171, 72.806],
    13,
  );
  L.control.attribution({ prefix: false }).addTo(map);
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  }).addTo(map);
  const warning = L.control({ position: 'topleft' });
  warning.onAdd = () => {
    const el = L.DomUtil.create('div', 'tileWarning');
    el.textContent = 'Street map unavailable · live positions only';
    return el;
  };
  tiles.on('tileerror', () => warning.addTo(map)).on('tileload', () => warning.remove());
  const pins = new Map();
  let lastRun,
    fitted = false;
  function fit() {
    if (!pins.size) return;
    map.fitBounds(
      [...pins.values()].map((m) => m.getLatLng()),
      { padding: [32, 32], maxZoom: 15, animate: false },
    );
    fitted = true;
  }
  map.on('resize', fit);
  $('legend').innerHTML = Object.entries(tones)
    .map(([k, c]) => `<span class="key ${c}">${k}</span>`)
    .join('');
  $('locate').innerHTML = icon(LocateFixed, 18);
  $('locate').onclick = fit;
  $('expand').innerHTML = icon(Expand);
  const box = document.querySelector('.mapBox');
  $('expand').onclick = () => {
    const large = box.classList.toggle('large');
    $('expand').innerHTML = icon(large ? Shrink : Expand);
    $('expand').title = large ? 'Collapse map' : 'Expand map';
    $('expand').setAttribute('aria-label', $('expand').title);
    map.invalidateSize();
    fit();
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && box.classList.contains('large') && !$('modal').open) $('expand').click();
  });
  return ({ orders, riders, simulation }) => {
    map.invalidateSize();
    const live = orders.filter(active);
    const shops = new Map((live.length ? live : orders).map((o) => [o.restaurant_id, o]));
    const keep = new Set();
    function upsert(id, point, type, info) {
      const shop = type === 'Restaurant';
      const marker =
        pins.get(id) ??
        L.marker(point, { title: type + ' ' + short(id), zIndexOffset: shop ? 0 : 300 }).bindPopup(info);
      if (marker.tone !== type) {
        marker.setIcon(
          L.divIcon({
            className: 'fleet',
            iconSize: [32, 32],
            popupAnchor: [0, -16],
            html: `<span class="pin ${tones[type]} ${shop ? 'shop' : ''}">${icon(shop ? Utensils : Motorbike, 17)}</span>`,
          }),
        );
        marker.tone = type;
      }
      marker.setLatLng(point).setPopupContent(info);
      if (!pins.has(id)) marker.addTo(map);
      pins.set(id, marker);
      keep.add(id);
    }
    for (const [id, o] of shops)
      upsert(
        id,
        o,
        'Restaurant',
        `<b>Restaurant ${short(id)}</b><br>${live.filter((x) => x.restaurant_id === id).length} active orders`,
      );
    for (const r of riders)
      upsert(
        r.id,
        r,
        availability(r),
        `<b>Rider ${short(r.id)}</b><br>${availability(r)} · ${r.active} active · ${r.reserved} reserved
      <button data-rider="${r.id}">View workload ›</button>`,
      );
    for (const [id, m] of pins)
      if (!keep.has(id)) {
        m.remove();
        pins.delete(id);
      }
    const run = simulation.demo_orders[0];
    if (!fitted || run !== lastRun) fit();
    lastRun = run;
  };
}
