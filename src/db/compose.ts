import { z } from 'zod';
import { clean } from '../adapters/scoped';
import { Query, selectChats, position } from './scoped';
import { indexable, phrase } from './history';

const names = z.enum(['chat', 'conversation', 'project', 'provider', 'branch', 'date', 'day',
  'number', 'role', 'text', 'turn', 'originalMessage', 'messages', 'file', 'kind', 'command', 'exitCode', 'callId', 'reference']);
// Publish the vocabulary once on orderBy. Validate every other reference
// against that same enum without repeating the list throughout tools/list.
const field = z.string().refine((v): v is z.infer<typeof names> => names.safeParse(v).success,
  'Unknown field. See orderBy for names.');
const predicate = z.object({
  field, op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'identifier', 'excludes']).default('eq'),
  value: z.union([z.string().min(1).max(256).refine(s => !s.includes('\0')), z.number().finite()]),
}).strict();
const group = z.array(field).min(1).max(4);
const threshold = z.number().int().positive().max(1_000_000);
const plan = z.object({
  source: z.enum(['messages', 'events', 'conversations']).default('messages'),
  where: z.array(predicate).max(12).optional().describe('AND conditions. For literal message terms use field text and op identifier or contains.'),
  any: z.array(predicate).min(1).max(8).optional().describe('Require at least one of these additional predicates'),
  follow: z.object({
    where: z.array(predicate).min(1).max(6), within: z.number().int().min(1).max(100),
    absent: z.boolean().default(false),
  }).strict().optional().describe('Nearest matching later message in this chat within N positions. Set absent for NOT EXISTS.'),
  orderBy: names.optional().describe('Valid field names for all clauses, subject to source'), direction: z.enum(['asc', 'desc']).default('desc'),
  partitionBy: group.optional().describe('For nth, rank separately within each group'),
  nth: threshold.optional().describe('Keep row N in sorted order, one-based, before aggregation'),
  groupBy: group.optional().describe('Count matching rows by these fields'),
  minCount: threshold.optional(),
  regroupBy: group.optional().describe('Subset of groupBy. Count surviving groups, e.g. groupBy [branch,chat] then regroupBy [branch].'),
  minGroups: threshold.optional(),
  select: z.array(field).min(1).max(10).optional().describe('Fields for ungrouped rows. Text returns up to 320 characters.'),
  countOnly: z.boolean().default(false),
}).strict();
export const Compose = Query.pick({
  project: true, account: true, workspace: true, provider: true, surface: true,
  branch: true, conversation: true, chat: true, limit: true, offset: true
}).extend({
  generation: z.string().optional(), plan,
}).strict();
export class PlanError extends Error { }

type Field = z.infer<typeof field>;
type Predicate = z.infer<typeof predicate>;
type Plan = z.infer<typeof plan>;
type Columns = Partial<Record<Field, string>>;
const identity: Columns = {
  chat: 'c.chat', conversation: 'c.conversation', project: 'c.project',
  provider: 'c.provider', branch: 'c.branch'
};
const fields: Record<Plan['source'], Columns> = {
  conversations: { ...identity, messages: 'c.messages', date: 'c.date', day: 'substr(c.date,1,10)' },
  messages: {
    ...identity, number: 'm.message_index+1', role: 'm.role', text: 'm.content',
    turn: 'm.id', originalMessage: 'm.originalMessage', date: 'm.timestamp', day: 'substr(m.timestamp,1,10)'
  },
  events: {
    ...identity, kind: 'e.kind', command: 'e.command', exitCode: 'e.exitCode', file: 'e.file', callId: 'e.callId',
    reference: 'e.reference', date: 'e.date', day: 'substr(e.date,1,10)'
  },
};
const defaults: Record<Plan['source'], Field[]> = {
  messages: ['conversation', 'number', 'role', 'date', 'originalMessage', 'text', 'turn'],
  events: ['conversation', 'date', 'kind', 'file', 'command', 'exitCode', 'callId', 'reference'],
  conversations: ['conversation', 'project', 'provider', 'branch', 'date', 'messages'],
};

