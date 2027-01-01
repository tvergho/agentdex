import { codingEvents, type CodingEvent } from './coding-events';
import { z } from 'zod';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { SourceTypeSchema, type Conversation, type Message, type SourceRef } from '../schema';
import type { NormalizedConversation } from './types';
import { createDeterministicId as hash, parseTimestamp } from './utils';

const label = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/i);
export const Feed = z
  .object({
    key: label,
    account: label,
    workspace: label,
    project: label,
    surface: label,
    provider: SourceTypeSchema,
    root: z.string().startsWith('/'),
    instance: label.optional(),
    id: z.string().min(1).optional(),
    approved: z.literal(true),
    codingEvents: z.literal(true).optional(),
    folder: z.boolean().default(false),
    native: z.literal(true).optional(),
    discover: z.boolean().default(false),
    // Exact per-conversation allowlist for mixed exports and native databases.
    allow: z.array(z.string().min(1)).default([]),
    blockTerms: z.array(z.string().min(1)).default([]),
    exclude: z.array(z.string()).default([]),
    cwd: z.string().optional(),
  })
  .strict()
  .refine(
    (f) =>
      !f.native ||
      (['codex', 'claude-code'].includes(f.provider) &&
        !f.discover &&
        !f.folder &&
        !f.codingEvents &&
        !f.allow.length &&
        !f.id &&
        f.cwd === undefined &&
        f.root !== '/' &&
        resolve(f.root) === f.root),
    'Native history requires an absolute, dedicated provider home without cwd or ID mappings'
  )
  .refine((f) => !f.codingEvents || f.provider === 'codex', 'codingEvents requires Codex')
  .refine(
    (f) =>
      !f.discover ||
      (['codex', 'claude-code'].includes(f.provider) &&
        !f.folder &&
        !f.id &&
        !f.allow.length &&
        !!f.cwd &&
        f.cwd.startsWith('/') &&
        f.cwd !== '/' &&
        f.root !== '/'),
    'Discovery requires a dedicated transcript directory and exact absolute project cwd'
  );
export type Feed = z.infer<typeof Feed>;
export const Profile = z
  .object({ version: z.literal(1), sources: z.array(Feed), purged: z.array(label).default([]) })
  .strict()
  .refine((p) => new Set(p.sources.map((s) => s.key)).size === p.sources.length, 'duplicate key')
  .refine(
    (p) =>
      !p.sources.some((f) => f.native) ||
      (p.sources.every((f) => f.native) &&
        new Set(p.sources.map((f) => f.provider)).size === p.sources.length),
    'Use a separate native profile with one home per provider'
  );
// Invalidate previously published turns immediately when quarantine rules change.
export const policy = (f: Feed) =>
  hash(
    JSON.stringify(
      f.native
        ? ['native-v1', f.blockTerms, f.exclude, f.project]
        : [f.discover, f.blockTerms, ...(f.codingEvents ? ['events-v1'] : [])]
    )
  );
export type Turn = {
  id: string;
  role: string;
  text: string;
  time?: unknown;
  parent?: string;
  branch?: string;
  ref?: string;
};
type RecordSet = { events?: CodingEvent[]; id: string; turns: Turn[]; nativeId?: string; branch?: string; blocked?: boolean };
export type Batch = { rows: NormalizedConversation[]; removed: string[]; held: number };
const hidden = (feed: Feed, text: string) =>
  feed.blockTerms.some((term) => text.toLowerCase().includes(term.toLowerCase()));
export function clean(s: string) {
  return s
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      '[redacted]',
    )
    .replace(
      /(?:https?:\/\/[^\s?]+[?]\S+|\b(?:bearer|basic)\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]+|(?:password|secret|api[_ -]?key|token|authorization|cookie)\s*["']?\s*[:=]\s*["']?[^\s"',;]+|[\w.-]+@[\w.-]+\.\w+|[A-Za-z0-9_+/=-]{48,})/gi,
      '[redacted]',
    )
    .replace(/<tool_result\b[\s\S]*?(?:<\/tool_result>|$)/gi, '')
    .trim();
}
const stamp = (x: unknown) =>
  typeof x === 'number' && x < 1e11 ? parseTimestamp(x * 1000) : parseTimestamp(x);
