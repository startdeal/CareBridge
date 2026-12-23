// A small map for attendance: Admin places the office on it. Map images ("tiles") come straight from the provider set
// on the server (MAP_TILE_URL; OpenStreetMap by default), so:
// - only the tiles in view are requested, at one resolution, and only on the screen that shows the map;
// - each tile keeps the same address, so the browser's cache serves it again instead of asking the provider;
// - tiles send the site's address as Referer (the provider's usage policy asks for it; the app otherwise sends none);
// - the provider's attribution is always shown.
// There is no address search (geocoding), so no requests are made to a geocoding service.
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { MapPin, Minus, Plus } from 'lucide-react';
import { useGet } from './api.ts';
import { Button } from './ui.tsx';

export interface MapConfig { tileUrl: string | null; attribution: string; attributionUrl: string; linkUrl: string | null; maxZoom: number }
/** The map provider from the server; it changes only when the server is restarted with new settings. */
export const useMapConfig = () => useGet<MapConfig>('/attendance/map').data;
/** "Open in map" for a point, or null if the server turned the link off. */
export const mapLink = (c: MapConfig | undefined, lat: number, lon: number) =>
  c?.linkUrl ? c.linkUrl.replaceAll('{lat}', String(lat)).replaceAll('{lon}', String(lon)) : null;

/** "about 340 m", "about 1.2 km", as the server words it. */
export const aboutDistance = (m: number) => (m < 1000 ? `about ${m < 100 ? Math.round(m) : Math.round(m / 10) * 10} m` : `about ${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`);

// ---------- Web Mercator, as every common tile provider uses ----------
const TILE = 256, MIN_ZOOM = 2;
const rad = Math.PI / 180;
function project(lat: number, lon: number, z: number) {
  const size = TILE * 2 ** z, r = Math.max(-85.0511, Math.min(85.0511, lat)) * rad;
  return { x: ((lon + 180) / 360) * size, y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * size };
}
function unproject(x: number, y: number, z: number) {
  const size = TILE * 2 ** z, n = Math.PI - (2 * Math.PI * y) / size;
  return { lat: Math.atan(Math.sinh(n)) / rad, lon: ((((x / size) * 360 - 180) % 360) + 540) % 360 - 180 };
}
const metresPerPixel = (lat: number, z: number) => (156_543.03392 * Math.cos(lat * rad)) / 2 ** z;
/** The closest zoom at which a circle of this radius still fits comfortably in a map this tall. */
export function zoomFor(lat: number, radius: number, height: number, max: number) {
  for (let z = max; z > MIN_ZOOM; z--) if (radius / metresPerPixel(lat, z) <= height * 0.35) return z;
  return MIN_ZOOM;
}

export interface MapView { lat: number; lon: number; z: number }

/**
 * Drag to move, + and − to zoom, click (or tap) to place the point. Arrow keys move it too. With MAP_TILE_URL=none
 * the map shows a plain grid: the point and circle still work, and coordinates can be typed instead.
 */
