import { messageWindow } from './message-window';
import { clean } from '../adapters/scoped';
import { selectChats, position } from './scoped';
import { phrase } from './history';
import { compose, PlanError } from './compose';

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
  return links.length ? links : recurring(home,scope,hits,find,role,exclude);
}

// Use adjacent words only. Never synthesize a phrase across punctuation,
// omitted text or a redaction. Prefer pairs outside the original search.
const filler = new Set(('the and for with from are was were have has had can could should would will ' +
  'this that these those what when where how who why which our their your into after before ' +
  'just now still then please only about they there here been not but also instead btw doing one two them').split(' '));

function pairs(hits: Row[], find: string) {
  const probes = new Map<string,Row>();
  const query = new Set(find.toLowerCase().match(/\p{L}+/gu));
  for (const hit of hits) {
    const words = [...String(hit.text).toLowerCase().matchAll(/[\p{L}\p{N}_]+/gu)];
    for (let i = words.length - 1; i > 0; --i) {
      const a = words[i-1]!, b = words[i]!;
      if (b.index! !== a.index! + a[0].length + 1 || a.input![b.index! - 1] !== ' ') continue;
      if ([a[0], b[0]].some(w => !/^\p{L}{2,28}$/u.test(w) || filler.has(w) || query.has(w))) continue;
      const term = a[0] + ' ' + b[0];
      if (term.length >= 6 && !probes.has(term)) probes.set(term,hit);
    }
  }
  return [...probes].slice(0,8);
}

async function recurring(home: string, scope: Filters, hits: Row[], find: string,
  role?: string, exclude?: string): Promise<Row[]> {
  const probes = pairs(hits,find);
  if (!probes.length) return [];
  const snapshot = await selectChats(home,scope);
  if (!snapshot) throw new PlanError('Sync the profile before querying.');
  const {db,sql,gen,selected} = snapshot;
  try {
    if (gen !== scope.generation || !sql) throw new PlanError('Snapshot changed. Restart pagination.');
    // Stop at the sixth scoped occurrence. Avoid counting or sorting common
    // phrases across the archive. Substring collisions can only reduce recall.
    const lookup = sql.prepare(
      'SELECT c.conversation,c.provider,m.message_index+1 AS number,m.role,m.originalMessage,' +
      ' m.timestamp AS date,m.id AS turn,m.content AS text FROM terms ' +
      'CROSS JOIN messages m ON m.rowid=terms.rowid JOIN chats c ON c.chat=m.conversation_id ' +
      'WHERE terms MATCH ? AND c.chat IN (SELECT value FROM json_each(?)) ' +
      'AND (? IS NULL OR m.role=?) LIMIT 6');
    const allowed = JSON.stringify(selected.map(c => c.id));
    const candidates = new Map<unknown,{row:Row; score:number}>();
    for (const [term,source] of probes) {
      const rows = lookup.all(phrase(term),allowed,role ?? null,role ?? null) as Row[];
      if (rows.length >= 6) continue;
      const matches = rows.filter(row => {
        if (hits.some(h => h.turn === row.turn) ||
            (row.provider === source.provider && row.conversation === source.conversation)) return false;
        const lower = String(row.text).toLowerCase();
        return position(lower,term,true) >= 0 && (!exclude || !lower.includes(exclude.toLowerCase()));
      });
      const words = new Set(String(source.text).toLowerCase().match(/\p{L}{3,}/gu));
      const ranked = matches.map(row => {
        const preview = messageWindow(clean(String(row.text)),{find:term});
        const text = preview.text.toLowerCase();
        const shared = [...new Set(text.match(/\p{L}{3,}/gu))].filter(w =>
          words.has(w) && !filler.has(w) && !term.split(' ').includes(w)).length;
        // Discount a conflicting example context, even if it repeats
        // more of the surrounding boilerplate than the real handoff.
        const example = /\b(demo|mock|sample|sandbox|example|training|tutorial|prototype)\b/;
        const mismatch = example.test(text) && !example.test(String(source.text).toLowerCase());
        const unrelated = /\b(unrelated|different (?:thing|project)|namesake)\b/.test(text);
        const score = shared * 3 + Number(text.startsWith(term)) - matches.length
          - (mismatch || unrelated ? 10 : 0);
        const candidate: Row = {...row,...preview,via:term,sourceTurn:source.turn};
        return {row:candidate,score};
      }).sort((a,b) => b.score-a.score);
      const best = ranked[0];
      if (!best || best.score < -4 || best.score === ranked[1]?.score) continue;
      if ((candidates.get(best.row.turn)?.score ?? -Infinity) < best.score)
        candidates.set(best.row.turn,best);
    }
    return [...candidates.values()].sort((a,b)=>b.score-a.score).slice(0,2).map(c=>c.row);
  } finally { db.close(); }
}
