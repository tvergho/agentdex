// Explicit whole-store mode. A working directory labels evidence but never
// authorizes a read. Only open files under the configured provider home.
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { constants, existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import Database from 'better-sqlite3';
import { body, normalizeFeed, policy, type Feed, type Turn } from './scoped';
import { createDeterministicId as hash } from './utils';

type Catalog = { cwd?: string; denied?: boolean; parents: string[] };
export type Input = { path: string; id: string; stamp: string; catalog?: Catalog };
export type Info = {
  id: string;
  parents: string[];
  reason?: string;
  digest?: string;
  chat?: string;
  messages?: number;
  first?: string;
  last?: string;
};

function catalog(root: string) {
  const result = new Map<string, Catalog>();
  const file = readdirSync(root)
    .filter((n) => /^state_\d+\.sqlite$/.test(n))
    .sort((a, b) => Number(b.slice(6, -7)) - Number(a.slice(6, -7)))[0];
  if (!file) return result;
  const path = join(root, file);
  if (realpathSync(path) !== path) throw Error('Unsafe Codex catalog');
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const columns = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all('threads'));
    const fields = ['id', 'cwd', 'memory_mode', 'history_mode', 'attached_thread_parent_id'].filter((k) =>
      columns.has(k)
    );
    if (!columns.has('id')) throw Error('Unsupported Codex catalog');
    for (const entry of db.prepare('SELECT ' + fields.join(',') + ' FROM threads').iterate()) {
      const row = entry as Record<string, string>;
      result.set(row.id!, {
        cwd: row.cwd,
        denied: row.memory_mode === 'disabled' || row.history_mode === 'ephemeral',
        parents: row.attached_thread_parent_id ? [row.attached_thread_parent_id] : [],
      });
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'").get()) {
      for (const edge of db
        .prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges')
        .iterate()) {
        const e = edge as { parent_thread_id: string; child_thread_id: string };
        const child = result.get(e.child_thread_id) ?? { parents: [] as string[] };
        child.parents.push(e.parent_thread_id);
        result.set(e.child_thread_id, child);
      }
    }
    return result;
  } finally {
    db.close();
  }
}

