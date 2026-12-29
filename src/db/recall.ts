import { z } from 'zod';
import { compose, PlanError } from './compose';
import { browse, Query } from './scoped';

const term = z.string().trim().min(1).max(256);
const positive = z.number().int().positive().max(1_000_000);
const request = z.object({
  find: term.optional(), substring: z.boolean().optional(), exclude: term.optional(),
  role: z.enum(['user', 'assistant']).optional(), session: term.optional(), branch: term.optional(),
  at: positive.optional(), around: z.number().int().min(0).max(9).optional(),
  reply: term.optional(), within: z.number().int().min(1).max(100).optional(),
  group: z.enum(['branch', 'provider', 'day', 'chat', 'role']).optional(),
  perChat: positive.optional(), min: positive.optional(), nth: positive.optional(),
  file: term.optional(), events: z.boolean().optional(),
  offset: z.number().int().nonnegative().max(10_000_000).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();
export const Recall = Query.pick({ project: true, workspace: true, account: true, provider: true, surface: true })
  .extend({ requests: z.array(z.union([term, request])).min(1).max(16) }).strict();

type Request = z.infer<typeof request>;
type Scope = Omit<z.infer<typeof Recall>, 'requests'>;
type Row = Record<string, unknown>;

function table(rows: Row[]) {
  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
  return { columns, rows: rows.map(row => columns.map(key => row[key] ?? null)) };
}

async function run(home: string, scope: Scope, q: Request, generation?: string) {
  const { session: conversation, branch, limit = 8, offset = 0 } = q;
  const filters = { ...scope, conversation, branch, generation };
  const page = { ...filters, limit, offset };
  if (q.events || q.file) {
    if (q.find || q.reply || q.at || q.group || q.nth || q.role || q.exclude || q.around || q.within || q.min || q.perChat)
      throw new PlanError('Events take file, session, branch and paging only.');
    let chat: string | undefined;
    if (q.file) {
      const patches = await compose(home, { ...filters, limit: 2, plan: {
        source: 'events', where: [{field:'file',value:q.file}], groupBy:['chat'],
      } });
      page.generation = patches.generation;
      if (patches.total === 1) chat = String(patches.results[0]!.chat);
    }
    const data = await browse(home, 'events', { ...page, chat, file: chat ? undefined : q.file, order: 'oldest' });
    if (!("generation" in data)) throw new PlanError("Sync the profile first.");
    const { results, ...info } = data;
    return { ...info, ...table((results as Row[]).map(({conversation, provider, kind, file, command, callId, exitCode, reference}) =>
      ({conversation, provider, kind, file, command, callId, exitCode, reference}))) };
  }
  if ((q.perChat || q.min) && !q.group) throw new PlanError('Supply group for thresholds.');
  if (q.within && !q.reply) throw new PlanError('Supply reply for within.');
  if (q.group && (q.reply || q.around)) throw new PlanError('Group and reply/around require separate requests.');
  if (q.perChat && q.group === 'chat') throw new PlanError('Use min for group chat.');
  const op = q.substring ? 'contains' : 'identifier';
  const where = [
    ...(q.find ? [{field:'text',op,value:q.find}] : []),
    ...(q.exclude ? [{field:'text',op:'excludes',value:q.exclude}] : []),
    ...(q.role ? [{field:'role',value:q.role}] : []),
    ...(q.at ? [{field:'number',value:q.at}] : []),
  ];
  const group = q.group && (q.perChat
    ? { groupBy:[q.group,'chat'], minCount:q.perChat, regroupBy:[q.group], minGroups:q.min }
    : { groupBy:[q.group], minCount:q.min });
  const follow = q.reply ? { within:q.within ?? 5, where:[
    {field:'role',value:'assistant'}, {field:'text',op,value:q.reply},
  ] } : undefined;
  const data = await compose(home, { ...page, plan: {
    where, nth:q.nth, follow, ...group,
    select: group ? undefined : ['conversation','provider','number','role','originalMessage','date','text',...(q.around ? ['chat'] : [])],
  } }, true);
  const {results, ...info} = data;
  if (q.around) {
    for (const row of results) {
      const number = Number(row.number);
      const nearby = await compose(home, { ...filters, generation:data.generation, chat:row.chat, limit:20,
        plan:{ orderBy:'number', direction:'asc', select:['number','role','originalMessage','text'], where:[
          {field:'number',op:'gte',value:number-q.around},
          {field:'number',op:'lte',value:number+q.around},
          {field:'number',op:'ne',value:number},
        ] } }, true);
      row.neighbors = table(nearby.results);
      delete row.chat;
    }
  }
  return { ...info, ...table(results) };
}

export async function recall(home: string, args: unknown) {
  const { requests, ...scope } = Recall.parse(args);
  const results = [];
  let generation: string | undefined;
  for (const input of requests) {
    const {generation: version, ...answer} = await run(home, scope, typeof input === 'string' ? {find:input} : input, generation);
    if (!version || (generation && generation !== version)) throw new PlanError('Refresh the snapshot.');
    generation = version;
    results.push(answer);
  }
  return {generation, total:results.length, results};
}
