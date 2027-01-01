import { candidates, countMatches, historyFile, metadata, withTurns, readHistory } from './history';
import { isAbsolute, join } from 'node:path';
import { readFileSync, existsSync, lstatSync } from 'node:fs';
import { z } from 'zod';
import { Profile, clean, policy, type Feed } from '../adapters/scoped';
import { rowToConversation, rowToMessage } from './rows';
import type { NormalizedConversation } from '../adapters/types';
import type { Conversation, Message } from '../schema';

export type Checkpoint = {
  fingerprint?: string;
  success?: string;
  error?: string;
  held?: number;
  files?: number;
  scanned?: number;
  skipped?: Record<string, number>;
  count?: number;
  messages?: number;
  latest?: string;
  earliest?: string;
  checked?: string;
};
export type State = { native?: boolean; backend?: 'sqlite-fts5'; generation?: string; sources: Record<string, Checkpoint> };
export function config(home: string) {
  const file = join(home, 'profile.json');
  const dir = lstatSync(home);
  const cfg = lstatSync(file);
  if (!isAbsolute(home) || !dir.isDirectory() || !cfg.isFile() ||
      (dir.mode & 0o077) || (cfg.mode & 0o077) ||
      (process.getuid && (dir.uid !== process.getuid() || cfg.uid !== process.getuid())))
    throw Error('private profile required');
  return Profile.parse(JSON.parse(readFileSync(file, 'utf8')));
}
export function status(home: string): State {
  const file = join(home, 'current.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { sources: {} };
}
export function permitted(c: Conversation, feeds: Feed[]) {
  const ref = c.sourceRef,
    s = ref.scope;
  return (
    s &&
    feeds.some(
      (f) =>
        f.key === s.key &&
        s.policy === policy(f) &&
        f.account === s.account &&
        f.workspace === s.workspace &&
        f.instance === s.instance &&
        f.surface === s.surface &&
        f.root === s.root &&
        c.source === f.provider &&
        (f.native || (c.projectName === f.project && f.cwd === c.workspacePath)) &&
        !f.exclude.includes(ref.originalId) &&
        (f.native || f.discover || (f.id ? f.id === ref.originalId : f.allow.includes(ref.originalId))),
    )
  );
}
export const Query = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  conversation: z.string().min(1).max(512).optional().describe('Native session ID'),
  chat: z.string().regex(/^[a-f0-9]{32}$/).optional().describe('Scoped chat handle'),
  branch: z.string().min(1).max(512).optional().describe('Exact session Git branch'),
  exclude: z.string().trim().min(1).max(200).optional().describe('Reject any of these terms'),
  require: z.string().trim().min(1).max(200).optional().describe('Require extra terms outside near'),
  near: z.coerce.number().int().min(0).max(4096).optional().describe('Max span of term starts (UTF-16)'),
  then: z.string().trim().min(1).max(200).optional().describe('Nearest later turn matching all terms'),
  thenRole: z.enum(['user', 'assistant']).optional(),
  within: z.coerce.number().int().min(1).max(100).optional().describe('Distance for then, default 5'),
  view: z.enum(['full', 'compact', 'brief', 'ids', 'count']).default('full'),
  groupBy: z.enum(['project', 'provider', 'role', 'branch', 'day', 'chat']).optional().describe('Return counts per group instead of hits'),
  match: z.enum(['default', 'identifier', 'substring']).default('default').describe(
    'identifier matches whole code names',
  ),
  combine: z.enum(['all', 'any']).default('all').describe('Match all terms in one turn or any alternative'),
  order: z.enum(['relevance', 'newest', 'oldest']).default('relevance'),
  distinct: z.boolean().default(false).describe('Count matching chats and return the best hit per chat'),
  tail: z.coerce.number().int().min(1).max(2048).optional(),
  start: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('Center offset, UTF-16'),
  recent: z.boolean().optional().describe(
    'Latest dated turn per session, newest first. Requires exact project, account, workspace and role. No terms or turn. Maximum 6 results. Newer messages may repeat older claims.',
  ),
  turn: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  radius: z.coerce.number().int().min(0).max(3).default(1),
  account: z.string().optional(),
  workspace: z.string().optional(),
  project: z.string().optional(),
  provider: z.string().optional(),
  role: z.enum(['user', 'assistant']).optional(),
  surface: z.string().optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  offset: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(20).default(6),
});
type Options = z.infer<typeof Query>;
const columns = ['id', 'conversation_id', 'role', 'content', 'timestamp', 'message_index'];
// A published generation is immutable. Cache only its metadata, never access decisions.
// Reread the profile and reapply permitted() on every lookup, including cache hits.
let cached: { path: string; conversations: Conversation[] } | undefined;
async function open(home: string, gen: string, reuse = false, q?: Selection) {
  if (!/^gen-[0-9a-f-]+$/.test(gen)) throw Error('invalid generation');
  const file = join(home, gen, historyFile);
  if (existsSync(file)) {
    const sql = readHistory(file);
    try {
      // Narrow by indexed fields before decoding metadata. Always recheck the
      // active profile and all filters below, including on a pinned generation.
      if (q) {
        const predicates: string[] = [],
          values: string[] = [];
        if (q.chat) {
          predicates.push('chat=?');
          values.push(q.chat);
        }
        if (q.conversation) {
          predicates.push('conversation=?');
          values.push(q.conversation);
        }
        if (q.provider) {
          predicates.push('provider=?');
          values.push(q.provider);
        }
        if (q.turn) {
          predicates.push('chat=(SELECT conversation_id FROM messages WHERE id=?)');
          values.push(q.turn);
        }
        if (q.project && !q.project.startsWith('/')) {
          predicates.push('project=?');
          values.push(q.project);
        }
        if (predicates.length) {
          const rows = sql
            .prepare(
              "SELECT json_remove(metadata,'$.sourceRef.scope.turns') FROM chats WHERE " +
                predicates.join(' AND ')
            )
            .pluck()
            .all(...values)
            .map((s) => JSON.parse(String(s)) as Conversation);
          return { db: sql, sql, conversations: withTurns(sql, rows), mt: undefined };
        }
      }
      const conversations = reuse && cached?.path === file ? cached.conversations : metadata(sql, reuse);
      if (reuse) cached = {path:file, conversations};
      return {db:sql, sql, conversations: reuse ? withTurns(sql, conversations) : conversations, mt:undefined};
    } catch (error) {
      sql.close();
      throw error;
    }
  }
  const lance = await import('@lancedb/lancedb');
  const path = join(home, gen, 'lancedb');
  if (!existsSync(path)) throw Error('retry during refresh');
  const db = await lance.connect(path);
  try {
    let conversations = reuse && cached?.path === path ? cached.conversations : undefined;
    if (!conversations) {
      const ct = await db.openTable('conversations');
      conversations = (await ct.query().toArray()).map(rowToConversation);
      if (reuse) cached = { path, conversations };
    }
    return { db, conversations, sql:undefined, mt: await db.openTable('messages') };
  } catch (error) {
    db.close();
    throw error;
  }
}
export async function previous(home: string, gen: string) {
  const { db, conversations, mt, sql } = await open(home, gen);
  const rows = new Map<string, NormalizedConversation>();
  for (const conversation of conversations)
    rows.set(conversation.id, { conversation, messages: [], toolCalls: [] });
  try {
    const all = sql ? sql.prepare('SELECT * FROM messages ORDER BY conversation_id,message_index').iterate() as Iterable<Record<string, unknown>>
      : await mt!.query().select(columns).toArray();
    for (const row of all) {
      const m = rowToMessage(row);
      rows.get(m.conversationId)?.messages.push(m);
    }
    for (const r of rows.values()) r.messages.sort((a,b) => a.messageIndex - b.messageIndex);
    return rows;
  } finally { db.close(); }
}
export function position(value: string, term: string, identifier: boolean, start = 0) {
  let i = value.indexOf(term, start);
  if (!identifier) return i;
  const word = /[\p{L}\p{N}\p{M}_$]/u;
  while (i >= 0) {
    const end = i + term.length;
    if (!/[\p{L}\p{N}\p{M}_$]$/u.test(value.slice(Math.max(i - 2, 0), i)) &&
        !word.test(String.fromCodePoint(value.codePointAt(end) ?? 0))) return i;
    i = value.indexOf(term, i + 1);
  }
  return -1;
}

