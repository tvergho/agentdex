import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Command } from 'commander';
import { extractFeed, files, reviewExports, type Feed } from '../../adapters/scoped';
import { createDeterministicId as hash } from '../../adapters/utils';
import { Query, browse, config, status, lookup, permitted, previous, type State } from '../../db/scoped';
import { writeHistory } from '../../db/history';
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
  const lock = join(home, 'sync.lock');
  mkdirSync(lock);
  const temp = 'gen-' + randomUUID(),
    stage = join(home, temp);
  let published = false;
  try {
    const profile = config(home);
    const before = status(home),
      state: State = { generation: before.generation, backend: before.backend, sources: {} };
    if (before.generation && profile.sources.length && !!before.native !== !!profile.sources[0]?.native)
      throw Error('Create a separate profile to switch between native and mapped history');
    if (purge) {
      if (!profile.sources.some((f) => f.account === purge)) throw Error('unknown account');
      profile.purged = [...new Set([...profile.purged, purge])];
      if (!dry) atomic(join(home, 'profile.json'), profile);
    }
    const feeds = profile.sources.filter((f) => !profile.purged.includes(f.account));
    if (profile.sources.some((f) => f.native) || (before.native && !profile.sources.length)) {
      const { refreshNative } = await import('../../db/native');
      const next = await refreshNative(home, stage, before, feeds, dry);
      if (!dry) {
        atomic(join(home, 'current.json'), next);
        published = true;
        if (before.generation && before.generation !== next.generation)
          rmSync(join(home, before.generation), { recursive: true, force: true });
      }
      return next;
    }
    let changed =
      !before.generation || before.backend !== 'sqlite-fts5' ||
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
        writeHistory(stage, all);
        state.backend = 'sqlite-fts5';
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
    rmSync(lock, { recursive: true });
  }
}
export function scoped(program: Command) {
  const home = process.env.DEX_PROFILE;
  if (!home || !isAbsolute(home)) throw Error('DEX_PROFILE must be an absolute directory');
  program.description('Search and manage a private AgentDex profile. Run dex <command> --help for usage.');
  const print = (x: unknown) => console.log(JSON.stringify(x, null, 2));
  program
    .command('init')
    .description('Create a private profile in a new directory')
    .option(
      '--native',
      'Include all local Codex and Claude Code sessions across projects, archives and subagents'
    )
    .action((options) => {
      const sources = options.native
        ? ['codex', 'claude-code'].map((provider) => {
            const codex = provider === 'codex';
            const root = codex
              ? process.env.CODEX_HOME || join(homedir(), '.codex')
              : process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
            if (!isAbsolute(root)) throw Error('Native provider homes must be absolute');
            return {
              key: provider,
              provider,
              root: join(root, '.'),
              native: true,
              approved: true,
              project: 'unassigned',
              workspace: 'local',
              account: 'local',
              surface: codex ? 'rollout' : 'code',
              exclude: [],
              blockTerms: [],
            };
          })
        : [];
      mkdirSync(home, { mode: 0o700 });
      writeFileSync(join(home, 'profile.json'), JSON.stringify({ version: 1, sources }, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
      print({ profile: join(home, 'profile.json') });
    });
  program.command('status').description('Show profile coverage and sync state').action(() => {
    config(home);
    print(status(home));
  });
  program
    .command('sync').description('Refresh the profile from configured sources')
    .option('--dry-run', 'Preview changes without publishing')
    .action(async (o) => print(await refresh(home, !!o.dryRun)));
  program
    .command('purge <account>').description('Remove an account from the active index')
    .requiredOption('--confirm <alias>', 'Repeat the account alias to confirm')
    .action(async (account, o) => {
      if (account !== o.confirm) throw Error('repeat the exact alias');
      print(await refresh(home, false, account));
    });
  program.command('review <key> <keyword>').description('Review export candidates for one source').action((key, keyword) => {
    const p = config(home);
    const f = p.sources.find((item) => item.key === key && !p.purged.includes(item.account));
    if (!f) throw Error('Unknown source');
    print(reviewExports(f, keyword));
  });
  program.command('query <json>').description('Run a structured query against the profile').action(async (json: string) => {
    const { compose } = await import('../../db/compose');
    print(await compose(home, JSON.parse(json)));
  });
  for (const tool of ['conversations', 'messages', 'events'] as const) {
    program.command(tool + ' [json]').description({
      conversations: 'Browse conversations and find chat handles',
      messages: 'Read a chat by message number or native message ID',
      events: 'Browse recorded tool activity',
    }[tool]).action(async (json = '{}') => print(await browse(home, tool, JSON.parse(json))));
  }
  const search = program.command('search [terms...]')
    .description('Search profile messages or expand a turn')
    .option('--distinct', Query.shape.distinct.description)
    .addHelpText('after', '\nExamples\n  dex search timeout --role user --order newest\n  dex search --turn <handle> --radius 2');
  const help: Partial<Record<keyof typeof Query.shape, string>> = {
    role: 'user or assistant', thenRole: 'Role for --then (user or assistant)',
    view: 'full (default), compact, brief, ids or count',
    order: 'relevance (default), newest or oldest', match: 'default, identifier or substring',
    groupBy: 'Count by project, provider, role, branch, day or chat',
    turn: 'Expand a turn handle', radius: 'Neighboring turns on each side (0–3, default 1)',
    from: 'First day (YYYY-MM-DD)', to: 'Last day (YYYY-MM-DD)',
    offset: 'Skip N matches', limit: 'Page size (1–20, default 6)', tail: 'Last 1–2048 characters',
  };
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
    'start', 'tail',
  ] as const)
    search.option('--' + key + ' <value>', help[key] ?? Query.shape[key].description ?? 'Exact ' + key);
  search.action(async (terms: string[], opts) =>
    print(await lookup(home, { ...opts, query: terms.join(' ') || undefined })),
  );
  program
    .command('serve')
    .description('Start read-only MCP over stdio (recall by default on SQLite profiles)')
    .option('--standard', 'Expose the seven individual search, browsing and query tools')
    .option('--recall', 'Require the batched recall interface')
    .action(async (options) => {
      if (options.standard && options.recall) throw Error('Choose either --standard or --recall');
      config(home);
      const state = status(home);
      // Keep older profiles searchable until their first successful SQLite sync.
      const legacy = !!state.generation && state.backend !== 'sqlite-fts5';
      if (legacy && options.recall) throw Error('Recall requires SQLite. Back up the profile and run dex sync first.');
      const { startScopedServer } = await import('../../mcp/server');
      await startScopedServer(home, !options.standard && !legacy);
    });
}
