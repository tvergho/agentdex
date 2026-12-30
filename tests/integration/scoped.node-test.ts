import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, statSync, symlinkSync, realpathSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Feed, snapshot, files, extractFeed } from '../../src/adapters/scoped';
import Database from 'better-sqlite3';
import { version } from '../../package.json';

test('scoped CLI and MCP filter first, replay, interruption, deletion and isolation', async (t) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-scope-'));
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  const env = { HOME: home, DEX_PROFILE: home, PATH: process.env.PATH! };
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, [entry, ...args], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  const write = (path: string, x: unknown) =>
    writeFileSync(join(home, path), JSON.stringify(x), { mode: 0o600 });
  const sources = ['noise', 'right', 'other'].map((key) => ({
    key,
    account: key === 'other' ? 'two' : 'one',
    project: key,
    workspace: 'test',
    surface: 'web',
    root: join(home, key),
    provider: 'claude',
    approved: true,
    folder: true,
    allow: [key === 'noise' ? 'n' : 'same'],
    exclude: ['excluded'],
  }));
  const cfg = () => write('profile.json', { version: 1, sources });
  cfg();
  for (const s of sources) {
    mkdirSync(s.root);
    const chat = {
      uuid: s.allow[0],
      chat_messages: Array.from({ length: s.key === 'noise' ? 420 : 1 }, (_, i) => ({
        uuid: String(i),
        sender: 'human',
        created_at: '2026-02-01T00:00:00Z',
        text: s.key === 'noise' ? 'needle' : 'needle lab_x-7 blue jay api_key=abc123 ' + 'text '.repeat(500) + '🎨last value',
      })),
    };
    write(s.key + '/conversations.json', [
      chat,
      { uuid: 'excluded', chat_messages: [{ uuid: 'a', sender: 'human', text: 'NEVER_VISIBLE' }] },
    ]);
    if (s.key === 'right') write('right/conversations-001.json', [chat]);
  }
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(run('sync', '--dry-run').generation, undefined);
  const gen = run('sync').generation;
  assert.equal(run('sync').generation, gen);
  assert.equal(
    run(
      'search',
      'needle',
      '--project',
      'right',
      '--role',
      'user',
      '--from',
      '2026-01-01',
      '--limit',
      '1',
    ).total,
    1,
  );
  assert.equal(run('search', 'needle').total, 422);
  assert.equal(run('search', 'NEVER_VISIBLE').total, 0);
  assert.equal(run('search', '"blue jay"').total, 2);
  assert.equal(run('search', 'lab_x-7', '--account', 'two').total, 1);
  const client = new Client({ name: 'fixture', version: '1' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry, 'serve', '--standard'], env }),
  );
  t.after(() => client.close());
  const call = async (args: object) =>
    JSON.parse((await client.callTool({ name: 'search', arguments: args })).content[0].text);
  assert.equal(client.getServerVersion()?.version, version);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['query', 'conversations', 'messages', 'events', 'search', 'recent', 'context']);
  assert(tools.every((tool) => tool.annotations?.readOnlyHint && !tool.annotations.destructiveHint));
  const read = async (name: string, args: object) => {
    const response = await client.callTool({ name, arguments: args });
    assert(!response.isError);
    return JSON.parse(response.content[0].text);
  };
  const scope = { project: 'right', account: 'one', workspace: 'test', role: 'user' };
  assert.equal((await read('conversations', {})).total, 3);
  assert((await client.callTool({name: 'messages', arguments: {conversation: 'same'}})).isError);
  const list = await read('conversations', {account:'one', minMessages:2, limit:1});
  assert.equal(list.total, 1);
  const chat = list.results[0].chat;
  const route = await call({query:'same'});
  assert.equal(route.kind,'conversations');
  assert.equal(route.total,2);
  const missed = await call({query:'same',match:'identifier',account:'one'});
  assert.equal(missed.total,0);
  assert.deepEqual(missed.results,[]);
  assert.equal(missed.matchedChats.total,1);
  assert.equal(missed.matchedChats.results[0].account,'one');
  assert.equal((await call({query:'"same"'})).matchedChats,undefined);
  assert.equal((await call({query:'same',match:'identifier',account:'wrong'})).matchedChats,undefined);
  assert.equal(new Set(route.results.map(r=>r.chat)).size,2);
  assert.equal((await call({query:'same',limit:1})).nextOffset,1);
  assert.equal((await call({query:'same',project:'right'})).total,1);
  assert.equal((await call({query:chat})).results[0].conversation,'n');
  for (const filter of [{account:'wrong'}, {project:'noise'}, {role:'assistant'},
    {from:'2026-03-01'}, {match:'substring'}, {view:'count'}, {query:'"same"'}, {query:'excluded'}]) {
    assert.equal((await call({query:'same',...filter})).total,0);
  }
  const brief = await read('messages',{chat});
  const compact = await read('messages',{chat,view:'compact'});
  assert.equal(brief.source.chat,chat);
  assert.equal(brief.results[0].chat,undefined);
  assert.equal(brief.results[0].turn,compact.results[0].turn);
  assert.equal(brief.source.conversation,compact.results[0].conversation);
  assert(JSON.stringify(brief).length < JSON.stringify(compact).length);
  const slice = await read('messages', {chat, fromNumber: 55, toNumber: 70, limit: 2, offset: 1});
  assert.deepEqual(slice.results.map((r) => r.number), [56, 57]);
  assert.equal(slice.total, 16);
  const window = await read('messages', {chat, originalMessage:'30',radius:9});
  assert.equal(window.results.length,19);
  assert.equal(window.results[9].originalMessage,'30');
  assert.equal((await read('conversations',{preview:true,minMessages:10})).results[0].preview,'needle');
  assert.equal(slice.nextOffset, 3);
  assert.equal((await read('messages', {chat, account:'two'})).total, 0);
  assert.equal((await read('messages', {chat, originalMessage:'0', radius:2})).total, 3);
  assert.equal((await read('messages', {chat, order:'newest', limit:1})).results[0].number,420);
  assert.equal((await read('messages', {chat, fromNumber:421})).total,0);
  assert((await client.callTool({name:'messages', arguments:{chat, generation:'stale'}})).isError);
  assert.equal((await read('events', {})).coveredChats,0);
  assert.equal(run('status').backend, 'sqlite-fts5');
  const same = {conversation:'same', plan:{select:['chat','text','number']}};
  const joined = await read('query', same);
  assert.equal(joined.total, 2);
  assert.equal(new Set(joined.results.map(r => r.chat)).size, 2);
  assert(!JSON.stringify(joined).includes('abc123'));
  assert.equal((await read('query', {...same,account:'one'})).total,1);
  assert.equal(run('query',JSON.stringify({...same,account:'two'})).total,1);
  const recent = await read('recent', scope);
  assert.equal(recent.total, 1);
  assert(!JSON.stringify(recent).includes('abc123'));
  for (const filter of [{ account: 'two' }, { workspace: 'other' }, { provider: 'codex' },
    { role: 'assistant' }, { to: '2026-01-31' }, { from: '2026-02-02' }]) {
    assert.equal((await read('recent', { ...scope, ...filter })).total, 0);
  }
  for (const bad of [{}, { ...scope, project: ' ' }, { ...scope, limit: 7 }, { ...scope, role: 'tool' }]) {
    assert((await client.callTool({ name: 'recent', arguments: bad })).isError);
  }
  const tie = await read('recent', { ...scope, project: 'noise' });
  assert.equal(tie.results.length, 1);
  assert.equal(tie.results[0].originalMessage, '419');
  const result = await call({ query: 'needle', project: 'right', limit: 1 });
  assert.equal(result.total, 1);
  assert(!JSON.stringify(result).includes('abc123'));
  assert.equal((await call({ turn: result.results[0].turn })).total, 1);
  const expansion = { turn: result.results[0].turn, radius: 2 };
  assert.equal(recent.results[0].turn, expansion.turn);
  assert.deepEqual(await read('context', expansion), await call(expansion));
  assert.equal((await read('context', { ...expansion, project: 'other' })).total, 0);
  assert((await client.callTool({ name: 'context', arguments: { ...expansion, radius: 4 } })).isError);
  const exact = { ...scope, match: 'identifier', conversation: 'same' };
  assert.equal((await call({ ...exact, query: 'lab_x-7' })).total, 1);
  assert.equal((await call({ ...exact, query: 'lab_x' })).total, 1); // hyphen separates identifiers
  assert.equal((await call({ ...exact, query: 'lab' })).total, 0); // underscore does not
  assert.equal((await call({ ...exact, query: 'lab', match: 'substring' })).total, 1);
  assert.equal((await call({ ...exact, query: 'jay unknown', combine: 'any' })).total, 1);
  assert.equal((await call({ ...exact, query: 'jay unknown' })).total, 0);
  assert.equal((await call({ ...exact, query: 'jay', conversation: 'n' })).total, 0);
  assert.equal((await call({ query: 'needle', distinct: true, limit: 1 })).total, 3);
  assert.equal((await call({ query: 'needle', distinct: true, offset: 3 })).results.length, 0);
  const first = await read('context', { ...expansion, radius: 0 });
  assert.equal(first.results[0].nextStart, 2048);
  const last = await read('context', { ...expansion, start: first.results[0].nextStart });
  assert(last.results[0].excerpt.endsWith('last value'));
  assert.equal(last.results[0].nextStart, undefined);
  const end = await read('context',{...expansion,tail:10});
  assert.equal(end.results[0].excerpt,'last value');
  assert.equal(end.results[0].start,end.results[0].length-10);
  assert.equal(end.results[0].nextStart,undefined);
  assert.deepEqual(end,await call({...expansion,tail:10}));
  assert.equal((await call({...expansion,tail:11})).results[0].excerpt,'🎨last value');
  assert.equal(run('search','--turn',expansion.turn,'--tail','10').results[0].excerpt,'last value');
  assert.equal((await read('context',{...expansion,tail:10,project:'other'})).total,0);
  assert.equal(result.results[0].path,undefined);
  assert.equal(result.results[0].provider,'claude');
  assert((await call({query:'needle',project:'right',view:'full'})).results[0].path);
  for (const bad of [{tail:0},{tail:2049},{tail:2,start:0},{tail:1,view:'ids'}])
    assert((await client.callTool({name:'context',arguments:{...expansion,...bad}})).isError);
  assert((await client.callTool({name:'search',arguments:{query:'needle',tail:10}})).isError);
  assert(!JSON.stringify(first).includes('abc123'));
  assert((await client.callTool({ name: 'search', arguments: { query: 'needle', start: 2 } })).isError);
  assert((await client.callTool({ name: 'search', arguments: { query: 'jay', from: '2026-01-01', to: '2025-12-01' } })).isError);
  const old = run('status').sources.right.success;
  writeFileSync(join(home, 'right/conversations-001.json'), '[');
  write('other/conversations.json', [
    { uuid: 'same', chat_messages: [{ uuid: '0', sender: 'human', text: 'another' }] },
  ]);
  const after = run('sync');
  assert.equal(after.sources.right.success, old);
  assert(after.sources.right.error);
  assert.equal((await call({ query: 'another' })).total, 1);
  sources[1]!.exclude.push('same');
  cfg();
  assert.equal((await read('messages', {project:'right', conversation:'same'})).total,0);
  assert.equal((await read('conversations', {project:'right'})).total,0);
  assert.equal((await call({ query: 'needle', project: 'right' })).total, 0);
  assert.equal((await call({query:'same',account:'one'})).total,0);
  assert.equal((await call({query:'same',account:'one',match:'identifier'})).matchedChats,undefined);
  assert.equal((await read('query',{...same,account:'one'})).total,0);
  assert.equal((await read('recent', scope)).total, 0);
  assert.equal((await read('context', expansion)).total, 0);
  run('sync');
  assert.equal(run('search', '--turn', result.results[0].turn).total, 0);
  run('purge', 'two', '--confirm', 'two');
  assert.equal((await call({ query: 'another' })).total, 0);
});
test('consumer formats retain branches and skip hidden parts', () => {
  const feed = (provider: string) =>
    Feed.parse({
      provider,
      root: '/test',
      project: 'test',
      key: 'test',
      surface: 'web',
      workspace: 'a',
      account: 'one',
      approved: true,
    });
  const node = (id: string) => ({
    parent: 'p',
    message: { id, author: { role: 'assistant' }, content: { parts: ['result'] } },
  });
  assert.deepEqual(
    snapshot(
      feed('chatgpt'),
      JSON.stringify([{ id: 'c', mapping: { a: node('1'), b: node('2') } }]),
    )[0]?.turns.map((t) => t.branch),
    ['a', 'b'],
  );
  assert.equal(
    snapshot(feed('gemini'), '[{"time":"2025-01-01","title":"Prompted birds"}]')[0]?.turns[0]?.text,
    'birds',
  );
  assert.equal(
    snapshot(
      feed('grok'),
      '[{"conversation":{"id":"c"},"responses":[{"response":{"_id":"m","sender":"human","message":"ok"}}]}]',
    )[0]?.turns[0]?.role,
    'user',
  );
});

