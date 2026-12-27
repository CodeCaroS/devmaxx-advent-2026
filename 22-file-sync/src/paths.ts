/** Is this a harmless relative path? Asked by the server and, about the server, by every device. */
export function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length < 1 || path.length > 500) return false;
  if (/[\\\0-\x1f:*?"<>|]/.test(path)) return false; // Windows could not store these
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part) && !part.startsWith('.sync'));
}

/** "a/report.txt" -> "a/report (Konflikt laptop 2026-12-21 09-15-00).txt" */
export function conflictPath(path: string, device: string, at: Date) {
  const slash = path.lastIndexOf('/') + 1;
  const dot = path.lastIndexOf('.');
  const cut = dot > slash ? dot : path.length;
  const time = at.toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '-');
  return `${path.slice(0, cut)} (Konflikt ${device} ${time} ${Math.random().toString(36).slice(2, 6)})${path.slice(cut)}`;
}
