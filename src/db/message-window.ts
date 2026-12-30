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

// Scan the cleaned message once. Map only the requested page back to original
// UTF-16 offsets, including when case folding expands a character.
export function findWindows(text: string, find: string, substring: boolean, offset: number, limit: number) {
  const folded = text.toLowerCase();
  const term = find.toLowerCase();
  const hits: {start: number; end: number}[] = [];
  let total = 0;
  for (let i = position(folded, term, !substring); i >= 0;
    i = position(folded, term, !substring, i + term.length)) {
    if (total >= offset && hits.length < limit) hits.push({start:i, end:i + term.length});
    total++;
  }
  if (hits.length && folded.length !== text.length) {
    let mapped = 0, original = 0;
    const translate = (n: number, end: boolean) => {
      while (mapped < n) {
        const ch = String.fromCodePoint(text.codePointAt(original)!);
        const next = mapped + ch.toLowerCase().length;
        if (next > n && !end) break;
        mapped = next;
        original += ch.length;
      }
      return original;
    };
    for (const hit of hits) {
      hit.start = translate(hit.start,false);
      hit.end = translate(hit.end,true);
    }
  }
  const windows = hits.map(({start:matchStart,end:matchEnd}) => {
    const start = boundary(text, Math.max(0,matchStart-128));
    const end = boundary(text, Math.min(text.length,matchEnd+128));
    return {text:text.slice(start,end), start, matchStart, matchEnd, length:text.length,
      truncated:start>0 || end<text.length};
  });
  return {windows, total, nextOffset:total>offset+limit ? offset+limit : undefined};
}