test('ZIP snapshots read named members only and quarantine mixed conversations', (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'dex-zip-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const f = Feed.parse({
    provider: 'claude',
    project: 'fixture',
    account: 'p',
    workspace: 'p',
    surface: 'web',
    key: 'p',
    approved: true,
    root,
    folder: true,
    blockTerms: ['employer-only'],
    allow: ['ok', 'mixed', 'temp'],
  });
  const chats = ['ok', 'mixed', 'temp', 'unapproved'].map((uuid) => ({
    uuid,
    is_temporary: uuid === 'temp',
    chat_messages: [
      { uuid: 'msg', sender: 'human', text: uuid === 'mixed' ? 'Employer-only private' : 'sample' },
    ],
  }));
  writeFileSync(join(root, 'conversations-001.json'), JSON.stringify(chats));
  writeFileSync(join(root, 'account.json'), 'not a chat');
  execFileSync('zip', ['-qm', 'export.zip', 'conversations-001.json', 'account.json'], { cwd: root });
  const result = extractFeed(f, files(f));
  assert.equal(result.held, 3);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]?.conversation.sourceRef.originalId, 'ok');
});

test('cursor legacy inline conversation is read once with stable ids', (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'dex-cursor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'state.vscdb');
  const db = new Database(path);
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
  const put = (k: string, v: unknown) =>
    db.prepare('INSERT INTO cursorDiskKV VALUES (?,?)').run(k, JSON.stringify(v));
  put('composerData:c1', {
    createdAt: 1735689600000,
    fullConversationHeadersOnly: [{ bubbleId: 'b1' }],
    conversation: [
      { bubbleId: 'b1', type: 1, text: 'duplicate of header bubble' },
      { bubbleId: 'b2', type: 2, text: 'legacy reply token=abc123' },
      { type: 1, text: 'no bubble id' },
      { type: 3, text: 'tool noise' },
      { type: 2, richText: 'ignored' },
    ],
  });
  put('bubbleId:c1:b1', { type: 1, text: 'header question' });
  put('composerData:c2', { isArchived: true, conversation: [{ type: 1, text: 'archived' }] });
  db.close();
  const f = Feed.parse({
    provider: 'cursor',
    project: 'fixture',
    account: 'p',
    workspace: 'p',
    surface: 'ide',
    key: 'cur',
    approved: true,
    root: path,
    allow: ['c1', 'c2'],
  });
  const run = () => extractFeed(f, [path]);
  const a = run();
  assert.equal(a.rows.length, 1);
  const msgs = a.rows[0]!.messages;
  assert.equal(msgs.length, 3);
  assert.ok(msgs[0]!.content.includes('header question'));
  assert.ok(!msgs.some((m) => /tool noise|ignored|duplicate|abc123/.test(m.content)));
  assert.deepEqual(
    run().rows[0]!.messages.map((m) => m.id),
    msgs.map((m) => m.id),
  );
});