function splitTerms(input?: string) {
  return (input?.match(/"[^"]+"|\S+/g) || [])
    .map((x) => x.replace(/^"|"$/g, '').trim().toLowerCase()).filter(Boolean);
}

// Advance only the leftmost term so a later cluster can win over distant first matches.
function cluster(value: string, terms: string[], exact: boolean, near: number) {
  const indices = terms.map(t => position(value, t, exact));
  while (true) {
    const left = Math.min(...indices);
    if (left < 0 || Math.max(...indices) - left <= near) return left;
    const i = indices.indexOf(left);
    indices[i] = position(value, terms[i]!, exact, left + 1);
  }
}

function result(c: Conversation, m: Message, pos: number, center: boolean, offset?: number, view: Options['view'] = 'full', tail?: number) {
  const s = c.sourceRef.scope!,
    t = s.turns[m.id]!,
    content = clean(m.content),
    brief = view === 'brief',
    endSlice = center && tail !== undefined;
  let start = endSlice ? Math.max(0, content.length - tail)
    : center ? offset ?? 0 : Math.max(0, pos - (brief ? 48 : 85));
  // A tail boundary can land inside a surrogate pair. Keep the complete character.
  if (endSlice && start > 0 && /[\uDC00-\uDFFF]/.test(content[start]!)) start--;
  const end = endSlice ? content.length : start + (center ? 2048 : brief ? 192 : 320);
  const id = { chat: c.id, conversation: c.sourceRef.originalId, number: m.messageIndex + 1,
    originalMessage: t.originalId, turn: m.id, role: m.role };
  if (view === 'ids') return id;
  const excerpt = {
    excerpt: content.slice(start, end),
    ...(start || end < content.length ? { start, length: content.length } : {}),
    ...(end < content.length ? { nextStart: end } : {}),
  };
  if (brief) return { ...id, provider: c.source, project: c.projectName, account: s.account,
    workspace: s.workspace, date: m.timestamp, ...excerpt };
  if (view === 'compact') return { ...id, date: m.timestamp, ...excerpt };
  return {
    ...id, ...excerpt,
    provider: c.source,
    account: s.account,
    workspace: s.workspace,
    surface: s.surface,
    instance: s.instance,
    project: c.projectName,
    nativeId: s.nativeId,
    branch: t.branch || c.gitBranch,
    date: m.timestamp,
    parent: t.parent,
    path: s.root + '#' + t.reference,
  };
}
export async function lookup(home: string, args: unknown) {
  const q: Options = Query.parse(args);
  const terms = splitTerms(q.query);
  const later = splitTerms(q.then);
  const excluded = splitTerms(q.exclude);
  const required = splitTerms(q.require);
  if ((q.then || q.thenRole || q.within) && !later.length) throw Error('then required');
  if (q.near !== undefined && (terms.length < 2 || q.combine !== 'all')) throw Error('near requires multiple terms');
  if (q.turn && (later.length || excluded.length || required.length || q.groupBy)) throw Error('invalid expansion');
  if (q.from && q.to && q.from > q.to) throw Error('invalid date range');
  if (q.tail !== undefined && (!q.turn || q.start !== undefined || q.view === 'count' || q.view === 'ids'))
    throw Error('tail requires a turn with text and no start');
  if (q.start !== undefined && !q.turn) throw Error('start requires a turn');
  if (q.turn && q.query) throw Error('supply either a turn or a query');
  if (q.recent) {
    if (
      !q.project?.trim() || !q.workspace?.trim() || !q.account?.trim() || !q.role ||
      q.query || q.turn || q.limit > 6
    ) {
      throw Error('recent requires an exact scope and role without a query or turn');
    }
  } else if (!q.turn && !terms.length) throw Error('supply terms or a turn');
  const snapshot = await selectChats(home, q);
  if (!snapshot) return { total: 0, results: [] };
  const { db, selected, sql, mt } = snapshot;
  try {
    // Quoted IDs are always text. Explicit match modes keep their text
    // semantics and get a separate navigation hint only on an empty result.
    let navigation;
    if (q.query && !q.query.includes('"') && !q.chat && !q.conversation &&
        !q.role && !q.from && !q.to && !q.groupBy && !q.distinct && !later.length && !excluded.length &&
        !required.length && q.near === undefined && q.view !== 'count' && q.view !== 'ids') {
      const chats = selected.filter(c => c.sourceRef.originalId === q.query || c.id === q.query)
        .sort((a, b) => a.id.localeCompare(b.id));
      if (chats.length) {
        navigation = {
          kind: 'conversations', total: chats.length,
          results: chats.slice(q.offset, q.offset + q.limit).map(c => ({
            ...identity(c), messages: c.messageCount, updated: c.updatedAt,
          })),
          nextOffset: q.offset + q.limit < chats.length ? q.offset + q.limit : undefined,
          hint: 'Read messages with chat, or pass chat plus keywords to search. Quote the ID for text mentions.',
        };
        if (q.match === 'default') return navigation;
      }
    }
    // No row projection, ordering or mirror resolution is needed in this case.
    if (sql && q.view === 'count' && !q.groupBy && !q.distinct && !q.recent && !q.turn &&
        !later.length && q.near === undefined && !selected.some(c => c.source === 't3')) {
      const total = countMatches(sql, selected.map(c => c.id), q, terms, value => {
        const found = (term: string) => position(value, term, q.match === 'identifier') >= 0;
        return required.every(found) && !excluded.some(found) &&
          (q.combine === 'all' ? terms.every(found) : terms.some(found));
      });
      return { total, results: [] };
    }
    const byId = new Map(selected.map((c) => [c.id, c]));
    const hits: { m: Message; c: Conversation; score: number; pos: number; following?: Message }[] = [];
    // SQLite binds the allowed IDs as one JSON array. Repeat the full-text
    // lookup only for legacy Lance filters with a bounded IN expression.
    const batchSize = sql ? Math.max(1, selected.length) : 512;
    for (let i = 0; i < selected.length; i += batchSize) {
      const ids = selected.slice(i, i + batchSize).map((c) => c.id);
      if (ids.some((id) => !/^[a-f0-9]{32}$/.test(id))) throw Error('invalid conversation id');
      let rows;
      if (sql) {
        rows = candidates(sql, ids, q, terms, later);
      } else {
        if (!mt) throw Error('no history table');
        const where = ["conversation_id IN ('" + ids.join("','") + "')"];
        if (!later.length && q.role) where.push("role = '" + q.role + "'");
        if (q.from) where.push("timestamp >= '" + q.from + "'");
        if (q.to) where.push("timestamp != '' AND timestamp <= '" + q.to + "T23:59:59.999Z'");
        const filter = where.join(' AND ');
        // Legacy snapshots use LanceDB FTS. Exact literals and identifiers use the
        // same table's scoped scan to preserve punctuation and substring matches.
        const token = !later.length && q.near === undefined && q.match === 'default' && q.combine === 'all' && terms.find((t) => /^[a-z0-9]{3,30}$/.test(t));
        if (q.recent) {
          // Inspect only metadata to select one row per eligible conversation. Apply the
          // same role, date and conversation predicates to the subsequent content read.
          const latest = new Map<string, { id: string; time: number; index: number }>();
          const metadata = mt.query().where(filter).select(['id', 'conversation_id', 'timestamp', 'message_index']);
          for await (const batch of metadata) {
            for (const item of batch.toArray()) {
              const id = String(item.id);
              const conversationId = String(item.conversation_id);
              const timestamp = item.timestamp;
              if (!byId.get(conversationId)?.sourceRef.scope?.turns[id]) continue;
              if (typeof timestamp !== 'string' || !timestamp) continue;
              const time = Date.parse(timestamp);
              if (!Number.isFinite(time)) continue;
              const index = Number(item.message_index);
              const old = latest.get(conversationId);
              if (
                !old || time > old.time ||
                (time === old.time && (index > old.index || (index === old.index && id < old.id)))
              ) {
                latest.set(conversationId, { id, time, index });
              }
            }
          }
          const chosen = Array.from(latest.values(), (x) => x.id);
          if (!chosen.length) continue;
          if (chosen.some((id) => !/^[a-f0-9]{32}$/.test(id))) throw Error('invalid message id');
          const selectedIds = "id IN ('" + chosen.join("','") + "')";
          rows = await mt.query().where(filter + ' AND ' + selectedIds).select(columns).toArray();
        } else if (!q.turn && token) {
          const n = await mt.countRows(filter);
          if (!n) continue;
          rows = await mt
            .search(token, 'fts')
            .where(filter)
            .select([...columns, '_score'])
            .limit(n)
            .toArray();
        } else rows = await mt.query().where(filter).select(columns).toArray();
      }
      const messages = rows.map(rowToMessage);
      const next = new Map<string, Message>();
      if (later.length) {
        // Scan backwards within the original chat, before restricting the first speaker.
        const nearest = new Map<string, Message>();
        messages.sort((a, b) => b.messageIndex - a.messageIndex);
        for (const m of messages) {
          const n = nearest.get(m.conversationId);
          if (n && n.messageIndex > m.messageIndex && n.messageIndex - m.messageIndex <= (q.within ?? 5))
            next.set(m.id, n);
          if (q.thenRole && m.role !== q.thenRole) continue;
          const value = m.content.toLowerCase();
          if (later.every(t => position(value, t, q.match === 'identifier') >= 0))
            nearest.set(m.conversationId, m);
        }
      }
      const center = messages.find((m) => m.id === q.turn);
      for (const m of messages) {
        const c = byId.get(m.conversationId);
        if (!c) continue;
        if (q.turn) {
          if (center && Math.abs(m.messageIndex - center.messageIndex) <= q.radius)
            hits.push({ c, m, score: -m.messageIndex, pos: 0 });
          continue;
        }
        if (q.recent) {
          hits.push({ c, m, score: Date.parse(m.timestamp!), pos: 0 });
          continue;
        }
        if (later.length && (!next.has(m.id) || (q.role && q.role !== m.role))) continue;
        const value = m.content.toLowerCase();
        if (required.some(t => position(value, t, q.match === 'identifier') < 0)) continue;
        if (excluded.some(t => position(value, t, q.match === 'identifier') >= 0)) continue;
        let pos = -1;
        let count = 0;
        for (const term of terms) {
          const index = position(value, term, q.match === 'identifier');
          if (index < 0) {
            if (q.combine === 'all') break;
            continue;
          }
          if (pos < 0) pos = index;
          count++;
        }
        if (!count || (q.combine === 'all' && count !== terms.length)) continue;
        if (q.near !== undefined) {
          pos = cluster(value, terms, q.match === 'identifier', q.near);
          if (pos < 0) continue;
        }
        const score = count + Number(value.includes(terms.join(' '))) + 1 / (1 + value.length / 500);
        hits.push({ c, m, pos, score, following: next.get(m.id) });
      }
    }
    // Require both an attested T3 native ID and identical text/speaker.
    // Ambiguous repetitions and forked or cross-account records stay separate.
    const aliases = new Map<string, string>();
    const mirrored = new Set<string>();
    for (const h of hits) {
      const sc = h.c.sourceRef.scope!;
      if (h.c.source !== 't3' || !sc.nativeId) continue;
      const source = sc.instance === 'claudeAgent' ? 'claude-code' : sc.instance;
      const matches = hits.filter(
        (x) =>
          x.c.source === source &&
          x.c.sourceRef.originalId === sc.nativeId &&
          x.c.sourceRef.scope!.account === sc.account &&
          x.m.role === h.m.role &&
          x.m.content === h.m.content,
      );
      if (matches.length === 1 && !aliases.has(matches[0]!.m.id)) {
        aliases.set(matches[0]!.m.id, h.c.sourceRef.originalId + '#' + h.m.id);
        mirrored.add(h.m.id);
      }
    }
    let ranked = hits.filter((h) => !mirrored.has(h.m.id));
    if (q.order !== 'relevance' && !q.turn && !q.recent) {
      const sign = q.order === 'oldest' ? -1 : 1;
      for (const hit of ranked) {
        const time = Date.parse(hit.m.timestamp || '');
        hit.score = Number.isFinite(time) ? sign * time : -Infinity;
      }
    }
    ranked.sort(
      (a, b) =>
        b.score - a.score ||
        (b.m.timestamp || '').localeCompare(a.m.timestamp || '') ||
        a.m.id.localeCompare(b.m.id),
    );
    if (q.distinct && !q.turn) {
      const seen = new Set<string>();
      ranked = ranked.filter(({ c }) => {
        if (seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
    }
    if (q.groupBy) {
      const counts = new Map<string | null, number>();
      for (const { c, m } of ranked) {
        const key = { project: c.projectName, provider: c.source, role: m.role, branch: c.gitBranch,
          chat: c.id, day: m.timestamp?.slice(0, 10) }[q.groupBy] || null;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      const groups = [...counts].sort(([a, x], [b, y]) => y - x || (a ?? '').localeCompare(b ?? ''));
      return { total: ranked.length, groups: groups.length,
        results: groups.slice(q.offset, q.offset + q.limit).map(([key, count]) => ({ key, count })) };
    }
    if (q.view === 'count') return { total: ranked.length, results: [] };
    const results = ranked
      .slice(q.offset, q.offset + (q.turn ? 7 : q.limit))
      .map((h) => ({ ...result(h.c, h.m, h.pos, h.m.id === q.turn, q.start, q.view, q.tail),
        following: h.following && result(h.c, h.following, position(h.following.content.toLowerCase(), later[0]!, q.match === 'identifier'), false, undefined, q.view),
        t3Alias: aliases.get(h.m.id) }));
    if (!ranked.length && navigation && !q.offset)
      return { total: 0, results, matchedChats: navigation };
    return { total: ranked.length, results };
  } finally {
    db.close();
  }
}

type Selection = Pick<Options, 'project' | 'account' | 'workspace' | 'surface' | 'conversation' |
  'chat' | 'branch' | 'provider' | 'recent' | 'turn'>;
type Snapshot = {
  db: { close(): unknown };
  sql?: ReturnType<typeof readHistory>;
  mt?: import('@lancedb/lancedb').Table;
  selected: Conversation[]; gen: string;
};
export async function selectChats(home: string, q: Selection): Promise<Snapshot | undefined> {
  const profile = config(home),
    gen = status(home).generation;
  if (!gen) return undefined;
  const feeds = new Map(profile.sources
    .filter((f) => !profile.purged.includes(f.account))
    .map((f) => [f.key, f]));
  const { db, conversations, mt, sql } = await open(home, gen, true,
    profile.sources.some(f => f.cwd === q.project && !!q.project) ? {...q, project: undefined} : q);
  try {
    const turnChat = sql && q.turn
      ? sql.prepare('SELECT conversation_id FROM messages WHERE id=?').pluck().get(q.turn)
      : undefined;
    const selected = conversations.filter((c) => {
      const s = c.sourceRef.scope;
      const feed = s && feeds.get(s.key);
      return (
        s && feed &&
        permitted(c, [feed]) &&
        (!q.chat || c.id === q.chat) &&
        (!q.branch || c.gitBranch === q.branch) &&
        (!q.account || s.account === q.account) &&
        (!q.workspace || s.workspace === q.workspace) &&
        (!q.surface || s.surface === q.surface) &&
        (!q.project || [c.projectName, c.workspacePath].includes(q.project)) &&
        (!q.recent || c.projectName === q.project) &&
        (!q.conversation || c.sourceRef.originalId === q.conversation) &&
        (!q.provider || c.source === q.provider) &&
        (!q.turn || ((!sql || c.id === turnChat) && s.turns[q.turn]))
      );
    });
    return { db, selected, sql, mt, gen };
  } catch (error) {
    db.close();
    throw error;
  }
}

const base = Query.pick({
  project: true, workspace: true, account: true, provider: true, surface: true,
  conversation: true, chat: true, branch: true, limit: true, offset: true,
}).extend({
  generation: z.string().optional().describe('Pin snapshot'),
});
const dates = { from: Query.shape.from, to: Query.shape.to };
const sort = z.enum(['oldest', 'newest']).default('newest');
const number = z.coerce.number().int().min(1).max(2147483647);
export const Conversations = base.extend({
  preview: z.boolean().default(false).describe('Include the first 120 characters of the first indexed message'),
  ...dates, order: sort, minMessages: number.optional(), maxMessages: number.optional(),
});
export const Messages = base.extend({
  limit: Query.shape.limit.removeDefault().default(20),
  fromNumber: number.optional(), toNumber: number.optional(),
  originalMessage: z.string().min(1).max(1024).optional().describe('Jump to native message ID, optionally include a radius'),
  radius: z.coerce.number().int().min(0).max(9).optional(),
  order: sort.default('oldest'), view: Query.shape.view.default('compact'),
});
export const Events = base.extend({
  ...dates, order: sort, kind: z.enum(['command', 'patch', 'exit']).optional(),
  file: z.string().min(1).max(512).optional(), command: z.string().min(1).max(128).optional(),
  callId: z.string().min(1).max(128).optional(), exitCode: z.coerce.number().int().optional(),
});

function identity(c: Conversation) {
  const s = c.sourceRef.scope!;
  return { chat: c.id, conversation: c.sourceRef.originalId, project: c.projectName, provider: c.source,
    account: s.account, workspace: s.workspace, surface: s.surface, branch: c.gitBranch };
}

export class BrowseError extends Error {}

function chronological(a: string | undefined, b: string | undefined, order: 'oldest' | 'newest') {
  if (!a || !b) return Number(!a) - Number(!b);
  return a.localeCompare(b) * (order === 'oldest' ? 1 : -1);
}

export async function browse(home: string, tool: 'conversations' | 'messages' | 'events', args: unknown) {
  const schema = { conversations: Conversations, messages: Messages, events: Events }[tool];
  const q = schema.strict().parse(args);
  if (tool === 'messages' && !q.chat && !q.conversation && !q.branch && !('originalMessage' in q && q.originalMessage))
    throw new BrowseError('Supply a chat handle or exact conversation ID from conversations.');
  if ('from' in q && q.from && q.to && q.from > q.to) throw new BrowseError('Invalid date range.');
  const snapshot = await selectChats(home, q);
  if (!snapshot) return { total: 0, results: [], indexed: false };
  const { db, selected, sql, mt, gen: generation } = snapshot;
  try {
    if (q.generation && q.generation !== generation) throw new BrowseError('Snapshot changed. Restart pagination.');
    const page = <T>(rows: T[]) => ({
      generation, total: rows.length, results: rows.slice(q.offset, q.offset + q.limit),
      nextOffset: q.offset + q.limit < rows.length ? q.offset + q.limit : undefined,
    });
    if (tool === 'conversations') {
      const opts = Conversations.parse(args);
      if (opts.minMessages && opts.maxMessages && opts.minMessages > opts.maxMessages)
        throw new BrowseError('Invalid message count range.');
      const listing = page(selected.filter(c =>
        (!opts.from || (c.updatedAt && c.updatedAt.slice(0, 10) >= opts.from)) &&
        (!opts.to || (c.updatedAt && c.updatedAt.slice(0, 10) <= opts.to)) &&
        (!opts.minMessages || c.messageCount >= opts.minMessages) &&
        (!opts.maxMessages || c.messageCount <= opts.maxMessages))
        .sort((a, b) => chronological(a.updatedAt, b.updatedAt, q.order) || a.id.localeCompare(b.id))
        .map(c => ({ ...identity(c), messages: c.messageCount, created: c.createdAt, updated: c.updatedAt,
          events: c.sourceRef.scope!.events?.length })));
      if (!opts.preview || !listing.results.length) return listing;
      const ids = listing.results.map(r => r.chat);
      if (!ids.every(id => /^[a-f0-9]{32}$/.test(id))) throw Error('invalid chat');
      const firstRows = sql ? sql.prepare('SELECT conversation_id,content FROM messages WHERE message_index=0 AND conversation_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as Record<string,unknown>[] : await mt!.query().where("message_index = 0 AND conversation_id IN ('" + ids.join("','") + "')")
        .select(['conversation_id', 'content']).toArray();
      const snippets = new Map(firstRows.map(row => [String(row.conversation_id), clean(String(row.content)).slice(0, 120)]));
      return { ...listing, results: listing.results.map(r => ({ ...r, preview: snippets.get(r.chat) })) };
    }
    if (tool === 'events') {
      const opts = Events.parse(args);
      const rows = selected.flatMap(c => (c.sourceRef.scope!.events ?? [])
        .filter(e => (!opts.kind || e.kind === opts.kind) && (!opts.file || e.file === opts.file) &&
          (!opts.command || e.command === opts.command) && (!opts.callId || e.callId === opts.callId) &&
          (opts.exitCode === undefined || e.exitCode === opts.exitCode) &&
          (!opts.from || (e.date && e.date.slice(0, 10) >= opts.from)) &&
          (!opts.to || (e.date && e.date.slice(0, 10) <= opts.to)))
        .map(e => ({ ...identity(c), ...e })));
      rows.sort((a, b) => chronological(a.date, b.date, q.order) || a.chat.localeCompare(b.chat) ||
        (Number(a.reference.slice(1)) - Number(b.reference.slice(1))) * (q.order === 'oldest' ? 1 : -1));
      return { ...page(rows), coveredChats: selected.filter(c => c.sourceRef.scope!.events).length,
        selectedChats: selected.length };
    }
    const opts = Messages.parse(args);
    const nativeChats = sql && opts.originalMessage
      ? new Set(sql.prepare('SELECT conversation_id FROM messages WHERE originalMessage=?').pluck().all(opts.originalMessage))
      : undefined;
    const matches = opts.originalMessage
      ? selected.filter(c => (!nativeChats || nativeChats.has(c.id)) &&
          Object.values(c.sourceRef.scope!.turns).some(t => t.originalId === opts.originalMessage))
      : selected;
    if (matches.length > 1) throw new BrowseError('Ambiguous conversation. Supply the unique chat handle.');
    const c = matches[0];
    if (!c) return page([]);
    if (!/^[a-f0-9]{32}$/.test(c.id)) throw Error('invalid chat');
    const filter = "conversation_id = '" + c.id + "'";
    let low = opts.fromNumber ?? 1, high = opts.toNumber ?? c.messageCount;
    if (opts.originalMessage) {
      if (opts.fromNumber || opts.toNumber) throw new BrowseError('Choose a native ID or a range.');
      const ids = Object.entries(c.sourceRef.scope!.turns).filter(([, t]) => t.originalId === opts.originalMessage);
      if (!ids.length) return page([]);
      if (ids.length > 1) throw new BrowseError('Ambiguous message ID.');
      const id = ids[0]![0];
      if (!/^[a-f0-9]{32}$/.test(id)) throw Error('invalid message');
      const [row] = sql ? sql.prepare('SELECT message_index FROM messages WHERE conversation_id=? AND id=?').all(c.id,id) as Record<string,unknown>[] : await mt!.query().where(filter + " AND id = '" + id + "'").select(['message_index']).toArray();
      if (!row) return page([]);
      const center = Number(row.message_index) + 1;
      low = Math.max(1, center - (opts.radius ?? 0));
      high = center + (opts.radius ?? 0);
    } else if (opts.radius !== undefined) throw new BrowseError('radius requires originalMessage.');
    if (opts.toNumber && high < low) throw new BrowseError('Invalid range.');
    high = Math.min(c.messageCount, high);
    const total = Math.max(0, high - low + 1);
    const desc = q.order === 'newest';
    const first = desc ? Math.max(low, high - q.offset - q.limit + 1) : low + q.offset;
    const last = desc ? high - q.offset : Math.min(high, first + q.limit - 1);
    const rows = opts.view === 'count' || first > last ? [] : sql
      ? sql.prepare('SELECT * FROM messages WHERE conversation_id=? AND message_index BETWEEN ? AND ?').all(c.id,first-1,last-1) as Record<string,unknown>[]
      : await mt!.query()
      .where(filter + ' AND message_index >= ' + (first - 1) + ' AND message_index < ' + last)
      .select(columns).toArray();
    const results = rows.map(rowToMessage).sort((a, b) => (a.messageIndex - b.messageIndex) * (desc ? -1 : 1))
      .map(m => {
        const row = result(c, m, 0, false, undefined, opts.view);
        if (opts.view !== 'brief' || !('excerpt' in row)) return row;
        // Repeat neither chat identity nor scope on every line of a single-chat page.
        const { number, originalMessage, turn, role, date, excerpt } = row;
        return { number, originalMessage, turn, role, date, excerpt,
          ...('nextStart' in row ? { nextStart: row.nextStart, length: row.length } : {}) };
      });
    return { ...(opts.view === 'brief' ? { source: identity(c) } : {}), generation, total, results, nextOffset: q.offset + q.limit < total ? q.offset + q.limit : undefined };
  } finally {
    db.close();
  }
}
