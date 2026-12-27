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
async function open(home: string, gen: string) {
  if (!/^gen-[0-9a-f-]+$/.test(gen)) throw Error('invalid generation');
  const path = join(home, gen, 'lancedb');
  if (!existsSync(path)) throw Error('retry during refresh');
  const db = await lance.connect(path);
  const ct = await db.openTable('conversations');
  return {
    db,
    conversations: (await ct.query().toArray()).map(rowToConversation),
    mt: await db.openTable('messages'),
  };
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
function result(c: Conversation, m: Message, pos: number) {
  const s = c.sourceRef.scope!,
    t = s.turns[m.id]!,
    start = Math.max(0, pos - 85);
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
    excerpt: clean(m.content).slice(start, start + 320),
  };
}
export async function lookup(home: string, args: unknown) {
  const q: Options = Query.parse(args);
  const terms = (q.query?.match(/"[^"]+"|\S+/g) || [])
    .map((x) => x.replace(/^"|"$/g, '').trim().toLowerCase())
    .filter(Boolean);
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
  const feeds = profile.sources.filter((f) => !profile.purged.includes(f.account));
  const { db, conversations, mt } = await open(home, gen);
  try {
    const selected = conversations.filter((c) => {
      const s = c.sourceRef.scope;
      return (
        s &&
        permitted(c, feeds) &&
        (!q.account || s.account === q.account) &&
        (!q.workspace || s.workspace === q.workspace) &&
        (!q.surface || s.surface === q.surface) &&
        (!q.project || [c.projectName, c.workspacePath].includes(q.project)) &&
        (!q.recent || c.projectName === q.project) &&
        (!q.provider || c.source === q.provider) &&
        (!q.turn || s.turns[q.turn])
      );
    });
    const byId = new Map(selected.map((c) => [c.id, c]));
    const hits: { m: Message; c: Conversation; score: number; pos: number }[] = [];
    for (let i = 0; i < selected.length; i += 100) {
      const ids = selected.slice(i, i + 100).map((c) => c.id);
      if (ids.some((id) => !/^[a-f0-9]{32}$/.test(id))) throw Error('invalid conversation id');
      const where = ["conversation_id IN ('" + ids.join("','") + "')"];
      if (q.role) where.push("role = '" + q.role + "'");
      if (q.from) where.push("timestamp >= '" + q.from + "'");
      if (q.to) where.push("timestamp != '' AND timestamp <= '" + q.to + "T23:59:59.999Z'");
      const filter = where.join(' AND ');
      // Token queries use AgentDex FTS. Exact literals and identifiers use the
      // same table's scoped scan to preserve punctuation and substring matches.
      const token = terms.find((t) => /^[a-z0-9]{3,30}$/.test(t));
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
        if (!terms.every((t) => value.includes(t))) continue;
        const pos = value.indexOf(terms[0]!);
        const score = Number(value.includes(terms.join(' '))) + 1 / (1 + value.length / 500);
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
    const ranked = hits.filter((h) => !mirrored.has(h.m.id));
    ranked.sort(
      (a, b) =>
        b.score - a.score ||
        (b.m.timestamp || '').localeCompare(a.m.timestamp || '') ||
        a.m.id.localeCompare(b.m.id),
    );
    const results = ranked
      .slice(q.offset, q.offset + (q.turn ? 7 : q.limit))
      .map((h) => ({ ...result(h.c, h.m, h.pos), t3Alias: aliases.get(h.m.id) }));
    return { total: ranked.length, results };
  } finally {
    db.close();
  }
}