test('private init and opt-in discovery enforce project, ownership and changed exclusions', (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'dex-discovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'profile');
  const file = join(home, 'profile.json');
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  const run = (profile: string, ...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [entry, ...args], {
      env: { HOME: dir, DEX_PROFILE: profile, PATH: process.env.PATH! },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
  assert.throws(() => run('', 'status'));
  assert.throws(() => run('relative', 'init'));
  run(home, 'init');
  assert.throws(() => run(home, 'init'));
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  chmodSync(file, 0o644);
  assert.throws(() => run(home, 'status'));
  chmodSync(file, 0o600);
  const root = join(dir, 'sessions');
  const day = join(root, '2026/02/01');
  mkdirSync(day, { recursive: true });
  const feed = {
    key: 'local', project: 'demo', account: 'one', workspace: 'w', surface: 'cli',
    provider: 'codex', root, cwd: '/repo', approved: true, discover: true,
    blockTerms: [] as string[], exclude: ['skip'],
  };
  for (const extra of [{ cwd: undefined }, { provider: 'chatgpt' }, { allow: ['a'] }])
    assert.throws(() => Feed.parse({ ...feed, ...extra }));
  const cfg = () => writeFileSync(file, JSON.stringify({ version: 1, sources: [feed] }));
  cfg();
  const transcript = (id: string, cwd: string, dest = day) => {
    const records = [
      { type: 'session_meta', payload: { id, cwd } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: 'anchor ' + id } },
    ];
    const path = join(dest, id + '.jsonl');
    writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n'));
    return path;
  };
  transcript('first', '/repo');
  transcript('foreign', '/other');
  transcript('skip', '/repo');
  symlinkSync(transcript('linked', '/repo', dir), join(root, 'symlink.jsonl'));
  const dry = run(home, 'sync', '--dry-run');
  assert.equal(dry.sources.local.count, 1);
  assert.equal(run(home, 'status').generation, undefined);
  run(home, 'sync');
  const hit = run(home, 'search', 'anchor');
  assert.equal(hit.total, 1);
  assert.equal(run(home,'search','first').kind,'conversations');
  assert.equal(run(home,'search','"first"').results[0].number,1);
  assert.equal(run(home,'search','first','--match','identifier').results[0].number,1);
  assert.match(hit.results[0].path, /first\.jsonl:L2$/);
  transcript('second', '/repo');
  const gen = run(home, 'sync').generation;
  assert.equal(run(home, 'sync').generation, gen);
  assert.equal(run(home, 'search', 'anchor').total, 2);
  feed.blockTerms.push('first');
  cfg();
  assert.equal(run(home, 'search', 'anchor').total, 0);
  run(home, 'sync');
  assert.equal(run(home, 'search', 'anchor').total, 1);
  const claude = Feed.parse({ ...feed, provider: 'claude-code' });
  const thread = join(root, 'claude.jsonl');
  const msg = { type: 'user', sessionId: 'cc', cwd: '/repo', message: { content: 'hello' } };
  writeFileSync(thread, JSON.stringify(msg));
  assert.equal(extractFeed(claude, [thread]).rows.length, 1);
  writeFileSync(thread, JSON.stringify(msg) + '\n' + JSON.stringify({ ...msg, cwd: '/other' }));
  assert.equal(extractFeed(claude, [thread]).rows.length, 0);
});

test('recent ranks across batches and filters before selecting one dated turn per chat', async (t) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-recent-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  const env = { HOME: home, DEX_PROFILE: home, PATH: process.env.PATH! };
  const root = join(home, 'chats');
  mkdirSync(root);
  const chats = Array.from({ length: 515 }, (_, i) => ({
    uuid: 'chat-' + i,
    chat_messages: [
      { uuid: 'old', sender: 'human', text: 'Earlier', created_at: '2025-12-02T12:00:00Z' },
      { uuid: 'new', sender: 'human', text: 'Later', created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() },
      { uuid: 'reply', sender: 'assistant', text: 'Reply', created_at: '2026-02-01T00:00:00Z' },
      { uuid: 'undated', sender: 'human', text: 'Missing date' },
    ],
  }));
  writeFileSync(join(root, 'conversations.json'), JSON.stringify(chats));
  const scope = { account: 'example', project: 'project', workspace: 'test' };
  const source = {
    ...scope, root, provider: 'claude', surface: 'web', key: 'source', approved: true,
    folder: true, allow: chats.map((c) => c.uuid), exclude: [],
  };
  writeFileSync(join(home, 'profile.json'), JSON.stringify({ version: 1, sources: [source] }), { mode: 0o600 });
  execFileSync(process.execPath, [entry, 'sync'], { env });
  const client = new Client({ name: 'fixture', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'serve', '--standard'], env }));
  t.after(() => client.close());
  const recent = async (args: object) => {
    const reply = await client.callTool({ name: 'recent', arguments: { ...scope, role: 'user', ...args } });
    assert(!reply.isError);
    return JSON.parse(reply.content[0].text);
  };
  for (const order of ['oldest', 'newest']) {
    const response = await client.callTool({ name: 'search', arguments: {
      ...scope, query: 'Later Earlier Missing', combine: 'any', distinct: true, order, limit: 2,
    } });
    const matches = JSON.parse(response.content[0].text);
    assert.equal(matches.total, chats.length);
    assert.equal(matches.results[0].originalMessage, order === 'oldest' ? 'old' : 'new');
  }
  const page = await recent({ limit: 3 });
  assert.equal(page.total, chats.length);
  assert.equal((await recent({limit:1,offset:2})).results[0].conversation,page.results[2].conversation);
  assert.deepEqual(page.results.map((r) => r.conversation), ['chat-514', 'chat-513', 'chat-512']);
  assert.equal((await recent({ to: '2025-12-31' })).results[0].originalMessage, 'old');
  assert.equal((await recent({ role: 'assistant' })).results[0].originalMessage, 'reply');
  const args = { ...scope, turn: page.results[0].turn, radius: 1 };
  const expand = async (name: string) =>
    JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const expanded = await expand('context');
  assert.deepEqual(expanded, await expand('search'));
  assert.deepEqual(expanded.results.map((r) => r.originalMessage), ['old', 'new', 'reply']);
});