// The only SQL identifiers come from static mappings and validated enums.
// Values, including the complete allowlist, are bound separately on every call.
function compile(p: Plan, allowed: string[], recall: boolean) {
  const columns = fields[p.source];
  const params: Record<string, string | number> = { allowed: JSON.stringify(allowed) };
  let index = 0;
  function bind(v: string | number) {
    const key = 'v' + index++;
    params[key] = v;
    return '@' + key;
  }
  function col(f: Field) {
    const s = columns[f];
    if (!s) throw new PlanError('Field ' + f + ' is unavailable on ' + p.source);
    return s;
  }
  function condition(x: Predicate, later = false) {
    const expr = later ? col(x.field).replaceAll('m.', 'b.') : col(x.field);
    const { op, value } = x;
    if (['contains', 'identifier', 'excludes'].includes(op)) {
      if (typeof value !== 'string' || ['number', 'messages', 'exitCode'].includes(x.field))
        throw new PlanError('Literal match requires a text field and string.');
      const term = value.toLowerCase();
      const match = 'literal(' + expr + ',' + bind(term) + ',' + Number(op === 'identifier') + ')';
      if (op === 'excludes') return 'NOT ' + match;
      if (!later && x.field === 'text' && indexable(term))
        return '(m.rowid IN (SELECT rowid FROM terms WHERE terms MATCH ' + bind(phrase(term)) + ') AND ' + match + ')';
      return match;
    }
    const cmp = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;
    if (!(op in cmp)) throw new PlanError('Unsupported comparison.');
    if (['number', 'messages', 'exitCode'].includes(x.field) !== (typeof value === 'number'))
      throw new PlanError('Use numbers only for number, messages and exitCode.');
    return expr + ' ' + cmp[op as keyof typeof cmp] + ' ' + bind(value);
  }
  const conditions = ['c.chat IN (SELECT value FROM json_each(@allowed))',
    ...(p.where ?? []).map(x => condition(x))];
  if (p.any) conditions.push('(' + p.any.map(x => condition(x)).join(' OR ') + ')');
  const source = {
    messages: ' JOIN messages m ON m.conversation_id=c.chat',
    conversations: '', events: ' JOIN events e ON e.chat=c.chat'
  }[p.source];
  const orderKey = p.orderBy ?? 'date';
  const tie = { messages: 'm.message_index', events: 'e.rowid', conversations: 'c.chat' }[p.source];
  const direction = p.direction === 'asc' ? ' ASC' : ' DESC';
  const sort = col(orderKey) + direction + ',c.chat ASC,' + tie + direction;
  if (p.partitionBy && !p.nth) throw new PlanError('partitionBy requires nth.');
  if ((p.minCount || p.regroupBy) && !p.groupBy) throw new PlanError('Supply groupBy first.');
  if (p.minGroups && !p.regroupBy) throw new PlanError('minGroups requires regroupBy.');
  if (p.select && p.groupBy) throw new PlanError('Grouped output includes group keys and count. Omit select.');
  if (p.regroupBy?.some(f => !p.groupBy!.includes(f))) throw new PlanError('regroupBy must use existing keys.');
  const keys = p.groupBy ?? p.select ?? defaults[p.source];
  if (p.groupBy?.includes('text')) throw new PlanError('Group by metadata, not message bodies.');
  if ([keys, p.regroupBy, p.partitionBy].some(group => group && new Set(group).size !== group.length)) throw new PlanError('Repeated field.');
  // Only the internal recall caller supplies a bounded renderer. Clean before
  // slicing so a redacted span cannot straddle the returned window.
  const preview = recall ? 'm.content' : 'substr(m.content,1,320)';
  const projection = keys.map(f => (f === 'text' && col(f) ? preview : col(f)) + ' AS "' + f + '"');
  if (p.follow) {
    if (p.source !== 'messages') throw new PlanError('follow requires messages.');
    const sub = 'SELECT b.originalMessage FROM messages b WHERE b.conversation_id=m.conversation_id ' +
      'AND b.message_index BETWEEN m.message_index+1 AND m.message_index+' + bind(p.follow.within) +
      ' AND ' + p.follow.where.map(x => condition(x, true)).join(' AND ') + ' ORDER BY b.message_index LIMIT 1';
    if (!recall) conditions.push((p.follow.absent ? 'NOT ' : '') + 'EXISTS (' + sub + ')');
    if (!p.follow.absent && !p.groupBy) projection.push('(' + sub + ') AS followingMessage');
  }
  if (p.nth) {
    const partition = p.partitionBy ? 'PARTITION BY ' + p.partitionBy.map(col).join(',') + ' ' : '';
    projection.push('row_number() OVER (' + partition + 'ORDER BY ' + sort + ') AS _rank');
  }
  const stmt = 'SELECT ' + projection.join(',') + ' FROM chats c' + source + ' WHERE ' + conditions.join(' AND ');
  // Keep the row ordering at the outermost level. An explicit rank is necessary
  // only for per-partition or global nth selection.
  let base = stmt;
  let order = ' ORDER BY ' + sort;
  if (p.nth) {
    base = 'SELECT * FROM (' + stmt + ') WHERE _rank=' + bind(p.nth);
    order = ' ORDER BY ' + keys.map(f => '"' + f + '"').join(',');
  }
  for (const [fields, min] of [[p.groupBy, p.minCount], [p.regroupBy, p.minGroups]] as const) {
    if (!fields) continue;
    const names = fields.map(f => '"' + f + '"').join(',');
    base = 'SELECT ' + names + ',count(*) AS count FROM (' + base + ') GROUP BY ' + names + ' HAVING count(*)>=' + bind(min ?? 1);
    order = ' ORDER BY count DESC,' + names;
  }
  return { base, order, params };
}

export async function compose(home: string, args: unknown, render?: (text: string) => { text: string }) {
  const q = Compose.parse(args);
  const snapshot = await selectChats(home, q);
  if (!snapshot) throw new PlanError('Sync the profile before querying.');
  const { sql, db, selected, gen: generation } = snapshot;
  try {
    if (!sql) throw new PlanError('Run scoped sync to upgrade this snapshot to SQLite.');
    if (q.generation && q.generation !== generation) throw new PlanError('Snapshot changed. Restart pagination.');
    const { base, order, params } = compile(q.plan, selected.map(c => c.id), !!render);
    sql.function('literal', { deterministic: true }, (v: unknown, term: string, exact: number) =>
      Number(typeof v === 'string' && position(v.toLowerCase(), term, !!exact) >= 0));
    const total = sql.prepare('SELECT count(*) FROM (' + base + ')').pluck().get(params) as number;
    const rows = q.plan.countOnly ? [] : sql.prepare(base + order + ' LIMIT @limit OFFSET @offset')
      .all({ ...params, limit: q.limit, offset: q.offset }) as Record<string, unknown>[];
    for (const row of rows) {
      delete row._rank;
      if (typeof row.text === 'string') {
        const text = clean(row.text);
        Object.assign(row, render ? render(text) : { text });
      }
    }
    return {
      generation, total, results: rows,
      nextOffset: !q.plan.countOnly && total > q.offset + q.limit ? q.offset + q.limit : undefined,
      ...(q.plan.source === 'events' ? { coveredChats: selected.filter(c => c.sourceRef.scope!.events).length, selectedChats: selected.length } : {})
    };
  } finally { db.close(); }
}
