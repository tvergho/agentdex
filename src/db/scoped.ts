import * as lance from '@lancedb/lancedb';
import { isAbsolute, join } from 'node:path';
import { readFileSync, existsSync, lstatSync } from 'node:fs';
import { z } from 'zod';
import { Profile, clean, policy, type Feed } from '../adapters/scoped';
import { rowToConversation, rowToMessage } from './repository';
import type { NormalizedConversation } from '../adapters/types';
import type { Conversation, Message } from '../schema';

export type Checkpoint = {
  fingerprint?: string;
  success?: string;
  error?: string;
  held?: number;
  count?: number;
  messages?: number;
  latest?: string;
  earliest?: string;
  checked?: string;
};
export type State = { generation?: string; sources: Record<string, Checkpoint> };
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
        c.projectName === f.project &&
        f.cwd === c.workspacePath &&
        !f.exclude.includes(ref.originalId) &&
        (f.discover || (f.id ? f.id === ref.originalId : f.allow.includes(ref.originalId))),
    )
  );
}
export const Query = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  conversation: z.string().min(1).max(512).optional().describe('Exact original chat ID within the supplied scope'),
  match: z.enum(['default', 'identifier', 'substring']).default('default').describe(
    'identifier matches whole code names including punctuation, substring also finds partial names. Both scan the scope.',
  ),
  combine: z.enum(['all', 'any']).default('all').describe('Match all terms in one turn or any alternative'),
  order: z.enum(['relevance', 'newest', 'oldest']).default('relevance'),
  distinct: z.boolean().default(false).describe('Count matching chats and return the best hit per chat'),
  start: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('Character offset within the center turn. Use nextStart for more.'),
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
async function open(home: string, gen: string, reuse = false) {
  if (!/^gen-[0-9a-f-]+$/.test(gen)) throw Error('invalid generation');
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
    return { db, conversations, mt: await db.openTable('messages') };
  } catch (error) {
    db.close();
    throw error;
  }
}
export async function previous(home: string, gen: string) {
  const { db, conversations, mt } = await open(home, gen);
  const rows = new Map<string, NormalizedConversation>();
  for (const conversation of conversations)
    rows.set(conversation.id, { conversation, messages: [], toolCalls: [] });
  for (const row of await mt.query().select(columns).toArray()) {
    const m = rowToMessage(row);
    rows.get(m.conversationId)?.messages.push(m);
  }
  db.close();
  return rows;
}
function position(value: string, term: string, identifier: boolean) {
  let i = value.indexOf(term);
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

function result(c: Conversation, m: Message, pos: number, center: boolean, offset?: number) {
  const s = c.sourceRef.scope!,
    t = s.turns[m.id]!,
    content = clean(m.content),
    start = center ? offset ?? 0 : Math.max(0, pos - 85),
    end = start + (center ? 2048 : 320);
  return {
    provider: c.source,
    account: s.account,
    workspace: s.workspace,
    surface: s.surface,
    instance: s.instance,
    project: c.projectName,
    conversation: c.sourceRef.originalId,
    nativeId: s.nativeId,
    branch: t.branch || c.gitBranch,
    role: m.role,
    date: m.timestamp,
    turn: m.id,
    originalMessage: t.originalId,
    parent: t.parent,
    path: s.root + '#' + t.reference,
    excerpt: content.slice(start, end),
    ...(start || end < content.length ? { start, length: content.length } : {}),
    ...(end < content.length ? { nextStart: end } : {}),
  };
}
export async function lookup(home: string, args: unknown) {
  const q: Options = Query.parse(args);
  const terms = (q.query?.match(/"[^"]+"|\S+/g) || [])
    .map((x) => x.replace(/^"|"$/g, '').trim().toLowerCase())
    .filter(Boolean);
  if (q.from && q.to && q.from > q.to) throw Error('invalid date range');
  if (q.start !== undefined && !q.turn) throw Error('start requires a turn');
  if (q.turn && q.query) throw Error('supply either a turn or a query');
  if (q.recent) {
    if (
      !q.project?.trim() || !q.workspace?.trim() || !q.account?.trim() || !q.role ||
      q.query || q.turn || q.limit > 6 || q.offset !== 0
    ) {
      throw Error('recent requires an exact scope and role without a query, turn or offset');
    }
  } else if (!q.turn && !terms.length) throw Error('supply terms or a turn');
  const profile = config(home),
    gen = status(home).generation;
  if (!gen) return { total: 0, results: [] };
  const feeds = new Map(profile.sources
    .filter((f) => !profile.purged.includes(f.account))
    .map((f) => [f.key, f]));
  const { db, conversations, mt } = await open(home, gen, true);
  try {
    const selected = conversations.filter((c) => {
      const s = c.sourceRef.scope;
      const feed = s && feeds.get(s.key);
      return (
        s && feed &&
        permitted(c, [feed]) &&
        (!q.account || s.account === q.account) &&
        (!q.workspace || s.workspace === q.workspace) &&
        (!q.surface || s.surface === q.surface) &&
        (!q.project || [c.projectName, c.workspacePath].includes(q.project)) &&
        (!q.recent || c.projectName === q.project) &&
        (!q.conversation || c.sourceRef.originalId === q.conversation) &&
        (!q.provider || c.source === q.provider) &&
        (!q.turn || s.turns[q.turn])
      );
    });
    const byId = new Map(selected.map((c) => [c.id, c]));
    const hits: { m: Message; c: Conversation; score: number; pos: number }[] = [];
    const batchSize = 512;
    for (let i = 0; i < selected.length; i += batchSize) {
      const ids = selected.slice(i, i + batchSize).map((c) => c.id);
      if (ids.some((id) => !/^[a-f0-9]{32}$/.test(id))) throw Error('invalid conversation id');
      const where = ["conversation_id IN ('" + ids.join("','") + "')"];
      if (q.role) where.push("role = '" + q.role + "'");
      if (q.from) where.push("timestamp >= '" + q.from + "'");
      if (q.to) where.push("timestamp != '' AND timestamp <= '" + q.to + "T23:59:59.999Z'");
      const filter = where.join(' AND ');
      // Token queries use AgentDex FTS. Exact literals and identifiers use the
      // same table's scoped scan to preserve punctuation and substring matches.
      const token = q.match === 'default' && q.combine === 'all' && terms.find((t) => /^[a-z0-9]{3,30}$/.test(t));
      let rows;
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
      const messages = rows.map(rowToMessage);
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
        const value = m.content.toLowerCase();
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
        const score = count + Number(value.includes(terms.join(' '))) + 1 / (1 + value.length / 500);
        hits.push({ c, m, pos, score });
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
    const results = ranked
      .slice(q.offset, q.offset + (q.turn ? 7 : q.limit))
      .map((h) => ({ ...result(h.c, h.m, h.pos, h.m.id === q.turn, q.start), t3Alias: aliases.get(h.m.id) }));
    return { total: ranked.length, results };
  } finally {
    db.close();
  }
}