test('sequences, projections, proximity and opt-in Codex events obey the profile', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-sequences-'));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  const env = { HOME: home, DEX_PROFILE: home, PATH: process.env.PATH! };
  const source = {key:'one', provider:'codex', account:'demo', workspace:'lab', project:'app',
    surface:'cli', root:join(home,'one.jsonl'), cwd:'/demo', id:'a', approved:true};
  const set = (fields: object) => writeFileSync(join(home,'profile.json'),
    JSON.stringify({version:1,sources:[{...source,...fields}]}),{mode:0o600});
  const msg = (id:string,role:string,content:string) => ({type:'message',id,role,content});
  const payloads = [
    msg('ask','user','red long distance here red blue'),
    msg('other','user','red blue mock'),
    msg('answer','assistant','green'),
    {type:'custom_tool_call',name:'apply_patch',call_id:'edit',input:'*** Update File: x.ts\n+HIDDEN'},
    {type:'function_call',name:'exec_command',call_id:'check',arguments:'{"cmd":"pytest HIDDEN"}'},
    {type:'function_call_output',call_id:'check',output:'Process exited with code 0\nOutput:\nHIDDEN'},
    {type:'function_call_output',call_id:'missing',output:'Process exited with code 1'},
    {type:'function_call',name:'exec_command',call_id:'custom',arguments:'{"cmd":"HIDDEN"}'},
    msg('ask2','user','red'),
  ];
  const records = [{type:'session_meta',payload:{id:'a',cwd:'/demo',git:{branch:'release'}}},
    ...payloads.map(payload=>({type:'response_item',payload,timestamp:'2026-01-01T10:00:00Z'}))];
  writeFileSync(source.root,records.map(r=>JSON.stringify(r)).join('\n'));
  const sync = () => execFileSync(process.execPath,[entry,'sync'],{env});
  set({});
  sync();
  const client = new Client({ name:'fixture', version:'1' });
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve','--standard'],env}));
  t.after(()=>client.close());
  const call = async (name:string,args:object) => {
    const reply=await client.callTool({name,arguments:args});
    assert(!reply.isError);
    assert(!JSON.stringify(reply).includes('HIDDEN'));
    return JSON.parse(reply.content[0].text);
  };
  assert.equal((await call('events',{})).coveredChats,0);
  set({codingEvents:true});
  sync();
  const batch = new Client({name:'batch-fixture', version:'1'});
  await batch.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve'],env}));
  t.after(()=>batch.close());
  assert.equal(batch.getServerVersion()?.version, version);
  const catalog = await batch.listTools();
  assert.deepEqual(catalog.tools.map(t=>t.name), ['recall']);
  assert(catalog.tools[0].annotations?.readOnlyHint);
  const recall = async (requests: unknown[], scope={}) => {
    const response = await batch.callTool({name:'recall',arguments:{requests,...scope}});
    assert(!response.isError);
    assert(!JSON.stringify(response).includes('HIDDEN'));
    return JSON.parse(response.content[0].text).results;
  };
  const [words, matches, groups, context, timeline, ranked] = await recall([
    'red', {find:'red', role:'user', exclude:'mock', reply:'green', within:2},
    {find:'red', group:'branch', perChat:3, min:1},
    {branch:'release',at:3,around:1}, {file:'x.ts'}, {find:'red',nth:2},
  ]);
  const field = (t, name) => t.rows.map(row=>row[t.columns.indexOf(name)]);
  assert.equal(words.total,3);
  assert.deepEqual(field(matches,'followingMessage'),[null,'answer']);
  assert.deepEqual(groups.rows,[['release',1]]);
  assert.deepEqual(field(context,'number'),[2,3,4]);
  assert.deepEqual(field(context,'distance'),[-1,0,1]);
  assert(field(context,'anchor').every(x=>x===field(context,'turn')[1]));
  assert.equal(context.total,1);
  assert.deepEqual(field(timeline,'kind'),['patch','command','exit']);
  assert.deepEqual(field(ranked,'originalMessage'),['other']);
  assert.equal((await recall(['red'],{account:'other'}))[0].total,0);
  assert.equal((await recall(['re']))[0].total,0);
  assert.equal((await recall([{find:'re',substring:true}]))[0].total,4);
  for (const requests of [[],Array(17).fill('term'),[{file:'x.ts',find:'red'}],[{within:1}],[{sql:'select 1'}]])
    assert((await batch.callTool({name:'recall',arguments:{requests}})).isError);
  const seq={query:'red',role:'user',then:'green',thenRole:'assistant',within:2,exclude:'mock'};
  const pairs=await call('search',seq);
  assert.equal(pairs.total,1);
  assert.equal(pairs.results[0].following.originalMessage,'answer');
  assert.equal((await call('search',{...seq,within:1})).total,0);
  assert.equal((await call('search',{...seq,thenRole:'user'})).total,0);
  assert.equal((await call('search',{...seq,then:'gr'})).total,1);
  assert.equal((await call('search',{...seq,query:'missing re',combine:'any'})).total,1);
  assert.equal((await call('search',{...seq,query:'blue red',then:'green'})).total,1);
  assert.equal((await call('search',{...seq,branch:'wrong'})).total,0);
  const ids=await call('search',{query:'red blue',near:4,exclude:'mock',view:'ids'});
  assert.equal(ids.total,1);
  assert.equal((await call('search',{query:'red blue',near:4,require:'distance'})).total,1);
  assert.equal((await call('messages',{branch:'release',fromNumber:2,toNumber:2})).results[0].originalMessage,'other');
  assert.equal((await call('messages',{originalMessage:'answer'})).results[0].number,3);
  assert(!('excerpt' in ids.results[0]));
  assert.equal((await call('search',{query:'red blue',near:3})).total,0);
  assert.deepEqual((await call('search',{query:'red',view:'count'})),{total:3,results:[]});
  assert.deepEqual((await call('search',{query:'red',groupBy:'branch'})).results,[{key:'release',count:3}]);
  for (const filter of [
    {query:'red',role:'user',exclude:'mock',require:'blue'}, {query:'red green',combine:'any'},
    {query:'r',match:'identifier'}, {query:'ee',match:'substring'}, {query:'blue',from:'2026-02-01'},
    {query:'red',branch:'missing'}, {query:'long distance',match:'identifier'},
  ]) {
    const ids=await call('search',{...filter,view:'ids'});
    assert.deepEqual(await call('search',{...filter,view:'count'}),{total:ids.total,results:[]});
  }
  assert.equal((await call('messages',{conversation:'a'})).total,4);
  const events=await call('events',{order:'oldest'});
  assert.equal(events.coveredChats,1);
  assert.deepEqual(events.results.map(e=>e.kind),['patch','command','exit']);
  assert.equal((await call('events',{exitCode:0})).results[0].callId,'check');
  assert.equal((await call('events',{file:'x.ts'})).total,1);
  assert.equal((await call('events',{project:'wrong'})).total,0);
  const query = (plan:object, extra = {}) => call('query',{...extra,plan});
  const red = {field:'text',op:'identifier',value:'RED'};
  const user = {field:'role',value:'user'};
  const follow = {where:[{field:'role',value:'assistant'}],within:2};
  const plan = {where:[red,user],follow,select:['number'],orderBy:'number',direction:'asc'};
  const page = await query(plan,{limit:1});
  assert.equal(page.nextOffset,1);
  assert.deepEqual(page.results,[{number:1,followingMessage:'answer'}]);
  assert.deepEqual((await query(plan,{offset:1,generation:page.generation})).results,
    [{number:2,followingMessage:'answer'}]);
  assert.deepEqual((await query({...plan,follow:{...follow,absent:true}})).results,[{number:4}]);
  assert.deepEqual((await query({where:[user],partitionBy:['branch'],nth:2,orderBy:'number',
    select:['originalMessage']})).results,[{originalMessage:'other'}]);
  const nested = {where:[red],groupBy:['branch','chat'],minCount:3,regroupBy:['branch'],minGroups:1};
  assert.deepEqual((await query(nested)).results,[{branch:'release',count:1}]);
  assert.equal((await query({...nested,minGroups:2})).total,0);
  assert.equal((await query({source:'conversations',where:[{field:'messages',op:'gte',value:4}]})).total,1);
  const commands = {source:'events',where:[{field:'exitCode',value:0}]};
  assert.equal((await query(commands)).results[0].callId,'check');
  const match = (value:string) => ({field:'text',op:'contains',value});
  assert.equal((await query({any:[match('bl'),match('green')],countOnly:true})).total,3);
  for(const literal of ["' OR 1=1 --",'red" OR "green','%','_'])
    assert.equal((await query({where:[match(literal)]})).total,0);
  for(const invalid of [{sql:'select 1'},{source:'events',follow},{source:'events',select:['text']},
    {partitionBy:['role']},{...nested,regroupBy:['provider']},{select:['bad']},{where:[{field:'number',value:'1'}]}])
    assert((await client.callTool({name:'query',arguments:{plan:invalid}})).isError);
  assert((await client.callTool({name:'query',arguments:{plan,generation:'stale'}})).isError);
  set({codingEvents:true,exclude:['a']});
  assert.equal((await query(commands)).total,0);
  for (const result of await recall(['red',{file:'x.ts'},{session:'a',at:3}])) assert.equal(result.total,0);
  assert.equal((await query(plan)).total,0);
  assert.equal((await call('events',{})).total,0);
  set({});
  assert.equal((await call('events',{})).total,0);
  sync();
  assert.equal((await call('events',{})).coveredChats,0);
  assert.equal((await call('messages',{conversation:'a'})).total,4);
});