export const body = (a: unknown): string =>
  typeof a === 'string'
    ? a
    : Array.isArray(a)
      ? a
          .map((x) =>
            typeof x === 'string'
              ? x
              : x &&
                  typeof x.text === 'string' &&
                  !x.thought &&
                  !x.toolUseId &&
                  (!x.type || ['text', 'input_text', 'output_text'].includes(x.type))
                ? x.text
                : '',
          )
          .join('\n')
      : '';
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('unrecognized or incomplete record');
}
function excluded(x: Record<string, unknown>) {
  return !!(
    x.is_archived ||
    x.archived ||
    x.is_temporary ||
    x.temporary ||
    x.is_private ||
    x.private ||
    x.is_deleted ||
    x.deleted_at ||
    x.excluded ||
    x.is_do_not_remember
  );
}
export function normalizeFeed(f: Feed, sets: RecordSet[]): Batch {
  const rows: NormalizedConversation[] = [],
    removed: string[] = [];
  let held = 0;
  for (const item of sets) {
    check(typeof item.id === 'string' && item.id);
    const id = hash(
      JSON.stringify([f.provider, f.account, f.workspace, f.instance, f.surface, item.id]),
    );
    if (f.exclude.includes(item.id) || item.blocked || item.turns.some((t) => hidden(f, t.text))) {
      removed.push(id);
      held++;
      continue;
    }
    if (!f.native && !f.discover && (f.id ? item.id !== f.id : !f.allow.includes(item.id))) {
      held++;
      continue;
    }
    const scope: NonNullable<SourceRef['scope']> = {
      key: f.key,
      policy: policy(f),
      account: f.account,
      workspace: f.workspace,
      surface: f.surface,
      root: f.root,
      instance: f.instance,
      nativeId: item.nativeId,
      turns: {},
      events: f.codingEvents ? item.events : undefined,
    };
    const messages: Message[] = [];
    for (const t of item.turns) {
      if (t.role !== 'assistant' && t.role !== 'user') continue;
      const content = clean(t.text);
      if (
        !content ||
        /^<(?:environment_context|permissions|system-reminder|turn_aborted|local-command|command-|task-notification)|^# AGENTS\.md instructions/i.test(
          content,
        )
      )
        continue;
      const mid = hash(id, t.id);
      scope.turns[mid] = {
        originalId: t.id,
        reference: t.ref || t.id,
        parent: t.parent,
        branch: t.branch,
      };
      messages.push({
        id: mid,
        role: t.role,
        conversationId: id,
        messageIndex: messages.length,
        content,
        timestamp: stamp(t.time),
      });
    }
    if (!messages.length) {
      held++;
      continue;
    }
    const conversation: Conversation = {
      id,
      source: f.provider,
      projectName: f.project,
      title: f.project,
      workspacePath: f.cwd,
      gitBranch: item.branch,
      createdAt: messages[0]?.timestamp,
      updatedAt: messages.at(-1)?.timestamp,
      messageCount: messages.length,
      sourceRef: { source: f.provider, originalId: item.id, dbPath: f.root, scope },
    };
    rows.push({ conversation, messages, toolCalls: [] });
  }
  return { rows, held, removed };
}

