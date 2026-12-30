// Admin: the office area. Once set, employees can punch in and out only within its radius (checked by the
// server on every punch). Only Admin reaches this screen and the API behind it.
import { useState } from 'react';
import { Crosshair, MapPin, MapPinOff, Pencil } from 'lucide-react';
import { api, useAction, useGet, type OfficeSettings } from '../api.ts';
import { aboutDistance, mapLink, TileMap, useMapConfig, zoomFor, type MapConfig, type MapView } from '../map.tsx';
import { Button, Field, fmtTime, Load } from '../ui.tsx';

const MAP_HEIGHT = 320;
const coord = (s: string, max: number) => { const n = Number(s); return s.trim() !== '' && Number.isFinite(n) && Math.abs(n) <= max ? n : null; };

export function OfficeLocation() {
  const q = useGet<OfficeSettings>('/attendance/office');
  const map = useMapConfig();
  // A fresh form whenever a save comes back, so it shows what is stored (and leaves editing).
  return <Load q={q} rows={4}>{(d) => <OfficeForm key={d.office?.updatedAt ?? 'none'} d={d} map={map} />}</Load>;
}

function OfficeForm({ d, map }: { d: OfficeSettings; map: MapConfig | undefined }) {
  const o = d.office, lim = d.limits;
  const stored = () => ({ latitude: o ? String(o.latitude) : '', longitude: o ? String(o.longitude) : '', radius: String(o?.radius ?? 200), accuracy: String(o?.maxAccuracy ?? lim.maxAccuracy) });
  const storedView = (): MapView => (o ? { lat: o.latitude, lon: o.longitude, z: zoomFor(o.latitude, o.radius, MAP_HEIGHT, map?.maxZoom ?? 19) } : { lat: 20, lon: 0, z: 2 });
  // A saved office is shown as it is; Edit opens the form. With none saved yet, the form is open from the start.
  const [editing, setEditing] = useState(!o);
  const [v, set] = useState(stored);
  const [view, setView] = useState<MapView>(storedView);
  const [here, setHere] = useState<{ s: 'finding' } | { s: 'ok'; accuracy: number } | { s: 'error'; message: string } | null>(null);
  const lat = coord(v.latitude, 90), lon = coord(v.longitude, 180), radius = Number(v.radius), accuracy = Number(v.accuracy);
  const radiusOk = Number.isInteger(radius) && radius >= lim.radiusMin && radius <= lim.radiusMax;
  const accuracyOk = Number.isInteger(accuracy) && accuracy >= lim.accuracyMin && accuracy <= lim.accuracyMax;
  const point = lat !== null && lon !== null ? { lat, lon } : null;
  const changed = !o || o.latitude !== lat || o.longitude !== lon || o.radius !== radius || o.maxAccuracy !== accuracy;

  const place = (p: { lat: number; lon: number }) => set((x) => ({ ...x, latitude: p.lat.toFixed(6), longitude: p.lon.toFixed(6) }));
  const centre = (p: { lat: number; lon: number }, r = radiusOk ? radius : 200) => setView({ lat: p.lat, lon: p.lon, z: zoomFor(p.lat, r, MAP_HEIGHT, map?.maxZoom ?? 19) });
  const useMine = () => {
    if (!navigator.geolocation) { setHere({ s: 'error', message: 'This device has no location.' }); return; }
    setHere({ s: 'finding' });
    navigator.geolocation.getCurrentPosition(
      (p) => { const at = { lat: p.coords.latitude, lon: p.coords.longitude }; place(at); centre(at); setHere({ s: 'ok', accuracy: p.coords.accuracy }); },
      (e) => setHere({ s: 'error', message: e.code === e.PERMISSION_DENIED ? 'Location permission is blocked for this site. Allow it, or place the office on the map or type its coordinates.' : 'Your location could not be found. Place the office on the map or type its coordinates.' }),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 },
    );
  };
  const cancel = () => { set(stored()); setView(storedView()); setHere(null); save.reset(); setEditing(false); };
  const save = useAction(() => api.put<OfficeSettings>('/attendance/office', { latitude: lat, longitude: lon, radius, maxAccuracy: accuracy }), { done: 'Office location saved', quiet: true });
  const e = save.error?.fields ?? {};
  const link = o && mapLink(map, o.latitude, o.longitude);

  return (
    <div className="space-y-6 pt-6">
      <section aria-label="Current office area" className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 rounded-lg border border-line bg-surface px-4 py-4 sm:px-5">
        {o ? (
          <div className="min-w-0 space-y-1">
            <p className="flex items-center gap-2 font-medium"><MapPin size={16} className="text-accent" />Punches are accepted only within {o.radius.toLocaleString()} m of the office</p>
            <p className="num text-sm text-muted">
              Office at {o.latitude.toFixed(6)}, {o.longitude.toFixed(6)}
              {link && <> · <a className="link" href={link} target="_blank" rel="noopener">Open in map</a></>}
            </p>
            <p className="text-sm text-muted">Required accuracy: within {o.maxAccuracy.toLocaleString()} m</p>
            {o.updatedAt && <p className="text-sm text-muted">Last changed {fmtTime(o.updatedAt)}{o.updatedBy && ` by ${o.updatedBy.name}`}</p>}
            {editing && <p className="text-sm font-medium text-wait">Editing: nothing changes until you save.</p>}
          </div>
        ) : (
          <div className="space-y-1">
            <p className="flex items-center gap-2 font-medium"><MapPinOff size={16} className="text-wait" />No office location set</p>
            <p className="text-sm text-muted">Employees can punch in and out from anywhere until you set one. Once it is set, each punch must be made within the radius, with location turned on.</p>
          </div>
        )}
        {o && !editing && <Button icon={Pencil} onClick={() => setEditing(true)}>Edit location</Button>}
      </section>

      <div className={editing ? 'grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(280px,340px)]' : ''}>
        <div className="space-y-2">
          <div style={{ height: MAP_HEIGHT }}>
            <TileMap config={map} view={view} onView={setView} point={point} radius={radiusOk ? radius : undefined} onPick={editing ? place : undefined}
              label={editing ? 'Office location map. Click or tap to place the office; drag to move the map.' : 'Office location map, showing the office and its radius.'} />
          </div>
          <p className="text-sm text-muted">{editing ? 'Click or tap the map to place the office. Drag to move the map; use + and − to zoom.' : 'The circle is the area punches are accepted in. Drag to move the map; use + and − to zoom.'}</p>
        </div>

        {editing && <form noValidate className="space-y-5" onSubmit={(x) => { x.preventDefault(); save.mutate(); }}>
          <div className="space-y-2">
            <Button icon={Crosshair} busy={here?.s === 'finding'} onClick={useMine}>Use my current location</Button>
            <div aria-live="polite" className="text-sm">
              {here?.s === 'ok' && <p className={here.accuracy > lim.maxAccuracy ? 'text-wait' : 'text-muted'}>Placed at your location (precise to {aboutDistance(here.accuracy)}).{here.accuracy > lim.maxAccuracy && ' That is not very precise: check the point on the map.'}</p>}
              {here?.s === 'error' && <p className="text-wait">{here.message}</p>}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Latitude" required error={e.latitude}>{(p) => <input {...p} className="input num" inputMode="decimal" placeholder="12.971600" value={v.latitude} onChange={(x) => set({ ...v, latitude: x.target.value })} onBlur={() => point && centre(point)} />}</Field>
            <Field label="Longitude" required error={e.longitude}>{(p) => <input {...p} className="input num" inputMode="decimal" placeholder="77.594600" value={v.longitude} onChange={(x) => set({ ...v, longitude: x.target.value })} onBlur={() => point && centre(point)} />}</Field>
          </div>
          <Field label="Permitted radius (metres)" required error={e.radius} hint={`${lim.radiusMin.toLocaleString()} to ${lim.radiusMax.toLocaleString()} m. Phone locations are often off by 10–50 m, so leave some room.`}>
            {(p) => <input {...p} type="number" className="input num" min={lim.radiusMin} max={lim.radiusMax} step={10} value={v.radius} onChange={(x) => set({ ...v, radius: x.target.value })} />}
          </Field>
          <Field label="Required accuracy (metres)" required error={e.maxAccuracy} hint={`${lim.accuracyMin} to ${lim.accuracyMax} m, apart from the radius. Phones usually reach 10–30 m. Laptops have no GPS and often reach only 100–250 m.`}>
            {(p) => <input {...p} type="number" className="input num" min={lim.accuracyMin} max={lim.accuracyMax} step={10} value={v.accuracy} onChange={(x) => set({ ...v, accuracy: x.target.value })} />}
          </Field>
          {accuracyOk && accuracy > lim.maxAccuracy && <p className="text-sm text-muted">A location less precise than {lim.maxAccuracy} m will count only if the person is inside the radius even when it is wrong by that much.{radiusOk && radius < accuracy + lim.maxAccuracy && ' With this small a radius, few of them will.'}</p>}
          {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
          <p className="text-sm text-muted">Applies from the next punch of every employee, in and out. {accuracyOk && <>A location less precise than {accuracy} m is refused. </>} Days already recorded are not changed.</p>
          <div className="flex flex-wrap gap-2">
            <Button kind="primary" type="submit" busy={save.isPending} disabled={!point || !radiusOk || !accuracyOk || !changed}>{o ? 'Save changes' : 'Save office location'}</Button>
            {o && <Button kind="ghost" onClick={cancel} disabled={save.isPending}>Cancel</Button>}
          </div>
        </form>}
      </div>
    </div>
  );
}
