import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import * as lance from '@lancedb/lancedb';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'dex-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, DEX_DATA_DIR: join(home, '.dex') };
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  function run(args: string[], status = 0, profile?: string) {
    const r = spawnSync(process.execPath, [entry, ...args], {
      env: profile ? { ...env, DEX_PROFILE: profile } : env,
      encoding: 'utf8', timeout: 20000, cwd: home,
    });
    assert.equal(r.status, status, args.join(' ') + ' ' + (r.error ?? r.stderr));
    assert.doesNotMatch(r.stderr, /\n\s+at /);
    return status ? r.stderr : r.stdout;
  }
  return { env, home, run };
}

test('built CLI explains usage errors without exposing stack traces', t => {
  const { home, run } = fixture(t);
  assert.match(run(['list', '--offset', '-1'], 1), /offset/);
  assert.match(run(['search', 'term', '--limit', '2x'], 1), /limit/);
  assert.match(run(['list', '--from', '2026-02-30'], 1), /valid date/);
  assert.match(run(['show', 'id', '--before', '1'], 1), /require --expand/);
  assert.match(run(['show', 'id', '--format', 'typo'], 1), /invalid/);
  assert.match(run(['search', '--help'], 0, home), /Page size/);
  assert.match(run(['query', '{'], 1, home), /Invalid JSON/);
  assert.match(run(['status'], 1, 'relative'), /absolute directory/);
});

test('plain and JSON apply the same filters and conversation offsets to synced sessions', t => {
  const { home, run } = fixture(t);
  const dir = join(home, '.codex/sessions/2026/01/01');
  mkdirSync(dir, { recursive: true });
  for (const [i, title] of ['apple one', 'apple two', 'banana three', 'apple four'].entries()) {
    const id = '00000000-0000-4000-8000-00000000000' + i;
    const timestamp = '2026-01-0' + (i + 1) + 'T00:00:00Z';
    const records = [
      { type: 'session_meta', payload: { id, cwd: i === 3 ? '/work/other' : '/work/orchard' } },
      { type: 'turn_context', payload: { model: 'demo-model' } },
      ...[title, 'acknowledged'].map((text, j) => ({
        type: 'response_item', payload: { type: 'message', role: j ? 'assistant' : 'user',
          content: [{ type: j ? 'output_text' : 'input_text', text }] },
      })),
    ];
    writeFileSync(join(dir, 'rollout-2026-01-01T00-00-00-' + id + '.jsonl'),
      records.map(item => JSON.stringify({ timestamp, ...item })).join('\n') + '\n');
  }
  run(['sync']);
  const search = ['search', 'apple', '--source', 'codex', '--model', 'demo', '--project', 'orchard'];
  const first = JSON.parse(run(['search', 'apple', '--json'])).results[0];
  assert.doesNotMatch(run(['show', first.id, '--format', 'user_only']), /acknowledged/);
  assert.match(run(['show', first.id, '--expand', '1', '--before', '0']), /acknowledged/);
  assert.match(run(['show', first.id, '--expand', '7'], 1), /out of range/);
  const plain = run(search);
  assert.match(plain, /apple one/);
  assert.match(plain, /apple two/);
  assert.doesNotMatch(plain, /banana three|apple four/);
  for (const args of [search, ['list', '--project', 'orchard', '--to', '2026-01-02']]) {
    const page = [...args, '--limit', '1', '--offset', '1'];
    const data = JSON.parse(run([...page, '--json']));
    const rows = data.results ?? data.conversations;
    assert.equal(data.total, 2);
    assert.equal(rows.length, 1);
    assert.ok(run(page).includes(rows[0].id));
  }
  assert.equal(JSON.parse(run(['search', '--from', '2026-01-04', '-j'])).total, 1);
});

test('opening an incompatible index leaves original rows intact', async t => {
  const { env, run } = fixture(t);
  mkdirSync(env.DEX_DATA_DIR);
  const db = await lance.connect(join(env.DEX_DATA_DIR, 'lancedb'));
  try {
    await db.createTable('conversations', [{ id: 'preserve-me' }]);
    assert.match(run(['status'], 1), /Incompatible index/);
    const rows = await (await db.openTable('conversations')).query().toArray();
    assert.equal(rows[0]?.id, 'preserve-me');
  } finally {
    db.close();
  }
});