test('SQLite preserves literal terms and keeps the published generation after a failed write', t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-fts-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  const env = { HOME: home, DEX_PROFILE: home, PATH: process.env.PATH! };
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [entry, ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const root = join(home, 'data');
  mkdirSync(root);
  const feed = { key: 'one', provider: 'claude', account: 'demo', workspace: 'lab', project: 'app',
    surface: 'web', folder: true, root, allow: ['a', 'b'], approved: true };
  writeFileSync(join(home, 'profile.json'), JSON.stringify({ version: 1, sources: [feed] }), { mode: 0o600 });
  const msg = { uuid: 'm', sender: 'human', text: 'Éclair αβγ 🎨. foo"bar _sorted' };
  const publish = (bad: boolean) => writeFileSync(join(root, 'conversations.json'), JSON.stringify([
    { uuid: 'a', chat_messages: [msg] },
    ...(bad ? [{ uuid: 'b', chat_messages: [msg, { ...msg, text: 'conflicting native ID' }] }] : []),
  ]));
  publish(false);
  const first = run('sync');
  const query = (value: string) => run('query', JSON.stringify({
    plan: { where: [{ field: 'text', op: 'contains', value }] },
  }));
  for (const literal of ['éCLAir', 'ΑΒΓ', '🎨.', 'foo"bar', '_sorted'])
    assert.equal(query(literal).total, 1);
  assert.equal(query('foo" OR "bar').total, 0);
  publish(true);
  assert.throws(() => run('sync'));
  assert.deepEqual(run('status'), first);
  assert.equal(query('éclair').total, 1);
  publish(false);
  assert.notEqual(run('sync').generation, first.generation);
});

