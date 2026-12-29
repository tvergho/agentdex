import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Command } from 'commander';
import { extractFeed, files, reviewExports, type Feed } from '../../adapters/scoped';
import { createDeterministicId as hash } from '../../adapters/utils';
import { browse, config, status, lookup, permitted, previous, type State } from '../../db/scoped';
import { closeConnection, connect, rebuildFtsIndex } from '../../db';
import { conversationRepo, messageRepo, syncStateRepo } from '../../db/repository';
import type { NormalizedConversation } from '../../adapters/types';

function atomic(path: string, value: unknown) {
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
function fingerprint(f: Feed, paths: string[]) {
  const list = paths.flatMap((p) => (existsSync(p + '-wal') ? [p, p + '-wal'] : [p]));
  return hash(
    JSON.stringify(f),
    ...list.map((p) => {
      const s = statSync(p);
      return JSON.stringify([p, s.ino, s.mtimeMs, s.size]);
    }),
  );
}
function merge(old: NormalizedConversation | undefined, next: NormalizedConversation) {
  if (!old) return next;
  const a = old.conversation.sourceRef.scope!,
    b = next.conversation.sourceRef.scope!;
  if (a.key !== b.key) throw Error('conflicting sources');
  b.turns = { ...a.turns, ...b.turns };
  const map = new Map([...old.messages, ...next.messages].map((m) => [m.id, m]));
  next.messages = [...map.values()].sort(
    (x, y) => (x.timestamp || '').localeCompare(y.timestamp || '') || x.messageIndex - y.messageIndex,
  );
  next.messages.forEach((m, i) => (m.messageIndex = i));
  next.conversation.messageCount = map.size;
  next.conversation.createdAt = next.messages[0]?.timestamp;
  next.conversation.updatedAt = next.messages.at(-1)?.timestamp;
  return next;
}
export async function refresh(home: string, dry = false, purge?: string) {
  process.umask(0o077);
  const profile = config(home);
  const lock = join(home, 'sync.lock');
  mkdirSync(lock);
  const temp = 'gen-' + randomUUID(),
    stage = join(home, temp);
  const original = process.env.DEX_DATA_DIR;
  let published = false;
  try {
    const before = status(home),
      state: State = { generation: before.generation, sources: {} };
    if (purge) {
      if (!profile.sources.some((f) => f.account === purge)) throw Error('unknown account');
      profile.purged = [...new Set([...profile.purged, purge])];
      if (!dry) atomic(join(home, 'profile.json'), profile);
    }
    const feeds = profile.sources.filter((f) => !profile.purged.includes(f.account));
    let changed =
      !before.generation ||
      !!purge ||
      Object.keys(before.sources).some((k) => !feeds.some((f) => f.key === k));
    const updates = new Map<string, ReturnType<typeof extractFeed>>();
    for (const f of feeds) {
      const old = before.sources[f.key];
      const checked = new Date().toISOString();
      const record = (state.sources[f.key] = { ...old, checked });
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const paths = files(f);
          if (!paths.length) throw Error(f.discover ? 'awaiting transcripts' : 'awaiting export');
          const fp = fingerprint(f, paths);
          if (fp !== old?.fingerprint || !before.generation) {
            const batch = extractFeed(f, paths);
            if (!batch.rows.length && !batch.removed.length && !batch.held) throw Error('no records');
            if (fp !== fingerprint(f, files(f))) throw Error('source changed');
            updates.set(f.key, batch);
            changed = true;
            record.fingerprint = fp;
            record.success = checked;
            record.held = batch.held;
          }
          delete record.error;
          break;
        } catch (e) {
          if (e instanceof Error && ['awaiting export', 'awaiting transcripts'].includes(e.message)) {
            record.error = e.message;
            break;
          }
          if (attempt < 2) {
            await delay(100 * 2 ** attempt);
            continue;
          }
          record.error =
            e instanceof SyntaxError
              ? 'invalid JSON'
              : (e as NodeJS.ErrnoException).code ||
                (e instanceof Error &&
                ['source changed', 'no records', 'unrecognized or incomplete record'].includes(e.message)
                  ? e.message
                  : 'unreadable schema or source');
        }
      }
    }
    if (changed) {
      const rows = before.generation
        ? await previous(home, before.generation)
        : new Map<string, NormalizedConversation>();
      for (const [id, r] of rows) if (!permitted(r.conversation, feeds)) rows.delete(id);
      for (const batch of updates.values()) {
        for (const row of batch.rows)
          rows.set(row.conversation.id, merge(rows.get(row.conversation.id), row));
      }
      // Tombstones and exclusions take priority across all parts of a snapshot.
      for (const batch of updates.values()) for (const id of batch.removed) rows.delete(id);
      const all = [...rows.values()];
      for (const f of feeds) {
        const subset = all.filter((r) => r.conversation.sourceRef.scope?.key === f.key);
        const times = subset
          .flatMap((r) => r.messages.map((m) => m.timestamp))
          .filter(Boolean)
          .sort();
        Object.assign(state.sources[f.key]!, {
          count: subset.length,
          messages: subset.reduce((n, r) => n + r.messages.length, 0),
          earliest: times[0],
          latest: times.at(-1),
        });
      }
      if (!dry) {
        mkdirSync(stage);
        process.env.DEX_DATA_DIR = stage;
        await connect();
        await conversationRepo.bulkUpsert(all.map((r) => r.conversation));
        const messages = all.flatMap((r) => r.messages);
        for (let i = 0; i < messages.length; i += 500)
          await messageRepo.bulkInsert(messages.slice(i, i + 500));
        if (messages.length) await rebuildFtsIndex();
        await syncStateRepo.insertInitial(feeds.flatMap((f) => {
          const success = state.sources[f.key]!.success;
          return success ? [{
            source: f.provider,
            workspacePath: f.workspace,
            dbPath: f.key,
            lastSyncedAt: success,
            lastMtime: Date.parse(success),
          }] : [];
        }));
        if ((await messageRepo.count()) !== messages.length) throw Error('incomplete write');
        await closeConnection();
        state.generation = temp;
      }
    }
    if (!dry) {
      atomic(join(home, 'current.json'), state);
      published = true;
      if (changed && before.generation && /^gen-[a-f0-9-]+$/.test(before.generation))
        rmSync(join(home, before.generation), { recursive: true, force: true });
    }
    return state;
  } finally {
    if (!published && existsSync(stage)) rmSync(stage, { recursive: true, force: true });
    if (original === undefined) delete process.env.DEX_DATA_DIR;
    else process.env.DEX_DATA_DIR = original;
    rmSync(lock, { recursive: true });
  }
}
export function scoped(program: Command) {
  const home = process.env.DEX_PROFILE;
  if (!home || !isAbsolute(home)) throw Error('DEX_PROFILE must be an absolute directory');
  const print = (x: unknown) => console.log(JSON.stringify(x, null, 2));
  program.command('init').description('Create an empty private profile in a new directory').action(() => {
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, 'profile.json'), JSON.stringify({ version: 1, sources: [] }) + '\n', {
      mode: 0o600, flag: 'wx',
    });
    print({ profile: join(home, 'profile.json') });
  });
  program.command('status').action(() => {
    config(home);
    print(status(home));
  });
  program
    .command('sync')
    .option('--dry-run')
    .action(async (o) => print(await refresh(home, !!o.dryRun)));
  program
    .command('purge <account>')
    .requiredOption('--confirm <alias>')
    .action(async (account, o) => {
      if (account !== o.confirm) throw Error('repeat the exact alias');
      print(await refresh(home, false, account));
    });
  program.command('review <key> <keyword>').action((key, keyword) => {
    const p = config(home);
    const f = p.sources.find((item) => item.key === key && !p.purged.includes(item.account));
    if (!f) throw Error('Unknown source');
    print(reviewExports(f, keyword));
  });
  for (const tool of ['conversations', 'messages', 'events'] as const) {
    program.command(tool + ' [json]').action(async (json = '{}') => print(await browse(home, tool, JSON.parse(json))));
  }
  const search = program.command('search [terms...]').option('--distinct');
  for (const key of [
    'account',
    'workspace',
    'provider',
    'project',
    'role',
    'surface',
    'from',
    'to',
    'offset',
    'limit',
    'turn',
    'radius',
    'conversation', 'chat', 'branch', 'exclude', 'require', 'near', 'then', 'thenRole', 'within', 'view', 'groupBy',
    'match',
    'combine',
    'order',
    'start',
  ])
    search.option('--' + key + ' <value>');
  search.action(async (terms: string[], opts) =>
    print(await lookup(home, { ...opts, query: terms.join(' ') || undefined })),
  );
  program.command('serve').action(async () => {
    const { startScopedServer } = await import('../../mcp/server');
    await startScopedServer(home);
  });
}
