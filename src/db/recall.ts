import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { compose, PlanError } from './compose';
import { sharePassages } from './recall-passages';
import { relatedRows } from './recall-links';
import { findWindows, messageWindow } from './message-window';
import { browse, Query } from './scoped';

const term = z.string().trim().min(1).max(256);
const positive = z.number().int().positive().max(1_000_000);
const request = z.object({
  cursor: z.string().max(192).regex(/^gen-[0-9a-f-]+:[a-f0-9]{32}:[0-9]{1,15}$/).optional(),
  turn: Query.shape.turn,
  reread: z.literal(true).optional(),
  start: Query.shape.start,
  links: z.boolean().optional(),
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
  .extend({ generation: z.string().min(1).max(128).optional(), requests: z.array(z.union([term, request])).min(1).max(16).optional(),
    maxBytes: z.number().int().min(4096).optional().describe('Optional smaller budget. Server enforces 10240 bytes including on resume.'), resume: z.string().uuid().optional() }).strict();

type Request = z.infer<typeof request>;
type Scope = Omit<z.infer<typeof Recall>, 'requests' | 'maxBytes' | 'resume'>;
type Row = Record<string, unknown>;

function table(rows: Row[]) {
  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
  return { columns, rows: rows.map(row => columns.map(key => row[key] ?? null)) };
}

async function run(home: string, scope: Scope, q: Request, generation: string | undefined, maxBytes: number) {
  // A cursor is a position, never an access grant. Compose still checks
  // the caller's current scope and the pinned snapshot on every read.
  const auto = q.start === undefined;
  if (q.reread) {
    if (!auto || q.find || !(q.turn || q.cursor)) throw new PlanError('Use reread with an automatic turn or cursor.');
    q = {...q};
    delete q.reread;
  }
  if (q.cursor) {
    if (Object.keys(q).length !== 1) throw new PlanError('Use cursor alone.');
    const [snapshot, turn, start] = q.cursor.split(':');
    if (generation && generation !== snapshot) throw new PlanError('Snapshot changed. Search again.');
    generation = snapshot;
    q = {turn, start:Number(start)};
  }
  const { session: conversation, branch, limit = 8, offset = 0 } = q;
  const filters = { ...scope, conversation, branch, generation };
  const page = { ...filters, limit, offset };
  if (q.start !== undefined && !q.turn) throw new PlanError('Supply turn for start.');
  if (q.turn && q.find) {
    if (Object.keys(q).some(k => !['turn','find','substring','offset','limit'].includes(k)))
      throw new PlanError('Turn search accepts find, substring, offset and limit.');
    const data = await compose(home, {...filters, limit:1, plan:{
      where:[{field:'turn',value:q.turn}],
      select:['conversation','provider','number','role','originalMessage','date','turn','text'],
    }}, text => ({text}));
    if (data.total !== 1) throw new PlanError('Turn unavailable in this scope. Search again.');
    const {text,...identity} = data.results[0]!;
    const {windows,...info} = findWindows(String(text),q.find,!!q.substring,offset,limit);
    return {generation:data.generation, ...info, ...table(windows.map(w => ({...identity,...w})))};
  }
  if (q.turn) {
    if (Object.keys(q).some(k => k !== 'turn' && k !== 'start'))
      throw new PlanError('Use only turn and start to page a message.');
    const data = await compose(home, { ...filters, limit: 1, plan: {
      where: [{field:'turn', value:q.turn}],
      select: ['conversation','provider','number','role','originalMessage','date','turn','text'],
    } }, text => messageWindow(text, { start: q.start ?? 0, auto, byteLimit: maxBytes - 1024 }));
    if (data.total !== 1) throw new PlanError('Turn unavailable in this scope. Search again.');
    const {results, ...info} = data;
    const row = results[0]!;
    if (row.nextStart !== undefined) row.cursor = [data.generation, q.turn, row.nextStart].join(':');
    return { ...info, ...table(results) };
  }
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
    select: group ? undefined : ['conversation','provider','number','role','originalMessage','date','turn','text',...(q.around ? ['chat'] : [])],
  } }, text => messageWindow(text, q));
  const {results, ...info} = data;
  const links = q.find && q.links !== false && !q.group && !q.reply && !q.nth && !q.at && !q.session && data.total <= 4
    ? await relatedRows(home,{...filters,generation:data.generation},results,q.find,q.role,q.exclude)
    : [];
  if (q.around) {
    const flat: Row[] = [];
    for (const row of results) {
      const number = Number(row.number);
      const nearby = await compose(home, { ...filters, generation:data.generation, chat:row.chat, limit:20,
        plan:{ orderBy:'number', direction:'asc', select:['number','role','originalMessage','turn','text'], where:[
          {field:'number',op:'gte',value:number-q.around},
          {field:'number',op:'lte',value:number+q.around},
          {field:'number',op:'ne',value:number},
        ] } }, text => messageWindow(text, {}));
      delete row.chat;
      const context: Row[] = nearby.results.map(other => ({
        conversation:row.conversation, provider:row.provider, ...other,
        distance:Number(other.number)-number, anchor:row.turn,
      }));
      flat.push(...context.filter(r => Number(r.distance)<0),
        {...row, distance:0, anchor:row.turn},
        ...context.filter(r => Number(r.distance)>0));
    }
    return { ...info, ...table([...flat,...links]) };
  }
  return { ...info, ...table([...results,...links]) };
}

