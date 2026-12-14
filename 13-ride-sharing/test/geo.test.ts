import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cellKey, coverCells, haversineM, MAX_LAT, SERVICE_LAT, validPoint } from '../src/geo.ts';
import { canApply, TRANSITIONS, type Action, type Status } from '../src/state.ts';

test('coordinates: the limits of Redis GEO are the limits of the service', () => {
  assert.ok(validPoint(52.5, 13.4));
  assert.ok(validPoint(SERVICE_LAT, 180) && validPoint(-SERVICE_LAT, -180));
  for (const [lat, lon] of [[85.0001, 0], [MAX_LAT, 0], [85.06, 0], [-85.06, 0], [90, 0], [0, 180.0001], [0, -181], [NaN, 0], [0, Infinity]]) {
    assert.equal(validPoint(lat, lon), false, `${lat},${lon}`);
  }
  assert.equal(validPoint('52', '13'), false);
  assert.equal(validPoint(null, undefined), false);
});

test('a driver on the other side of a cell border is in a searched cell', () => {
  const border = 137 - MAX_LAT; // rows start at -MAX_LAT, so borders are not at whole degrees
  const driver = cellKey(border + 0.0001, 13.4, 1);
  assert.notEqual(driver, cellKey(border - 0.0001, 13.4, 1));
  assert.ok(coverCells(border - 0.0001, 13.4, 500, 1).includes(driver));
  assert.equal(coverCells(border + 0.5, 13.5, 500, 1).length, 1, 'far from every border: one key');
});

test('the 180th meridian: cells wrap around', () => {
  const east = cellKey(10, 179.9995, 1);
  const west = cellKey(10, -179.9995, 1);
  assert.notEqual(east, west);
  assert.ok(coverCells(10, 179.9995, 500, 1).includes(west));
  assert.ok(coverCells(10, -179.9995, 500, 1).includes(east));
  assert.ok(haversineM(10, 179.9995, 10, -179.9995) < 200, 'the distance goes across the meridian too');
  assert.equal(cellKey(10, 180, 1), cellKey(10, -180, 1), 'lon 180 and -180 are one meridian');
});

test('near the poles a degree of longitude is short: the search spans more columns', () => {
  const near = coverCells(85, 10, 10_000, 0.5);
  const equator = coverCells(0, 10.2, 10_000, 0.5);
  assert.ok(near.length > equator.length);
  assert.ok(coverCells(MAX_LAT, 0, 10_000, 1).length < 20);
  assert.ok(coverCells(MAX_LAT, 0, 10_000, 1).every((k) => /^geo:\d+:\d+$/.test(k)), 'no cell above the pole');
});

test('property: every point inside the radius lies in a covered cell', () => {
  let seed = 7;
  const random = () => ((seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32);
  let checked = 0;
  for (const cellDeg of [1, 0.5, 360]) {
    for (let i = 0; i < 3000; i++) {
      const lat = (random() * 2 - 1) * SERVICE_LAT;
      const lon = i % 3 === 0 ? 180 - random() * 0.2 : (random() * 2 - 1) * 180; // a third near the meridian
      const radius = 100 + random() * 9900;
      const bearing = random() * 2 * Math.PI;
      const dist = random() * radius;
      // Move dist metres from the center along a bearing (spherical formula).
      const d = dist / 6372797.56;
      const φ1 = (lat * Math.PI) / 180;
      const φ2 = Math.asin(Math.sin(φ1) * Math.cos(d) + Math.cos(φ1) * Math.sin(d) * Math.cos(bearing));
      const λ = Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(φ1), Math.cos(d) - Math.sin(φ1) * Math.sin(φ2));
      const lat2 = (φ2 * 180) / Math.PI;
      let lon2 = lon + (λ * 180) / Math.PI;
      if (lon2 > 180) lon2 -= 360;
      if (lon2 < -180) lon2 += 360;
      if (!validPoint(lat2, lon2) || haversineM(lat, lon, lat2, lon2) > radius) continue;
      checked++;
      assert.ok(coverCells(lat, lon, radius, cellDeg).includes(cellKey(lat2, lon2, cellDeg)), `${cellDeg}: ${lat},${lon} r=${radius} -> ${lat2},${lon2}`);
    }
  }
  assert.ok(checked > 5000, `only ${checked} samples`);
});

test('state machine: only the forward moves, cancel until pickup', () => {
  const statuses: Status[] = ['requested', 'offered', 'accepted', 'picked_up', 'completed', 'cancelled'];
  const allowed: Record<Action, Status[]> = {
    offer: ['requested'], release: ['offered'], accept: ['offered'], pickup: ['accepted'], complete: ['picked_up'], cancel: ['requested', 'offered', 'accepted'],
  };
  for (const action of Object.keys(TRANSITIONS) as Action[]) {
    for (const s of statuses) assert.equal(canApply(action, s), allowed[action].includes(s), `${action} from ${s}`);
  }
  for (const s of ['completed', 'cancelled'] as Status[]) for (const a of Object.keys(TRANSITIONS) as Action[]) assert.equal(canApply(a, s), false);
});