function signature(s: import('node:fs').BigIntStats) {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

export function inventory(f: Feed) {
  const files: Input[] = [],
    denied = new Set(f.exclude),
    children = new Map<string, string[]>();
  if (!existsSync(f.root)) return { files, denied, children };
  if (realpathSync(f.root) !== f.root) throw Error('Unsafe native root');
  const codex = f.provider === 'codex';
  const threads = codex ? catalog(f.root) : new Map<string, Catalog>();
  // Preserve catalog edges through ancestors with no local transcript.
  for (const [id, t] of threads) {
    if (t.denied) denied.add(id);
    for (const parent of t.parents) {
      const list = children.get(parent) ?? [];
      list.push(id);
      children.set(parent, list);
    }
  }
  function walk(dir: string) {
    if (realpathSync(dir) !== dir) throw Error('Unsafe transcript directory');
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !/\.jsonl(?:\.zst)?$/.test(entry.name)) continue;
      const name = entry.name.replace(/\.jsonl(?:\.zst)?$/, '');
      const id = codex
        ? (name.match(/(?:^|-)([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i)?.[1] ?? name)
        : name;
      const stat = lstatSync(path, { bigint: true });
      if (!stat.isFile()) continue;
      files.push({ id, path, stamp: signature(stat), catalog: threads.get(id) });
    }
  }
  for (const name of codex ? ['sessions', 'archived_sessions'] : ['projects']) {
    const dir = join(f.root, name);
    if (existsSync(dir)) walk(dir);
  }
  return { files, denied, children };
}

// Open once, check the same inode against discovery, and never pass a
// transcript path or body as a command-line argument.
async function lines(input: Input, add: (line: string, n: number) => void) {
  const fd = await open(input.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    // Bound active JSONL sessions to complete records in the discovered
    // prefix. Appends are picked up by the next scan. Never split a zstd frame.
    const [dev, ino, length] = input.stamp.split(':');
    const size = Number(length);
    async function checkFile() {
      const st = await fd.stat({ bigint: true });
      if (realpathSync(input.path) !== input.path) throw Error('changed');
      if (signature(st) === input.stamp) return;
      if (
        input.path.endsWith('.zst') ||
        String(st.dev) !== dev ||
        String(st.ino) !== ino ||
        !size ||
        st.size <= BigInt(size)
      )
        throw Error('changed');
      const last = Buffer.alloc(1);
      await fd.read(last, 0, 1, size - 1);
      if (last[0] !== 10) throw Error('changed');
    }
    await checkFile();
    if (!size) return;
    const child = input.path.endsWith('.zst')
      ? spawn('zstd', ['-dc'], { stdio: [fd.fd, 'pipe', 'ignore'] })
      : undefined;
    const done =
      child &&
      new Promise<boolean>((ok) => {
        child.once('error', () => ok(false));
        child.once('close', (code) => ok(code === 0));
      });
    const stream = child?.stdout ?? fd.createReadStream({ autoClose: false, start: 0, end: size - 1 });
    try {
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      let n = 0;
      for await (const line of reader) add(line, ++n);
      if (done && !(await done)) throw Error('zstd');
      await checkFile();
    } finally {
      stream.destroy();
      if (child && child.exitCode === null) child.kill();
    }
  } finally {
    await fd.close();
  }
}

function privateRecord(x: Record<string, unknown> | undefined) {
  return (
    x &&
    (x.private ||
      x.is_private ||
      x.isPrivate ||
      x.is_deleted ||
      x.deleted ||
      x.deleted_at ||
      x.excluded ||
      x.ephemeral ||
      x.isEphemeral ||
      x.temporary ||
      x.is_temporary ||
      x.is_do_not_remember ||
      x.do_not_remember ||
      x.history_mode === 'ephemeral' ||
      x.memory_mode === 'disabled')
  );
}

export async function readNative(f: Feed, input: Input, denied: Set<string>) {
  const digest = createHash('sha256');
  const { path, id, catalog } = input;
  const codex = f.provider === 'codex';
  const agent = !codex && id.startsWith('agent-');
  const parents = new Set(catalog?.parents);
  const turns: Turn[] = [],
    seen = new Set<string>();
  const terms = f.blockTerms.map((t) => t.toLowerCase());
  const blocked = (value: unknown) =>
    typeof value === 'string' && terms.some((t) => value.toLowerCase().includes(t));
  let session = '',
    cwd = catalog?.cwd,
    branch: string | undefined,
    reason = '';
  if (denied.has(id)) return { info: { id, parents: [...parents], reason: 'excluded' } as Info };
  if (blocked(path) || blocked(cwd)) reason = 'blocked';
  try {
    await lines(input, (line, n) => {
      digest.update(line).update('\n');
      if (!line.trim()) return;
      const x = JSON.parse(line),
        p = codex ? x.payload : x;
      if (privateRecord(x) || privateRecord(p) || privateRecord(p?.metadata)) reason = 'private';
      if (!p) return;
      if (blocked(p.cwd) || blocked(p.git?.repository_url) || blocked(p.git?.branch) || blocked(p.gitBranch))
        reason = 'blocked';
      if (typeof p.cwd === 'string' && p.cwd.startsWith('/')) cwd ||= resolve(p.cwd);
      const ref = 'L' + n;
      if (codex && x.type === 'session_meta') {
        const native = p.id || p.session_id;
        if (native !== id) reason = 'identity';
        session = native;
        for (const parent of [
          p.parent_thread_id,
          p.forked_from_id,
          p.forked_from,
          p.source?.subagent?.thread_spawn?.parent_thread_id,
        ])
          if (typeof parent === 'string') parents.add(parent);
        branch ||= p.git?.branch;
        return;
      }
      if (codex) {
        if (x.type !== 'response_item' || p.type !== 'message' || (p.recipient && p.recipient !== 'all'))
          return;
      } else {
        if (!['user', 'assistant'].includes(x.type)) return;
        if (!x.sessionId || (session && session !== x.sessionId)) reason = 'identity';
        session = x.sessionId;
        branch ||= x.gitBranch;
        if (x.isMeta || x.isCompactSummary) return;
      }
      const role = codex ? p.role : x.type;
      if (!['user', 'assistant'].includes(role)) return;
      const text = body(codex ? p.content : x.message?.content);
      const key = (codex ? p.id : x.uuid) || ref;
      if (blocked(text)) reason = 'blocked';
      if (!text || seen.has(key)) return;
      seen.add(key);
      turns.push({ id: key, role, text, ref, time: x.timestamp, parent: x.parentUuid || undefined });
    });
  } catch (e) {
    reason =
      e instanceof SyntaxError
        ? 'malformed'
        : e instanceof Error && e.message === 'zstd'
          ? 'zstd'
          : 'unreadable';
  }
  const valid = typeof session === 'string' && /^[\w-]+$/.test(session);
  if (agent && valid) parents.add(session);
  const original = agent && valid ? session + '/' + id : id;
  if (!reason && (!valid || (!agent && session !== id))) reason = turns.length ? 'identity' : 'empty';
  if (denied.has(original)) reason = 'excluded';
  const info: Info = { id: original, parents: [...parents] };
  if (reason) return { info: { ...info, reason } };
  if (cwd && !cwd.startsWith('/')) cwd = undefined;
  const name = basename(cwd || '');
  const project = !name
    ? f.project
    : /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(name)
      ? name
      : 'project-' + hash(cwd!).slice(0, 12);
  const row = normalizeFeed({ ...f, cwd, project }, [
    { id: original, branch, turns, nativeId: agent ? session : undefined },
  ]).rows[0];
  if (!row) return { info: { ...info, reason: 'empty' } };
  row.conversation.sourceRef.dbPath = path;
  row.conversation.sourceRef.scope!.policy = policy(f);
  const c = row.conversation;
  return {
    info: {
      ...info,
      digest: digest.digest('hex'),
      chat: c.id,
      messages: c.messageCount,
      first: c.createdAt,
      last: c.updatedAt,
    },
    row,
  };
}