function transcript(f: Feed, raw: string): RecordSet[] {
  const turns: Turn[] = [];
  const events: CodingEvent[] = [];
  const commands = new Map<string, string>();
  let id = '',
    branch = '',
    blocked = false,
    matched = false;
  for (const [i, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    const x = JSON.parse(line);
    if (f.discover && x.cwd && x.cwd !== f.cwd) blocked = true;
    if (
      excluded(x) ||
      (f.cwd && x.cwd && resolve(x.cwd) !== f.cwd && !resolve(x.cwd).startsWith(f.cwd + '/'))
    )
      blocked = true;
    if (f.provider === 'codex') {
      const p = x.payload;
      if (x.type === 'session_meta') {
        if (id && id !== (p.id || p.session_id)) blocked = true;
        if (p.cwd === f.cwd) matched = true;
        if (f.discover && (p.source?.subagent || p.forked_from_id)) blocked = true;
        id ||= p.id || p.session_id;
        branch ||= p.git?.branch;
        if ((f.cwd && p.cwd !== f.cwd) || excluded(p) || p.history_mode === 'ephemeral') blocked = true;
      }
      if (f.discover && x.type === 'turn_context' && p?.cwd && p.cwd !== f.cwd) blocked = true;
      if (f.codingEvents && x.type === 'response_item' && p && (!p.recipient || p.recipient === 'all')) {
        if (excluded(p)) blocked = true;
        for (const event of codingEvents(p, 'L' + (i + 1), stamp(x.timestamp), commands)) {
          if ([event.command, event.file, event.callId].some(v => v && (hidden(f, v) || clean(v) !== v))) blocked = true;
          else events.push(event);
        }
      }
      if (x.type !== 'response_item' || p?.type !== 'message' || (p.recipient && p.recipient !== 'all'))
        continue;
      turns.push({
        id: p.id || 'L' + (i + 1),
        role: p.role,
        text: body(p.content),
        time: x.timestamp,
        ref: 'L' + (i + 1),
      });
    } else {
      if (!['user', 'assistant'].includes(x.type) || x.isMeta || x.isSidechain || x.isCompactSummary)
        continue;
      if (x.cwd === f.cwd) matched = true;
      if (f.discover && !x.sessionId) blocked = true;
      if (id && x.sessionId !== id) blocked = true;
      id = x.sessionId;
      branch = x.gitBranch;
      turns.push({
        id: x.uuid || 'L' + (i + 1),
        parent: x.parentUuid || undefined,
        role: x.type,
        text: body(x.message?.content),
        time: x.timestamp,
        ref: 'L' + (i + 1),
      });
    }
  }
  if (f.discover && !id && !turns.length) return [];
  if (f.discover && !matched) blocked = true;
  check(id && (!f.id || f.id === id));
  return [{ id, turns, branch, blocked, events }];
}

// Export readers accept structured text only. Never flatten tools or download files.
export function snapshot(f: Feed, raw: string): RecordSet[] {
  const data = JSON.parse(raw);
  if (f.provider === 'gemini' && data.sessionId) {
    check(Array.isArray(data.messages));
    return [
      {
        id: data.sessionId,
        blocked: excluded(data),
        turns: data.messages.map((m: Record<string, string>) => ({
          id: m.id,
          role: m.type === 'gemini' ? 'assistant' : m.type,
          text: body(m.content),
          time: m.timestamp,
        })),
      },
    ];
  }
  const items = Array.isArray(data) ? data : data.conversations;
  check(Array.isArray(items));
  return items.map((x) => {
    const turns: Turn[] = [];
    let id = x.conversation_id || x.uuid || x.id,
      blocked = excluded(x) || hidden(f, String(x.title || x.name || ''));
    if (f.provider === 'chatgpt') {
      check(x.mapping && typeof x.mapping === 'object');
      for (const [key, v] of Object.entries(x.mapping)) {
        const n = v as {
          parent: string;
          message?: {
            id: string;
            author: { role: string };
            content: { parts: unknown };
            create_time: number;
            metadata?: { is_visually_hidden_from_conversation: boolean };
          };
        };
        const m = n.message;
        if (!m || m.metadata?.is_visually_hidden_from_conversation) continue;
        turns.push({
          id: m.id || key,
          parent: n.parent || undefined,
          branch: key,
          role: m.author.role,
          text: body(m.content?.parts),
          time: m.create_time,
          ref: key,
        });
      }
    } else if (f.provider === 'claude') {
      check(Array.isArray(x.chat_messages));
      for (const m of x.chat_messages)
        turns.push({
          id: m.uuid,
          role: m.sender === 'human' ? 'user' : m.sender,
          text: m.text || body(m.content),
          time: m.created_at,
          parent: m.parent_message_uuid,
        });
    } else if (f.provider === 'gemini') {
      check(typeof x.title === 'string' && x.time && /^Prompted /.test(x.title));
      id = x.titleUrl?.match(/gemini\.google\.com\/app\/([a-z0-9-]+)/i)?.[1] || hash(x.time, x.title); // My Activity is an event, not a reconstructed conversation.
      turns.push({ id: hash(x.time, x.title), role: 'user', text: x.title.slice(9), time: x.time });
    } else if (f.provider === 'grok') {
      const c = x.conversation || x;
      id = c.id || c.conversation_id;
      blocked ||= excluded(c);
      check(Array.isArray(x.responses));
      for (const r of x.responses) {
        const m = r.response || r;
        turns.push({
          id: m._id || m.id || m.response_id,
          role: m.sender === 'human' ? 'user' : m.sender === 'assistant' ? 'assistant' : m.sender,
          text: body(m.message),
          time: m.create_time?.$date || m.create_time || m.created_at,
          parent: m.parent_response_id,
        });
      }
    } else throw Error('unknown format');
    check(id && turns.every((t) => t.id && typeof t.id === 'string'));
    return { id, turns, blocked };
  });
}

function database(f: Feed): RecordSet[] {
  const db = new Database(f.root, { readonly: true, fileMustExist: true, timeout: 3000 });
  try {
    const query = (sql: string, ...args: string[]) =>
      db.prepare(sql).all(...args) as Record<string, string>[];
    const records: RecordSet[] = [];
    db.exec('BEGIN');
    for (const id of f.id ? [f.id] : f.allow) {
      const turns: Turn[] = [];
      let nativeId: string | undefined,
        blocked = false,
        branch: string | undefined;
      if (f.provider === 'antigravity') {
        // Provider-maintained text chunks. No reconstruction of opaque step blobs.
        for (const r of query(
          'SELECT chunk_index,chunk_first_step,chunk_last_step,user_body,agent_body,archived,(SELECT last_modified_time FROM conversation_summaries s WHERE s.conversation_id=conversations_fts.conversation_id) last_modified_time FROM conversations_fts WHERE conversation_id=? AND chunk_index>=0 ORDER BY chunk_index',
          id,
        )) {
          if (Number(r.archived)) blocked = true;
          for (const role of ['user', 'assistant']) {
            const text = role === 'user' ? r.user_body : r.agent_body;
            if (text)
              turns.push({
                role,
                text,
                id: r.chunk_index + '-' + role,
                ref: 'steps ' + r.chunk_first_step + '..' + r.chunk_last_step,
                time: r.last_modified_time,
              });
          }
        }
      } else if (f.provider === 'opencode') {
        const [session] = query('SELECT directory,time_archived FROM session WHERE id=?', id);
        if (!session) continue;
        blocked = !!session.time_archived || (!!f.cwd && session.directory !== f.cwd);
        if (!blocked)
          for (const r of query(
            "SELECT m.id,m.time_created,json_extract(m.data,'$.role') role,p.data FROM message m JOIN part p ON m.id=p.message_id WHERE m.session_id=? AND json_extract(p.data,'$.type')='text' ORDER BY m.time_created,p.time_created,p.id",
            id,
          )) {
            const p = JSON.parse(r.data!);
            if (p.synthetic || p.ignored) continue;
            const last = turns.at(-1);
            if (last && last.id === r.id) last.text += '\n' + body(p.text);
            else turns.push({ id: r.id!, role: r.role!, time: r.time_created, text: body(p.text) });
          }
      } else if (f.provider === 'cursor') {
        const kv = (key: string) => query('SELECT value FROM cursorDiskKV WHERE key=?', key)[0]?.value;
        const v = kv('composerData:' + id);
        if (!v) continue;
        const c = JSON.parse(v);
        blocked = excluded(c) || !!c.isArchived;
        const seen = new Set<string>();
        const add = (m: Record<string, unknown>, bubbleId: string) => {
          if ((m.type !== 1 && m.type !== 2) || typeof m.text !== 'string' || seen.has(bubbleId))
            return;
          seen.add(bubbleId);
          turns.push({
            id: bubbleId,
            role: m.type === 1 ? 'user' : 'assistant',
            text: body(m.text),
            time: m.createdAt || c.createdAt,
          });
        };
        for (const h of c.fullConversationHeadersOnly || []) {
          const b = kv('bubbleId:' + id + ':' + h.bubbleId);
          if (b) add(JSON.parse(b), h.bubbleId);
        }
        // Legacy inline array (older Cursor builds). Only type 1/2 plain .text is read.
        const legacy: unknown = c.conversation;
        if (Array.isArray(legacy))
          legacy.forEach((m, i) => {
            if (!m || typeof m !== 'object') return;
            const bid = (m as Record<string, unknown>).bubbleId;
            add(
              m as Record<string, unknown>,
              typeof bid === 'string' && bid ? bid : hash('cursor-legacy', id, i),
            );
          });
      } else if (f.provider === 't3') {
        const [thread] = query(
          'SELECT payload_json,deleted_at,archived_at,provider_instance_id FROM orchestration_v2_projection_threads WHERE thread_id=?',
          id,
        );
        if (!thread) continue;
        const obj = JSON.parse(thread.payload_json!);
        check(f.instance && f.instance === thread.provider_instance_id && f.workspace === obj.projectId);
        blocked = !!(thread.deleted_at || thread.archived_at);
        branch = obj.branch || undefined;
        const refs = query(
          'SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE thread_id=? AND provider_instance_id=?',
          id,
          f.instance,
        );
        const ref = refs.length === 1 && JSON.parse(refs[0]!.payload_json!).nativeThreadRef;
        if (ref?.strength === 'strong' && !obj.forkedFrom) nativeId = ref.nativeId;
        if (!blocked)
          for (const r of query(
            'SELECT message_id,role,created_at,payload_json FROM orchestration_v2_projection_messages WHERE thread_id=? AND streaming=0 ORDER BY created_at,message_id',
            id,
          ))
            turns.push({
              id: r.message_id!,
              role: r.role!,
              text: body(JSON.parse(r.payload_json!).text),
              time: r.created_at,
            });
      } else throw Error('unsupported database');
      if (turns.length || blocked) records.push({ id, turns, nativeId, branch, blocked });
    }
    return records;
  } finally {
    db.close();
  }
}

const exportMember =
  /^(?:conversations(?:[-_]\d+)?|MyActivity(?:[-_]\d+)?|prod-grok-backend[^/]*)\.json$/i;
function* documents(p: string) {
  const maxBuffer = 256 * 1024 * 1024;
  if (/\.zip$/i.test(p)) {
    // Never unpack an archive. Only named JSON members are streamed to memory.
    const names = execFileSync('/usr/bin/unzip', ['-Z1', p], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const accepted = names
      .split('\n')
      .filter(
        (n) =>
          exportMember.test(n.split('/').at(-1)!) &&
          !/[?*\[\]\\]/.test(n) &&
          !n.split('/').includes('..') &&
          (!/MyActivity/i.test(n) || /gemini|bard/i.test(n)),
      );
    // Some multipart exports contain only media in later parts.
    for (const n of accepted)
      yield execFileSync('/usr/bin/unzip', ['-p', p, n], {
        encoding: 'utf8',
        maxBuffer,
        timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
  } else {
    check(statSync(p).size < maxBuffer);
    yield p.endsWith('.zst')
      ? execFileSync('zstd', ['-dc', '--', p], { encoding: 'utf8', maxBuffer })
      : readFileSync(p, 'utf8');
  }
}
export function files(f: Feed) {
  check(realpathSync(f.root) === resolve(f.root));
  if (f.discover) {
    // Only direct transcripts and the standard Codex YYYY/MM/DD layout.
    const paths: string[] = [];
    const walk = (dir: string, depth: number) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name);
        if (e.isFile() && /\.jsonl(?:\.zst)?$/.test(e.name)) paths.push(path);
        if (e.isDirectory() && f.provider === 'codex' && depth < 3 &&
            (depth === 0 ? /^\d{4}$/ : /^\d{2}$/).test(e.name)) walk(path, depth + 1);
        if (paths.length > 10000) throw Error('narrow the discovery root');
      }
    };
    walk(f.root, 0);
    return paths.sort();
  }
  if (!f.folder) return [f.root];
  return readdirSync(f.root, { withFileTypes: true })
    .filter((e) => e.isFile() && (exportMember.test(e.name) || /\.zip$/i.test(e.name)))
    .map((e) => join(f.root, e.name))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
}
export function extractFeed(f: Feed, paths: string[]): Batch {
  if (!f.folder && /\.(?:sqlite|db|vscdb)$/.test(f.root)) return normalizeFeed(f, database(f));
  const sets: RecordSet[] = [];
  for (const p of paths) {
    for (const raw of documents(p)) {
      const part = ['codex', 'claude-code'].includes(f.provider) ? transcript(f, raw) : snapshot(f, raw);
      for (const item of part) {
        if (f.discover) {
          for (const t of item.turns) t.ref = relative(f.root, p) + ':' + t.ref;
        }
        sets.push(item);
      }
    }
  }
  return normalizeFeed(f, sets);
}

// Operator-only review. No body snippets, no MCP exposure, no new index.
export function reviewExports(feed: Feed, keyword: string) {
  if (!feed.folder || !keyword.trim()) throw Error('Choose an export folder and project keyword');
  const found = new Map<string, string>();
  for (const p of files(feed)) {
    for (const raw of documents(p)) {
      const data = JSON.parse(raw);
      const items = Array.isArray(data) ? data : data.conversations;
      check(Array.isArray(items));
      for (const x of items) {
        const c = x.conversation || x;
        const title = c.name || c.title;
        if (typeof title !== 'string' || hidden(feed, title) || excluded(x) || excluded(c)) continue;
        if (!title.toLowerCase().includes(keyword.toLowerCase())) continue;
        const id =
          c.conversation_id ||
          c.uuid ||
          c.id ||
          (feed.provider === 'gemini' && c.time
            ? snapshot(feed, JSON.stringify([x]))[0]?.id
            : undefined);
        if (!id || feed.exclude.includes(id)) continue;
        found.set(id, feed.provider === 'gemini' ? 'Activity event' : clean(title).slice(0, 90));
        if (found.size >= 50) return [...found];
      }
    }
  }
  return [...found];
}