test('recall centers on bounded matches and pages cleaned turns inside the current scope', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-pages-'));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  const env = { HOME:home, DEX_PROFILE:home, PATH:process.env.PATH! };
  const root = join(home,'demo.jsonl');
  const profile = (exclude:string[] = []) => writeFileSync(join(home,'profile.json'),
    JSON.stringify({version:1,sources:[{key:'test',provider:'codex',account:'demo',workspace:'lab',
      project:'app',surface:'cli',root,cwd:'/demo',id:'a',approved:true,exclude}]}),{mode:0o600});
  const text = 'İ '.repeat(1023)+' 🎨 '+ 'before '.repeat(100) + 'keep 53 hours only ' +
    'after '.repeat(2120) + 'api_key=HIDDEN final correction';
  const lines = [{type:'session_meta',payload:{id:'a',cwd:'/demo'}},
    ...[text,'short reply'].map((content,i)=>({type:'response_item',timestamp:'2026-01-01T10:00:00Z',
      payload:{type:'message',id:'native'+i,role:i?'assistant':'user',content}}))];
  writeFileSync(root,lines.map(row=>JSON.stringify(row)).join('\n'));
  profile();
  execFileSync(process.execPath,[entry,'sync'],{env});
  const client = new Client({name:'pages',version:'1'});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry,'serve','--recall'],env}));
  t.after(()=>client.close());
  const call = (requests:unknown[], scope={}) => client.callTool({name:'recall',arguments:{requests,...scope}});
  const read = async (requests:unknown[], scope={}) => {
    const reply=await call(requests,scope);
    assert(!reply.isError);
    assert(!JSON.stringify(reply).includes('HIDDEN'));
    return JSON.parse(reply.content[0].text);
  };
  const first = (table:any) => Object.fromEntries(table.columns.map((key:string,i:number)=>[key,table.rows[0][i]]));
  const {generation,results,passages} = await read(['3 hours',{find:'3 hours',substring:true},'53 hours',{find:'short reply',around:1}]);
  assert.equal(results[0].total,0);
  const hit=first(results[2]);
  const resolveText = (value:any, blocks:any[]) => typeof value === 'string' ? value
    : blocks[value.passage].text.slice(value.offset,value.offset+value.length);
  assert.match(resolveText(first(results[1]).text,passages),/keep 53 hours only/);
  hit.text=resolveText(hit.text,passages);
  hit.tail=resolveText(hit.tail,passages);
  assert.match(hit.text,/keep 53 hours only/);
  assert.equal(hit.text,text.slice(hit.start,hit.nextStart));
  assert.equal(hit.originalMessage,'native0');
  assert(hit.truncated && hit.start>0 && hit.tail.endsWith('final correction'));
  const neighbor=first(results[3]);
  assert.equal(neighbor.turn,hit.turn);
  assert.equal(neighbor.distance,-1);
  assert.equal(results[3].rows[1][results[3].columns.indexOf('truncated')],false);
  const turn=hit.turn;
  let start=0, joined='';
  for (let i=0; i<8; i++) {
    const row=first((await read([{turn,start}],{generation})).results[0]);
    assert.equal(row.start,start);
    assert(row.text.length<=2048 && !/[\uD800-\uDBFF]$/.test(row.text));
    joined+=row.text;
    if (row.nextStart===undefined) break;
    start=row.nextStart;
  }
  assert.equal(joined,text.replace('api_key=HIDDEN','[redacted]'));
  const full=text.replace('api_key=HIDDEN','[redacted]');
  const auto=first((await read([{turn}])).results[0]);
  assert(auto.nextStart < 10240);
  assert.equal(auto.text,full.slice(0,auto.nextStart));
  const cursor=auto.cursor;
  const rest=first((await read([{cursor}])).results[0]);
  assert.equal(rest.start,auto.nextStart);
  assert.equal(rest.cursor,undefined);
  assert.equal(auto.text+rest.text,full);
  assert((await call([{cursor,start:0}])).isError);
  assert((await call([{cursor}],{generation:'stale'})).isError);
  assert((await call([{cursor}],{account:'different'})).isError);
  assert((await call([{cursor:'gen-abc:'+turn+':0'}])).isError);
  assert((await call([{cursor:'bad'}])).isError);
  const offsets=[1024,0,1024,2500,11000];
  const mixed=await read(offsets.map(start=>({turn,start})));
  assert.equal(mixed.passages.length,1);
  assert.equal(mixed.passages[0].text,full.slice(0,4548));
  for (const [i,start] of offsets.entries()) {
    const row=first(mixed.results[i]);
    const single=first((await read([{turn,start}])).results[0]);
    assert.equal(resolveText(row.text,mixed.passages),single.text);
    assert.equal(row.nextStart,single.nextStart);
  }
  const again=first((await read([{turn}])).results[0]);
  assert.equal(again.text,null);
  assert.equal(again.alreadyRead,true);
  assert.equal(again.cursor,auto.cursor);
  assert.equal(first((await read([{cursor}])).results[0]).alreadyRead,true);
  assert.equal(first((await read([{turn,reread:true}])).results[0]).text,auto.text);
  assert.equal(first((await read([{cursor,reread:true}])).results[0]).text,rest.text);
  assert((await call([{find:'short',reread:true}])).isError);
  assert((await call([{turn}],{maxBytes:100})).isError);
  const longBatch=Array.from({length:16},()=>({find:'short reply',around:1}));
  let page=await read(longBatch,{maxBytes:4096});
  assert(page.resume);
  const savedResume=page.resume;
  const resumeCall=(resume:string,extra={})=>client.callTool({name:'recall',arguments:{resume,...extra}});
  assert((await resumeCall(savedResume,{account:'different'})).isError);
  assert((await resumeCall(savedResume,{generation:'stale'})).isError);
  assert((await resumeCall(savedResume,{requests:['a']})).isError);
  const ids=longBatch.map(()=>[] as string[]);
  for(let i=0; i<40; i++){
    assert(Buffer.byteLength(JSON.stringify(page))<=4096);
    for(const [j,t] of page.results.entries()){
      for(const r of t.rows) ids[page.first+j].push(r[t.columns.indexOf('originalMessage')]);
    }
    if(!page.resume)break;
    const result=await resumeCall(page.resume);
    assert(!result.isError);
    page=JSON.parse(result.content[0].text);
  }
  assert(!page.resume);
  assert.deepEqual(ids,longBatch.map(()=>['native0','native1']));
  let pos=0, combined='';
  while(pos<full.length){
    const part=await read([{turn,start:pos}],{maxBytes:4096});
    assert(Buffer.byteLength(JSON.stringify(part))<=4096);
    const item=first(part.results[0]);
    assert.equal(item.start,pos);
    assert(item.text.length);
    combined+=item.text;
    pos+=item.text.length;
  }
  assert.equal(combined,full);
  const found=(await read([{turn,find:'53 HOURS'}])).results[0];
  assert.equal(found.total,1);
  assert.equal(first(found).matchStart,full.indexOf('53 hours'));
  assert.equal(first(found).matchEnd,full.indexOf('53 hours')+8);
  assert.equal(first(found).originalMessage,'native0');
  assert.equal((await read([{turn,find:'3 hours'}])).results[0].total,0);
  assert.equal((await read([{turn,find:'3 hours',substring:true}])).results[0].total,1);
  assert.equal((await read([{turn,find:'HIDDEN'}])).results[0].total,0);
  const chunk=await read([{turn,find:'after',limit:2,offset:1}]);
  assert.equal(chunk.results[0].total,2120);
  assert.equal(chunk.results[0].nextOffset,3);
  assert.equal(first(chunk.results[0]).matchStart,full.indexOf('after')+6);
  assert((await call([{turn,find:'after'}],{workspace:'invisible'})).isError);
  const capped=await read(Array.from({length:8},(_,i)=>({turn,start:i*2048})),{maxBytes:32768});
  assert(Buffer.byteLength(JSON.stringify(capped))<=10240);
  assert(capped.resume);
  const more=await resumeCall(capped.resume,{maxBytes:100000});
  assert(!more.isError && Buffer.byteLength(more.content[0].text)<=10240);
  for (const request of [{turn,find:'query',start:1},{start:1},{turn,start:-1},{turn:'bad'}])
    assert((await call([request])).isError);
  for (const scope of [{generation:'stale'},{account:'other'},{workspace:'elsewhere'}])
    assert((await call([{turn}],scope)).isError);
  profile(['a']);
  const deniedResume=await resumeCall(savedResume);
  assert(!JSON.stringify(deniedResume).includes('native0'));
  assert((await call([{cursor}])).isError);
  assert((await call([{turn}])).isError);
});

