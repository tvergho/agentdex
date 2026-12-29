// A row keeps its own identity, match, and paging metadata. Only share text
// from the same turn in this response, never across calls or generations.
type Table = {columns: string[]; rows: unknown[][]};
type Span = {start: number; text: string; row: unknown[]; column: number};
type Passage = {turn: string; start: number; text: string};

export function sharePassages(tables: Table[]) {
  const spans = new Map<string, Span[]>();
  const passages: Passage[] = [];
  function collect({columns, rows}: Table) {
    const turnIndex = columns.indexOf('turn');
    if (turnIndex < 0) return;
    for (const row of rows) {
      const turn = row[turnIndex];
      if (typeof turn !== 'string') continue;
      const neighbors = row[columns.indexOf('neighbors')];
      if (neighbors) collect(neighbors as Table);
      for (const key of ['text', 'tail']) {
        const column = columns.indexOf(key);
        const text = row[column];
        if (typeof text !== 'string' || !text.length) continue;
        const start = key === 'tail' ? Number(row[columns.indexOf('length')]) - text.length
          : Number(row[columns.indexOf('start')] ?? 0);
        if (!spans.has(turn)) spans.set(turn, []);
        spans.get(turn)!.push({start, text, row, column});
      }
    }
  }
  tables.forEach(collect);
  for (const [turn, ranges] of spans) {
    ranges.sort((a,b) => a.start - b.start);
    for (let i = 0; i < ranges.length;) {
      const first = ranges[i]!;
      const start = first.start;
      let text = first.text;
      let original = text.length;
      let j = i + 1;
      while (j < ranges.length && ranges[j]!.start < start + text.length) {
        const next = ranges[j++]!;
        const overlap = start + text.length - next.start;
        original += next.text.length;
        text += next.text.slice(overlap);
      }
      // Avoid paying more for references than for the duplicate itself.
      if (original - text.length > 80 + 44 * (j - i)) {
        const passage = passages.length;
        passages.push({turn, start, text});
        for (let k = i; k < j; k++) {
          const span = ranges[k]!;
          span.row[span.column] = {passage, offset:span.start - start, length:span.text.length};
        }
      }
      i = j;
    }
  }
  return passages;
}
