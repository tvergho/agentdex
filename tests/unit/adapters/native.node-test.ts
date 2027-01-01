import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inventory, readNative } from '../../../src/adapters/native';
import { Feed } from '../../../src/adapters/scoped';

test('append during a scan preserves the initial complete prefix only', async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'native-append-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const f = Feed.parse({
    key: 'local',
    account: 'local',
    workspace: 'local',
    project: 'test',
    surface: 'code',
    provider: 'claude-code',
    root,
    native: true,
    approved: true,
  });
  mkdirSync(join(root, 'projects'));
  const file = join(root, 'projects/session.jsonl');
  const line = (uuid: string) =>
    JSON.stringify({ type: 'user', sessionId: 'session', uuid, message: { content: uuid } }) + '\n';
  writeFileSync(file, line('first'));
  const { files, denied } = inventory(f);
  const first = await readNative(f, files[0]!, denied);
  appendFileSync(file, line('second'));
  const repeat = await readNative(f, files[0]!, denied);
  assert.equal(repeat.info.messages, 1);
  assert.equal(repeat.info.digest, first.info.digest);
  assert.equal((await readNative(f, inventory(f).files[0]!, denied)).info.messages, 2);
});
