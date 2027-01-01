// Deterministic, synthetic end-to-end CLI benchmark. Never read real provider homes.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const size = Number(process.argv[2] ?? 10000);
assert(Number.isSafeInteger(size) && size > 0);
const root = mkdtempSync(join(realpathSync(tmpdir()), 'dex-bench-'));
const env = { HOME: root, DEX_PROFILE: join(root, 'profile'), PATH: process.env.PATH };
const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
function run(...args) {
  return JSON.parse(execFileSync(process.execPath, [entry, ...args], { env, encoding: 'utf8' }));
}
function measure(name, expected) {
  const start = performance.now();
  const state = run('sync');
  const elapsed = performance.now() - start;
  const cc = state.sources['claude-code'];
  assert.equal(cc.count, size);
  assert.equal(cc.scanned, expected);
  const bytes = statSync(join(env.DEX_PROFILE, state.generation, 'history.sqlite')).size;
  console.log(
    JSON.stringify({
      name,
      files: size,
      scanned: cc.scanned,
      messages: cc.messages,
      elapsedMs: Math.round(elapsed),
      bytes,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
    })
  );
  return state.generation;
}
function write(n, marker) {
  const dir = join(root, '.claude/projects', 'repo-' + (n % 10));
  mkdirSync(dir, { recursive: true });
  const sessionId = 'session-' + n;
  writeFileSync(
    join(dir, sessionId + '.jsonl'),
    ['user', 'assistant']
      .map((type, index) =>
        JSON.stringify({
          type,
          uuid: 'turn-' + index,
          sessionId,
          cwd: '/demo/repo-' + (n % 10),
          message: { content: marker + ' ' + n + ' ' + type + ' cache invalidation and test coverage' },
        })
      )
      .join('\n') + '\n'
  );
}
try {
  run('init', '--native');
  for (let i = 0; i < size; i++) write(i, 'original');
  const initial = measure('initial', size);
  assert.equal(measure('unchanged', 0), initial);
  write(0, 'modified');
  assert.notEqual(measure('changed', 1), initial);
  assert.equal(run('search', 'modified', '--project', 'repo-0').total, 2);
  assert.equal(run('search', 'original', '--conversation', 'session-0').total, 0);
} finally {
  rmSync(root, { recursive: true, force: true });
}