export function TileMap({ config, view, onView, point, radius, onPick, label }: {
  config: MapConfig | undefined; view: MapView; onView: (v: MapView) => void;
  point: { lat: number; lon: number } | null; radius?: number; onPick?: (p: { lat: number; lon: number }) => void; label: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const drag = useRef<{ id: number; x: number; y: number; cx: number; cy: number; moved: boolean } | null>(null);
  useEffect(() => {
    const ro = new ResizeObserver(([e]) => e && setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, []);

  const maxZoom = config?.maxZoom ?? 19;
  const c = project(view.lat, view.lon, view.z);
  const left = c.x - size.w / 2, top = c.y - size.h / 2, n = 2 ** view.z;
  const tiles: { key: string; url: string; x: number; y: number }[] = [];
  if (config?.tileUrl && size.w) {
    for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + size.w - 1) / TILE); tx++) {
      for (let ty = Math.max(0, Math.floor(top / TILE)); ty <= Math.min(n - 1, Math.floor((top + size.h - 1) / TILE)); ty++) {
        const wx = ((tx % n) + n) % n;
        tiles.push({ key: `${view.z}/${tx}/${ty}`, url: config.tileUrl.replace('{z}', String(view.z)).replace('{x}', String(wx)).replace('{y}', String(ty)), x: tx * TILE - left, y: ty * TILE - top });
      }
    }
  }
  const at = point && project(point.lat, point.lon, view.z);
  const px = at && { x: at.x - left, y: at.y - top, r: radius ? radius / metresPerPixel(point.lat, view.z) : 0 };

  const zoom = (d: number) => onView({ ...view, z: Math.max(MIN_ZOOM, Math.min(maxZoom, view.z + d)) });
  const moveBy = (dx: number, dy: number) => { const p = unproject(c.x + dx, c.y + dy, view.z); onView({ ...view, lat: p.lat, lon: p.lon }); };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button, a')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, cx: c.x, cy: c.y, moved: false };
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    const p = unproject(d.cx - dx, d.cy - dy, view.z);
    onView({ ...view, lat: p.lat, lon: p.lon });
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.id !== e.pointerId || d.moved || !onPick) return;
    const r = box.current!.getBoundingClientRect();
    onPick(unproject(left + (e.clientX - r.left), top + (e.clientY - r.top), view.z));
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowLeft: [-80, 0], ArrowRight: [80, 0], ArrowUp: [0, -80], ArrowDown: [0, 80] }[e.key];
    if (step) { e.preventDefault(); moveBy(step[0]!, step[1]!); }
    else if (e.key === '+' || e.key === '=') zoom(1);
    else if (e.key === '-') zoom(-1);
  };

  return (
    <div ref={box} role="application" aria-label={label} tabIndex={0} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null; }} onKeyDown={key}
      className="relative size-full touch-none select-none overflow-hidden rounded-lg border border-line bg-sunken outline-offset-2 [background-image:linear-gradient(var(--color-line)_1px,transparent_1px),linear-gradient(90deg,var(--color-line)_1px,transparent_1px)] [background-size:32px_32px]"
      style={{ cursor: onPick ? 'crosshair' : 'grab' }}>
      {tiles.map((t) => (
        <img key={t.key} src={t.url} alt="" width={TILE} height={TILE} draggable={false} decoding="async" referrerPolicy="strict-origin-when-cross-origin"
          className="pointer-events-none absolute max-w-none" style={{ left: t.x, top: t.y }} />
      ))}
      {px && (
        <svg className="pointer-events-none absolute inset-0 size-full" aria-hidden>
          {px.r > 0 && <circle cx={px.x} cy={px.y} r={px.r} className="fill-[color-mix(in_oklab,var(--color-accent)_18%,transparent)] stroke-accent" strokeWidth={2} />}
        </svg>
      )}
      {px && <MapPin aria-hidden size={30} strokeWidth={2.25} className="pointer-events-none absolute fill-surface text-accent drop-shadow" style={{ left: px.x - 15, top: px.y - 28 }} />}
      <div className="absolute top-2 right-2 flex flex-col gap-1">
        <Button sm icon={Plus} aria-label="Zoom in" disabled={view.z >= maxZoom} onClick={() => zoom(1)} className="bg-surface" />
        <Button sm icon={Minus} aria-label="Zoom out" disabled={view.z <= MIN_ZOOM} onClick={() => zoom(-1)} className="bg-surface" />
      </div>
      {config && (config.tileUrl
        ? <a href={config.attributionUrl} target="_blank" rel="noopener" className="absolute right-0 bottom-0 rounded-tl bg-surface/85 px-1.5 py-0.5 text-xs text-ink">{config.attribution}</a>
        : <p className="absolute right-0 bottom-0 rounded-tl bg-surface/85 px-1.5 py-0.5 text-xs text-muted">Map images are turned off</p>)}
    </div>
  );
}