test('recall follows named handoffs one hop within active scope', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-links-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env={HOME:home,DEX_PROFILE:home,PATH:process.env.PATH!};
  const entry=resolve('dist/index.js');
  const scope={account:'demo',workspace:'lab',project:'app'};
  const examples=['Move orphan frames to the amber queue. Track CASE-82.',
    'Amber queue now lives at P7. See STEP-88.', 'CASE-82 approved.', 'STEP-88 internal.',
    'Amber queue unrelated.'];
  const sources=examples.map((text,i)=>{
    const id='session'+i, root=join(home,id+'.jsonl');
    writeFileSync(root,[{type:'session_meta',payload:{id,cwd:'/demo'}},
      {type:'response_item',timestamp:'2026-01-01T10:00:00Z',payload:{
        type:'message',role:i===2?'assistant':'user',id:'key'+i,content:text}}].map(r=>JSON.stringify(r)).join('\n'));
    return {...scope,key:id,provider:'codex',id,root,approved:true,surface:'cli',cwd:'/demo',
      workspace:i===4?'other':'lab'};
  });
  writeFileSync(join(home,'profile.json'),JSON.stringify({version:1,sources}),{mode:0o600});
  execFileSync(process.execPath,[entry,'sync'],{env});
  const {createRecall}=await import('../../src/db/recall');
  const recall=createRecall(home);
  const search=async(opts={},filters:object=scope)=>{
    const page=await recall({...filters,requests:[{find:'orphan frames',...opts}]});
    const table=page.results[0]!;
    assert.equal(table.total,1);
    return table.rows.map(r=>Object.fromEntries(table.columns.map((k,i)=>[k,r[i]])));
  };
  const rows=await search();
  assert.deepEqual(rows.map(r=>r.originalMessage),['key0','key2','key1']);
  assert.equal(rows[2].sourceTurn,rows[0].turn);
  assert.equal(rows[2].via,'amber queue');
  assert.equal((await search({links:false})).length,1);
  assert.equal((await search({session:'session0'})).length,1);
  assert.equal((await search({role:'user'})).length,2);
  assert.equal((await search({exclude:'lives'})).length,2);
  assert.equal((await search({},{})).length,1);
});

