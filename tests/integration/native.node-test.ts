import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
const codex = (id: string, text: string, meta = {}) =>
  [
    { type: 'session_meta', payload: { id, ...meta } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n') + '\n';
const claude = (sessionId: string, text: string, attrs = {}) =>
  JSON.stringify({
    type: 'assistant',
    sessionId,
    uuid: 'original',
    message: { content: text },
    ...attrs,
  }) + '\n';

function fixture() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'native-test-'));
  const profile = join(home, 'profile');
  const env = { HOME: home, DEX_PROFILE: profile, PATH: process.env.PATH!, CODEX_HOME: join(home, 'codex') };
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [entry, ...args], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
  run('init', '--native');
  const file = join(profile, 'profile.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const save = () => writeFileSync(file, JSON.stringify(config));
  const cc = join(home, '.claude/projects/moved');
  const sessions = join(env.CODEX_HOME, 'sessions/2026/01/02');
  const archive = join(env.CODEX_HOME, 'archived_sessions');
  for (const d of [cc, sessions, archive]) mkdirSync(d, { recursive: true });
  return { home, profile, env, run, cc, sessions, archive, config, save };
}

test('whole-store sync, incremental replacement, FTS deletion, and live MCP revocation', async (t) => {
  const { home, profile, env, run, cc, sessions, archive, config, save } = fixture();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = '11111111-1111-1111-1111-111111111111';
  const src = join(sessions, 'rollout-date-' + id + '.jsonl');
  writeFileSync(src, codex(id, 'sequoia', { cwd: '/absent/alpha' }));
  writeFileSync(join(cc, 'main.jsonl'), claude('main', 'evergreen'));
  const sub = join(cc, 'main/subagents/nested');
  mkdirSync(sub, { recursive: true });
  writeFileSync(
    join(sub, 'agent-child.jsonl'),
    claude('main', 'firwood', { isSidechain: true, cwd: '/gone/beta' })
  );
  assert.equal(run('sync', '--dry-run').sources.codex.count, 1);
  assert.equal(run('status').generation, undefined);
  const first = run('sync');
  assert.equal(first.sources['claude-code'].count, 2);
  const again = run('sync');
  assert.equal(again.generation, first.generation);
  assert.equal(again.sources.codex.scanned, 0);
  assert.equal(run('search', 'sequoia', '--project', 'alpha').total, 1);
  assert.equal(run('search', 'evergreen', '--project', 'unassigned').total, 1);
  const client = new Client({ name: 'synthetic', version: '1' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry, 'serve'], env, stderr: 'pipe' })
  );
  t.after(() => client.close());
  async function recall() {
    const response = await client.callTool({
      name: 'recall',
      arguments: {
        project: 'beta',
        provider: 'claude-code',
        requests: [{ session: 'main/agent-child', limit: 1 }],
      },
    });
    assert(!response.isError);
    return JSON.parse((response.content as { text: string }[])[0]!.text).results[0].total;
  }
  assert.equal(await recall(), 1);
  const moved = join(archive, id + '.jsonl');
  renameSync(src, moved);
  writeFileSync(moved, codex(id, 'sassafras', { cwd: '/tmp/gamma', archived: true }));
  const next = run('sync');
  assert.equal(next.sources.codex.scanned, 1);
  assert.equal(next.sources['claude-code'].scanned, 0);
  assert.equal(run('search', 'sequoia').total, 0);
  assert.equal(run('search', 'sassafras', '--project', 'gamma').total, 1);
  const db = new Database(join(profile, next.generation, 'history.sqlite'), { readonly: true });
  assert.equal(db.prepare("SELECT count(*) FROM terms WHERE terms MATCH 'sequoia'").pluck().get(), 0);
  db.close();
  config.sources[1].exclude = ['main'];
  save();
  assert.equal(await recall(), 0);
  rmSync(moved);
  const gone = run('sync');
  assert.equal(gone.sources.codex.count, 0);
  assert.equal(gone.sources['claude-code'].count, 0);
  assert.equal(await recall(), 0);
  config.sources[1].exclude = [];
  save();
  run('sync');
  assert.equal(await recall(), 1);
  run('purge', 'local', '--confirm', 'local');
  assert.equal(await recall(), 0);
});

