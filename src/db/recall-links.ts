import { messageWindow } from './message-window';
import { compose } from './compose';

type Row = Record<string, unknown>;
type Filters = {project?: string; workspace?: string; account?: string; conversation?: string;
  provider?: string; surface?: string; branch?: string; generation: string};

// Only use bounded literal strings from the visible preview. No paths, URLs,
// commands, or query language are evaluated. Links are candidates, not proof.
function references(text: string) {
  const keys = text.match(/\b[A-Z][A-Z0-9]{0,11}-[0-9]{1,9}\b/g) ?? [];
  const named = text.matchAll(/\b(?:to|in|under|via|into|from|use|see|at|called|named)\s+(?:the\s+)?([\p{L}][\p{L}\d_-]{1,30}(?: [\p{L}][\p{L}\d_-]{1,30})? (?:queue|vault|bucket|channel|board|shelf|lane|folder|group|pool|station|registry|store|alias|room|list|archive|cluster|service|pipeline|team|route|desk|cache|repository))\b/giu);
  const quoted = text.matchAll(/[`“"]([\p{L}\d][\p{L}\d _.-]{2,62})[`”"]/gu);
  return [...keys, ...Array.from(named,m=>m[1]!), ...Array.from(quoted,m=>m[1]!)];
}

export async function relatedRows(home: string, scope: Filters, hits: Row[], find: string,
  role?: string, exclude?: string) {
  const links: Row[] = [];
  if (!scope.project || !scope.account || !scope.workspace || scope.conversation || hits.length>4) return links;
  const terms = new Map<string,string>();
  const seen = new Set(hits.map(h=>h.turn));
  for (const hit of hits) {
    for (const ref of references(String(hit.text))) {
      const term = ref.toLowerCase();
      if (term !== find.toLowerCase() && !terms.has(term)) terms.set(term,String(hit.turn));
      if (terms.size === 2) break;
    }
    if (terms.size === 2) break;
  }
  for (const [term,sourceTurn] of terms) {
    const data = await compose(home, {...scope, limit:6, plan:{
      where:[{field:'text',op:'identifier',value:term},
        ...(role ? [{field:'role',value:role}] : []),
        ...(exclude ? [{field:'text',op:'excludes',value:exclude}] : [])],
      select:['conversation','provider','number','role','originalMessage','date','turn','text'],
    }}, text => messageWindow(text,{find:term}));
    let count = 0;
    for (const row of data.results) {
      if (seen.has(row.turn)) continue;
      seen.add(row.turn);
      links.push({...row,via:term,sourceTurn});
      if (++count === 2) break;
    }
  }
  return links;
}
