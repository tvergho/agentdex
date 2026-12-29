import { position } from './scoped';

// Offsets refer to the entire cleaned text, never to serialized preview fields.
function boundary(text: string, n: number) {
  return n > 0 && /[\uDC00-\uDFFF]/.test(text[n] ?? '') ? n - 1 : n;
}

function matchStart(text: string, find: string, substring: boolean) {
  const lower = text.toLowerCase();
  const term = find.toLowerCase();
  const index = position(lower, term, !substring);
  if (index < 0) return 0;
  // Lowercasing can expand a character, e.g. capital dotted I.
  if (lower.length === text.length) return index;
  let offset = 0, folded = 0;
  for (const ch of text) {
    folded += ch.toLowerCase().length;
    if (folded > index) break;
    offset += ch.length;
  }
  return offset;
}

export function messageWindow(text: string, opts: { find?: string; substring?: boolean; start?: number; auto?: boolean }) {
  const length = text.length;
  const paging = opts.start !== undefined;
  // The cleaned string is already available. Coalesce contiguous pages
  // before slicing so there is one scoped lookup and one copy of each unit.
  const size = paging ? 2048 * (opts.auto ? 6 : 1) : 320;
  const match = !paging && opts.find && length > size
    ? matchStart(text, opts.find, !!opts.substring) : 0;
  const desired = opts.start ?? match - Math.floor((size - (opts.find?.length ?? 0)) / 2);
  const start = boundary(text, Math.max(0, Math.min(desired, paging ? length : length - size)));
  const end = boundary(text, Math.min(length, start + size));
  const truncated = start > 0 || end < length;
  return {
    text: text.slice(start, end), truncated,
    ...(truncated ? { start, length } : {}),
    ...(end < length ? { nextStart: end } : {}),
    ...(!paging && end < length ? { tail: text.slice(boundary(text, Math.max(end, length - 160))) } : {}),
  };
}
