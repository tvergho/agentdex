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

export function messageWindow(text: string, opts: { find?: string; substring?: boolean; start?: number; auto?: boolean; byteLimit?: number }) {
  const length = text.length;
  const paging = opts.start !== undefined;
  // The cleaned string is already available. Coalesce contiguous pages
  // before slicing so there is one scoped lookup and one copy of each unit.
  const size = paging ? 2048 * (opts.auto ? 6 : 1) : 320;
  const match = !paging && opts.find && length > size
    ? matchStart(text, opts.find, !!opts.substring) : 0;
  const desired = opts.start ?? match - Math.floor((size - (opts.find?.length ?? 0)) / 2);
  const start = boundary(text, Math.max(0, Math.min(desired, paging ? length : length - size)));
  let end = boundary(text, Math.min(length, start + size));
  // Count JSON escaping as well as multibyte characters. Leave room for the row metadata.
  if (paging && opts.byteLimit !== undefined) {
    const fits = (n: number) => Buffer.byteLength(JSON.stringify(text.slice(start, boundary(text,n)))) <= opts.byteLimit!;
    if (!fits(end)) {
      let low = start, high = end;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (fits(mid)) low = mid;
        else high = mid;
      }
      end = boundary(text, low);
    }
  }
  const truncated = start > 0 || end < length;
  return {
    text: text.slice(start, end), truncated,
    ...(truncated ? { start, length } : {}),
    ...(end < length ? { nextStart: end } : {}),
    ...(!paging && end < length ? { tail: text.slice(boundary(text, Math.max(end, length - 160))) } : {}),
  };
}