test('quarantine is transitive and survives malformed input and duplicates', (t) => {
  const { home, env, run, cc, sessions, archive, config, save } = fixture();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  config.sources[0].blockTerms = ['forbidden'];
  save();
  const add = (id: string, meta = {}) =>
    writeFileSync(join(sessions, id + '.jsonl'), codex(id, 'sentinel', meta));
  add('parent', { cwd: '/forbidden' });
  add('child', { forked_from_id: 'parent' });
  add('leaf', { source: { subagent: { thread_spawn: { parent_thread_id: 'child' } } } });
  add('other', { history_mode: 'ephemeral' });
  add('private', { is_private: true });
  add('disabled');
  add('allowed');
  const db = new Database(join(env.CODEX_HOME, 'state_5.sqlite'));
  db.exec(
    "CREATE TABLE threads(id TEXT,memory_mode TEXT); INSERT INTO threads VALUES('disabled','disabled')"
  );
  db.close();
  symlinkSync(join(sessions, 'allowed.jsonl'), join(sessions, 'link.jsonl'));
  writeFileSync(join(cc, 'wrong.jsonl'), claude('other', 'sentinel'));
  writeFileSync(join(cc, 'broken.jsonl'), '{');
  const result = run('sync');
  assert.equal(result.sources.codex.count, 1);
  assert.equal(result.sources.codex.skipped.family ?? result.sources.codex.skipped.excluded, 2);
  assert.equal(result.sources['claude-code'].skipped.malformed, 1);
  assert.equal(run('search', 'sentinel').total, 1);
  const dup = join(archive, 'allowed.jsonl');
  writeFileSync(dup, codex('allowed', 'alternate'));
  assert.equal(run('sync').sources.codex.skipped.duplicate, 2);
  assert.equal(run('search', 'sentinel').total, 0);
  rmSync(dup);
  assert.equal(run('sync').sources.codex.count, 1);
  writeFileSync(join(sessions, 'parent.jsonl'), codex('parent', 'safe'));
  assert.equal(run('sync').sources.codex.count, 4);
});

test('compressed Codex archive is searchable or explicitly reported', (t) => {
  const { home, run, archive } = fixture();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const z = spawnSync('zstd', ['-qc'], { input: codex('sample', 'maple') });
  writeFileSync(join(archive, 'sample.jsonl.zst'), z.status === 0 ? z.stdout : Buffer.from('missing'));
  const s = run('sync').sources.codex;
  if (z.status === 0) assert.equal(run('search', 'maple').total, 1);
  else assert.equal(s.skipped.zstd, 1);
});

test('catalog policy changes re-evaluate child files without touching their contents', (t) => {
  const { home, env, run, sessions, config, save } = fixture();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(sessions, 'child.jsonl'), codex('child', 'cedar', { forked_from_id: 'intermediate' }));
  const db = new Database(join(env.CODEX_HOME, 'state_5.sqlite'));
  t.after(() => db.close());
  db.exec("CREATE TABLE threads(id TEXT,memory_mode TEXT); INSERT INTO threads VALUES('root','disabled')");
  db.exec("CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT); INSERT INTO thread_spawn_edges VALUES('root','intermediate')");
  assert.equal(run('sync').sources.codex.count, 0);
  db.exec("UPDATE threads SET memory_mode='enabled'");
  assert.equal(run('sync').sources.codex.count, 1);
  assert.equal(run('search', 'cedar').total, 1);
  db.exec("UPDATE threads SET memory_mode='disabled'");
  assert.equal(run('sync').sources.codex.count, 0);
  assert.equal(run('search', 'cedar').total, 0);
  config.sources[0].allow = ['child'];
  save();
  assert.throws(() => run('sync'));
  config.sources = [];
  save();
  assert.deepEqual(run('sync').sources, {});
});