type Input = string | Request;
type Answer = Omit<Awaited<ReturnType<typeof run>>, 'generation'>;
type Continuation = {
  scope: string; generation: string; requests: Input[]; index: number; row: number; maxBytes: number;
};

function remember<T>(map: Map<string,T>, key: string, value: T) {
  map.set(key, value);
  if (map.size > 128) map.delete(map.keys().next().value!);
}

// Trial serialization must leave the original rows intact for the next size probe.
function pack(generation: string, answers: Answer[], first: number, resume?: string) {
  const results = answers.map(a => ({...a, rows:a.rows.map(r => [...r])}));
  const passages = sharePassages(results);
  return { generation, total: results.length, first, results,
    ...(passages.length ? {passages} : {}), ...(resume ? {resume} : {}) };
}

// State belongs to one stdio connection. Never retain response text or bypass
// a fresh scoped lookup when a continuation or repeated page arrives.
export function createRecall(home: string) {
  const pending = new Map<string,Continuation>();
  const delivered = new Map<string,boolean>();
  return async (args: unknown) => {
    const { requests: inputs, resume, generation: pinned, maxBytes: budget, ...scope } = Recall.parse(args);
    if (!!inputs === !!resume) throw new PlanError('Supply either requests or resume.');
    const scopeKey = JSON.stringify(scope);
    const saved = resume ? pending.get(resume) : undefined;
    if (resume && (!saved || saved.scope !== scopeKey || (pinned && saved.generation !== pinned)))
      throw new PlanError('Unknown resume token or changed scope. Restart the batch.');
    const requests = saved?.requests ?? inputs!;
    const maxBytes = Math.min(10240, budget ?? saved?.maxBytes ?? 10240);
    let generation = saved?.generation ?? pinned;
    const first = saved?.index ?? 0;
    const answers: Answer[] = [];
    const readKeys: string[] = [];
    const token = randomUUID();
    const fits = (page: unknown) => Buffer.byteLength(JSON.stringify(page)) <= maxBytes;
    const finish = (index: number, row: number) => {
      const more = index < requests.length;
      const page = pack(generation!, answers, first, more ? token : undefined);
      if (!fits(page)) throw new PlanError('Row too large. Narrow the query or remove a smaller maxBytes.');
      if (more) remember(pending, token, { scope:scopeKey, generation:generation!, requests, index, row, maxBytes });
      for (const key of readKeys) remember(delivered,key,true);
      return page;
    };
    for (let index=first; index<requests.length; index++) {
      const input = requests[index]!;
      const q = typeof input === 'string' ? {find:input} : input;
      const {generation: version, ...answer} = await run(home,scope,q,generation,maxBytes);
      if (!version || (generation && generation !== version)) throw new PlanError('Refresh the snapshot.');
      generation = version;
      const start = index === first ? saved?.row ?? 0 : 0;
      if (start && start >= answer.rows.length) throw new PlanError('Results changed. Restart the batch.');
      answer.rows = answer.rows.slice(start);
      let key: string | undefined;
      if ((q.turn || q.cursor) && !q.find && q.start === undefined) {
        const row = answer.rows[0]!;
        const field = (name: string) => row[answer.columns.indexOf(name)];
        key = JSON.stringify([scopeKey,generation,field('turn'),field('start') ?? 0,field('nextStart')]);
        if (!q.reread && delivered.has(key)) {
          row[answer.columns.indexOf('text')] = null;
          answer.columns.push('alreadyRead');
          row.push(true);
        }
      }
      const more = index+1 < requests.length;
      if (!fits(pack(generation,[...answers,answer],first,more ? token : undefined))) {
        // Preserve complete rows. A continuation re-runs only the unfinished
        // request and those following it, under the pinned generation.
        let low=0, high=answer.rows.length;
        while (high-low > 1) {
          const mid=Math.floor((low+high)/2);
          const part={...answer,rows:answer.rows.slice(0,mid)};
          if (fits(pack(generation,[...answers,part],first,token))) low=mid;
          else high=mid;
        }
        if (low) answers.push({...answer,rows:answer.rows.slice(0,low)});
        if (!answers.length) throw new PlanError('Row too large. Narrow the query or remove a smaller maxBytes.');
        return finish(index,start+low);
      }
      answers.push(answer);
      if (key) readKeys.push(key);
    }
    return finish(requests.length,0);
  };
}
