/** Is this a harmless relative path? Asked by the server and, about the server, by every device. */
export function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length < 1 || path.length > 500) return false;
  if (/[\\\0-\x1f:*?"<>|]/.test(path)) return false; // Windows could not store these
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part) && !part.startsWith('.sync'));
}

/** "a/report.txt" -> "a/report (Konflikt laptop 2026-12-21 09-15-00).txt". A name that would get too long is cut. */
export function conflictPath(path: string, device: string, at: Date): string {
  const slash = path.lastIndexOf('/') + 1;
  const [folder, name] = [path.slice(0, slash), path.slice(slash)];
  const dot = name.lastIndexOf('.');
  const cut = dot > 0 && name.length - dot <= 20 ? dot : name.length;
  const time = at.toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '-');
  const end = ` (Konflikt ${device} ${time} ${Math.random().toString(36).slice(2, 6)})${name.slice(cut)}`;
  const stem = [...name.slice(0, cut)]; // whole characters
  // File systems take 255 bytes for a name, validPath 500 characters for all of it.
  const fits = () => Buffer.byteLength(stem.join('') + end) <= 255 && folder.length + stem.join('').length + end.length <= 500;
  while (stem.length > 1 && !fits()) stem.pop();
  return fits() || !folder ? folder + stem.join('') + end : conflictPath(name, device, at); // very deep: goes to the top
}
