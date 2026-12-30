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
    const origin = String(hits.find(hit => hit.turn === sourceTurn)!.text).toLowerCase();
    let count = 0;
    for (const row of data.results) {
      if (seen.has(row.turn)) continue;
      if (!compatibleSubject(origin,String(row.text).toLowerCase(),term)) continue;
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
  'just now still then please only about they there here been not but also instead btw doing one two them ' +
  'am an as at be by do go he if in is it me my no of on or so to up us we you out off under over ' +
  'its too all put via use get got any more than again another new old fixed done called').split(' '));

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
      // Expand from a naming or routing cue, not from a later result
      // mentioning the label. This also avoids probing arbitrary word pairs.
      const prefix = a.input!.slice(Math.max(0, a.index! - 64), a.index);
      if (!namesLabel(prefix) && !/\b(?:to|with|under|into|via|at|of|using|see|ask|try|is|was|are|were|use|by|on|in)\s+(?:the )?$|[:=–—]\s*$/.test(prefix)) continue;
      if (term.length >= 6 && !probes.has(term)) probes.set(term,hit);
    }
  }
  return [...probes].slice(0,8);
}

// A rare pair is only a retrieval key. Require independent support in the
// visible snippets before presenting it as a potential cross-chat reference.
function contextWords(text: string, term: string) {
  const pair = new Set(term.split(' '));
  const words = text.match(/\p{L}{3,}/gu) ?? [];
  return new Set(words.filter(w => !pair.has(w) && !filler.has(w)));
}

function namesLabel(prefix: string) {
  return /\b(call(?:s|ed)?|named|aka|nickname[ds]?|known as|refer(?:s|red)? to|meant by|tracked as|filed under)\b[^.!?\n]{0,42}$/.test(prefix);
}

// A shared label, test environment or outcome isn't a device identifier.
// Compare only the cleaned previews. A model mismatch overrides text overlap.
const pending = /\b(pending|awaiting|waiting|unconfirmed|unverified|simulat(?:ed|or)|lab|needs? (?:consent|approval|verification)|not yet)\b/;
const outcome = /\b(pass(?:ed|es)|failed|verified|confirmed|approved|cleared|granted|validated|signed off|green light|go ahead)\b/;
const generic = new Set(('field bench lab test tests testing trial result results status pending waiting ' +
  'awaiting simulator simulated real actual passed verified failed confirmed approval permission ' +
  'approved worked working works run runs running check checked report reports team crew device ' +
  'called named known filed tracked version build release model').split(' '));

function subjects(text: string, term: string, leadingOnly = false) {
  const ids = new Set<string>(), pairs = new Set<string>();
  let previous = '', end = -1;
  const input = text.replaceAll(term, ' / ');
  for (const match of input.matchAll(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu)) {
    const word = match[0], start = match.index!;
    if (/^\p{L}{1,12}[-_]?\d+[\p{L}\p{N}]*$/u.test(word)) ids.add(word);
    const content = /^\p{L}{2,}$/u.test(word) && !filler.has(word) && !generic.has(word);
    if (content && previous && /^[\s-]+$/.test(input.slice(end,start))) {
      pairs.add(previous+' '+word);
    } else if (leadingOnly && pairs.size) {
      // A later phrase may describe the test environment.
      break;
    }
    previous = content ? word : '';
    end = start + word.length;
  }
  return {ids,pairs};
}

function compatibleSubject(source: string, target: string, term: string) {
  // Explicit ticket IDs already label an issue. For human-readable labels,
  // require independent evidence when matching a pending check or test result.
  if (/^[a-z][a-z0-9]{0,11}-\d{1,9}$/.test(term)) return true;
  if (!pending.test(source) && !outcome.test(target)) return true;
  const a = subjects(source,term), b = subjects(target,term);
  if (a.ids.size && b.ids.size) return [...a.ids].some(id => b.ids.has(id));
  // Only match text before the first test condition, even if the subject
  // is a single word. Otherwise the condition itself can become the anchor.
  const [head] = source.split(/\b(?:pending|awaiting|waiting|during|after|before|through|under|while|needs?|passed|failed|tested|survived|worked)\b|[.!?;\n]/,1);
  if (!head) return false;
  const anchor = subjects(head.slice(head.lastIndexOf(':') + 1),term,true);
  return [...anchor.pairs].some(pair => b.pairs.has(pair));
}

function support(source: string, text: string, term: string) {
  const example = /\b(demo|mock|sample|sandbox|example|training|tutorial|prototype)\b/;
  if ((example.test(text) && !example.test(source)) ||
      /\b(unrelated|different (?:thing|project)|namesake)\b/.test(text)) return 0;
  const start = position(text, term, true);
  if (start < 0 || !compatibleSubject(source,text,term)) return 0;
  const words = contextWords(source, term);
  const shared = [...contextWords(text, term)].filter(word => words.has(word)).length;
  // Nicknames can completely replace the original wording. Allow that
  // only for a label introduction paired with a concrete status update.
  const before = source.slice(0, source.indexOf(term)).slice(-64);
  const introduces = namesLabel(before);
  const update = start === 0 &&
    /\b(fixed|resolved|closed|sorted|repaired|shipped|merged|passed|reverted|verified|rolled back|deployed|replaced|restored|reran|replayed|tested)\b/.test(text.slice(term.length,term.length+100));
  if (!shared && !(introduces && update)) return 0;
  return 3 * shared + Number(introduces && update) + Number(start === 0);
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
        if (row.provider === source.provider && row.conversation === source.conversation) return false;
        const lower = String(row.text).toLowerCase();
        return position(lower,term,true) >= 0 && (!exclude || !lower.includes(exclude.toLowerCase()));
      });
      const origin = String(source.text).toLowerCase();
      const ranked = matches.map(row => {
        const preview = messageWindow(clean(String(row.text)),{find:term});
        const score = support(origin,preview.text.toLowerCase(),term);
        const candidate: Row = {...row,...preview,via:term,sourceTurn:source.turn};
        return {row:candidate,score};
      }).sort((a,b) => b.score-a.score);
      const best = ranked[0];
      if (!best || !best.score || best.score === ranked[1]?.score) continue;
      // When the strongest match is already visible, don't promote a
      // weaker namesake just to fill a result slot.
      if (hits.some(hit => hit.turn === best.row.turn)) continue;
      if ((candidates.get(best.row.turn)?.score ?? -Infinity) < best.score)
        candidates.set(best.row.turn,best);
    }
    return [...candidates.values()].sort((a,b)=>b.score-a.score).slice(0,2).map(c=>c.row);
  } finally { db.close(); }
}
