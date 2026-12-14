// Pure geometry: validation, cell keys and which cells a search circle touches. No I/O.

/** Redis GEOADD refuses latitudes beyond this limit. Only used to number the cell rows. */
export const MAX_LAT = 85.05112878;
/**
 * What the service accepts. A member stored exactly at the Redis limit is not found by searches around it
 * (measured with redis 8), so the service stops a little earlier. Nobody drives at 85 degrees north anyway.
 */
export const SERVICE_LAT = 85;
/** The radius Redis uses for its distance formula. */
export const EARTH_RADIUS_M = 6372797.560856;

export function validPoint(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === 'number' && typeof lon === 'number' && Number.isFinite(lat) && Number.isFinite(lon) &&
    Math.abs(lat) <= SERVICE_LAT && lon >= -180 && lon <= 180
  );
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * 180 and -180 are the same meridian, but Redis does not find a member stored at exactly 180 from the
 * western side (measured, see integration test). Storing and searching with -180 avoids it.
 */
export const normLon = (lon: number) => (lon === 180 ? -180 : lon);

const columns = (cellDeg: number) => Math.round(360 / cellDeg);
const column = (lon: number, cellDeg: number) => Math.floor((lon + 180) / cellDeg);
const row = (lat: number, cellDeg: number) => Math.floor((lat + MAX_LAT) / cellDeg);
const key = (x: number, y: number) => `geo:${x}:${y}`;

/** The geo key a position is stored under. */
export const cellKey = (lat: number, lon: number, cellDeg: number) => key(column(normLon(lon), cellDeg), row(lat, cellDeg));

/**
 * Every cell a circle around the point can reach. The longitude span is computed at the latitude
 * of the circle's edge nearest the pole (where a degree is shortest), so the list is generous, never short.
 * Columns wrap around at the 180th meridian.
 */
export function coverCells(lat: number, lon: number, radiusM: number, cellDeg: number): string[] {
  const dLat = radiusM / 111_000; // a bit less than the real 111.2 km per degree: a wider net
  const south = Math.max(-MAX_LAT, lat - dLat);
  const north = Math.min(MAX_LAT, lat + dLat);
  const widest = Math.cos((Math.max(Math.abs(south), Math.abs(north)) * Math.PI) / 180);
  const dLon = dLat / widest;
  const cols = columns(cellDeg);
  lon = normLon(lon);
  const first = Math.floor((lon - dLon + 180) / cellDeg);
  const last = Math.floor((lon + dLon + 180) / cellDeg);
  const xs = new Set<number>();
  for (let x = first; x <= last && xs.size < cols; x++) xs.add(((x % cols) + cols) % cols);
  const keys: string[] = [];
  for (const x of xs) for (let y = row(south, cellDeg); y <= row(north, cellDeg); y++) keys.push(key(x, y));
  return keys;
}