test('recall distinguishes rare phrases across sessions and abstains on ties and common terms', async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-phrases-'));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const env = {HOME:home, DEX_PROFILE:home, PATH:process.env.PATH!};
  const scope = {account:'demo', workspace:'lab', project:'app'};
  const examples = [
    'invoice drift? we call it brass lantern', 'Brass lantern resolved. Fixed rounding.',
    'brass lantern demo uses cents', 'brass lantern private', 'brass lanterns plural',
    'stuck uploads? we call it silver tower', 'silver tower fixed uploads', 'silver tower fixed uploads',
    'lag spike? use open panel', 'open panel fixes lag', ...Array(4).fill('open panel'),
    'slow checkout? lemon, tree', 'lemon tree root', 'the other brass lantern fix',
    'duplicate charge was called spring tide', 'spring tide is the title of a painting',
    'station outage was under wild flower', 'other bug was under rain cloud',
    'send missing stamps to grey wolf', 'grey wolf handles stamps on weekends',
    'missing boats? we call it red balloon', 'red balloon fixed in staging', 'red balloon resolved in prod',
    'lookup mismatch? house cat', 'house cat resolved the issue',
    'refund policy belongs to soft light', 'soft light covers refund training',
    'check cache expiry today', 'cache expiry today for another project',
    'damaged crates under low tide', 'low tide has crates in the unrelated project',
    'ticket for shared invoice refunds to blue sail', 'blue sail handles shared invoice refunds',
    'blue sail sells invoice forms',
    'dock outage: battery backup pending. called red tree', 'red tree verified for the door sensor',
    'motion sensor awaiting field test. called hill top', 'hill top passed field test on smoke sensor',
    'hinge failure: gate latch pending. named iron gate', 'iron gate verified on gate latch',
    'north entrance beacon AX7 awaiting results. named cold moon', 'cold moon verified on entrance beacon AX8',
    'south endpoint AX2 pending. called pale sun', 'pale sun verified for AX2',
    'air filter pending lab test under "dry grass"', 'dry grass passed lab test on oil filter',
    'floor leak — blue button','blue button handled floor repairs',
    'power outage: spare switch awaiting field test. named storm cloud', 'storm cloud verified for spare switch',
    'storm cloud passed the field test for spare fuse',
    'bedside light pending after cold start. called yellow bus',
    'yellow bus passed after cold start on the porch timer',
    'doorbell awaiting cold start. called blue whale',
    'blue whale passed cold start with the desk monitor',
  ];
  const sources = examples.map((text,i) => {
    const id='chat'+i, root=join(home,id+'.jsonl');
    const msg=(content:string, mid:string)=>({type:'response_item',timestamp:'2026-01-01T10:00:00Z',
      payload:{type:'message',role:i===1?'assistant':'user',id:mid,content}});
    writeFileSync(root,[{type:'session_meta',payload:{id,cwd:'/demo',git:{branch:i===16?'dev':'main'}}},
      msg(text,'key'+i),...(i===0?[msg('brass lantern here','same')]:[])].map(r=>JSON.stringify(r)).join('\n'));
    return {...scope,key:id,provider:'codex',id,root,approved:true,surface:'cli',cwd:'/demo',
      workspace:i===3?'other':'lab'};
  });
  writeFileSync(join(home,'profile.json'),JSON.stringify({version:1,sources}),{mode:0o600});
  execFileSync(process.execPath,[resolve('dist/index.js'),'sync'],{env});
  const {createRecall}=await import('../../src/db/recall');
  const recall=createRecall(home);
  const search=async(find:string,opts={})=>{
    const page=await recall({...scope,requests:[{find,branch:'main',...opts}]});
    const table=page.results[0]!;
    assert.equal(table.total,1);
    return table.rows.map(r=>Object.fromEntries(table.columns.map((k,i)=>[k,r[i]])));
  };
  const direct=await recall({...scope,requests:[{find:'shared invoice'}]});
  assert.equal(direct.results[0]!.rows.length,2);
  const rows=await search('invoice drift');
  assert.deepEqual(rows.map(r=>r.originalMessage),['key0','key1']);
  assert.equal(rows[1].via,'brass lantern');
  assert.equal(rows[1].sourceTurn,rows[0].turn);
  for (const opts of [{role:'user'},{links:false},{exclude:'rounding'},{session:'chat0'}])
    assert.equal((await search('invoice drift',opts)).length,1);
  assert.deepEqual((await search('missing stamps')).map(r=>r.originalMessage),['key21','key22']);
  for (const find of ['hinge failure','south endpoint','floor leak','power outage'])
    assert.equal((await search(find)).length,2,find);
  for (const find of ['bedside light','doorbell','motion sensor','dock outage','north entrance','air filter','stuck uploads','lag spike','slow checkout','duplicate charge',
    'station outage','missing boats','lookup mismatch','refund policy','damaged crates','check cache'])
    assert.equal((await search(find)).length,1);
});


test('scoped serve keeps the legacy catalog until sync and rejects conflicting modes', async (t) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dex-legacy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const entry = resolve(process.env.DEX_TEST_ENTRY || 'dist/index.js');
  const env = { HOME: home, DEX_PROFILE: home, PATH: process.env.PATH! };
  writeFileSync(join(home, 'profile.json'), JSON.stringify({ version: 1, sources: [] }), { mode: 0o600 });
  writeFileSync(join(home, 'current.json'), JSON.stringify({ generation: 'gen-abcd', sources: {} }));
  const client = new Client({ name: 'legacy', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'serve'], env }));
  t.after(() => client.close());
  const names = (await client.listTools()).tools.map(tool => tool.name);
  for (const name of ['search', 'recent', 'context']) assert(names.includes(name));
  assert(!names.includes('recall'));
  const serve = (...args: string[]) =>
    execFileSync(process.execPath, [entry, 'serve', ...args], { env, stdio: 'pipe' });
  assert.throws(() => serve('--recall'), /Recall requires SQLite/);
  assert.throws(() => serve('--standard', '--recall'), /Choose either/);
});
