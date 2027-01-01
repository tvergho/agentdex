import { constants, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import { inventory, readNative, type Info, type Input } from '../adapters/native';
import type { Feed } from '../adapters/scoped';
import { createDeterministicId as hash } from '../adapters/utils';
import { historyFile, historyInserter, readHistory, writeHistory } from './history';
import type { State } from './scoped';

type Saved = { path: string; fingerprint: string; info: Info; visible: boolean };
type Candidate = Saved & { feed: Feed; input: Input; denied: Set<string> };

function load(file: string) {
  const db = readHistory(file);
  const saved = new Map<string, Saved>();
  try {
    for (const item of db.prepare('SELECT * FROM native_files').iterate()) {
      const row = item as { path: string; fingerprint: string; info: string; visible: number };
      saved.set(row.path, { ...row, info: JSON.parse(row.info), visible: !!row.visible });
    }
    return saved;
  } finally {
    db.close();
  }
}

// Resolve the complete denial graph before writing any text. An excluded
// ancestor can invalidate a previously indexed, otherwise unchanged child.
function screen(rows: Candidate[], denied: Set<string>, children: Map<string, string[]>) {
  const counts = new Map<string, number>();
  for (const { info } of rows) {
    counts.set(info.id, (counts.get(info.id) || 0) + 1);
    if (info.reason && info.reason !== 'empty') denied.add(info.id);
    for (const parent of info.parents) {
      const list = children.get(parent) ?? [];
      list.push(info.id);
      children.set(parent, list);
    }
  }
  for (const [id, n] of counts) if (n > 1) denied.add(id);
  for (const id of denied) for (const child of children.get(id) ?? []) denied.add(child);
  const skipped: Record<string, number> = {};
  let messages = 0,
    count = 0,
    earliest: string | undefined,
    latest: string | undefined;
  for (const item of rows) {
    const i = item.info;
    const reason = i.reason || (counts.get(i.id)! > 1 ? 'duplicate' : denied.has(i.id) ? 'family' : '');
    item.visible = !reason;
    if (reason) {
      skipped[reason] = (skipped[reason] || 0) + 1;
      continue;
    }
    count++;
    messages += i.messages!;
    if (i.first && (!earliest || i.first < earliest)) earliest = i.first;
    if (i.last && (!latest || i.last > latest)) latest = i.last;
  }
  return { files: rows.length, held: rows.length - count, count, messages, earliest, latest, skipped };
}

function removals(db: Database.Database) {
  const terms = db.prepare("INSERT INTO terms(terms,rowid,body) VALUES('delete',?,?)");
  const messages = db.prepare('SELECT rowid,content FROM messages WHERE conversation_id=?');
  const erase = db.prepare('DELETE FROM messages WHERE conversation_id=?');
  const chat = db.prepare('DELETE FROM chats WHERE chat=?');
  const file = db.prepare('DELETE FROM native_files WHERE path=?');
  return (old: Saved) => {
    file.run(old.path);
    if (!old.visible) return;
    const id = old.info.chat;
    for (const row of messages.all(id) as { rowid: number; content: string }[])
      terms.run(row.rowid, row.content.toLowerCase().replaceAll('\0', ' '));
    erase.run(id);
    chat.run(id);
  };
}

export async function refreshNative(home: string, stage: string, before: State, feeds: Feed[], dry: boolean) {
  const profile = readFileSync(join(home, 'profile.json'));
  const state: State = { native: true, backend: 'sqlite-fts5', generation: before.generation, sources: {} };
  if (before.generation && !/^gen-[a-f0-9-]+$/.test(before.generation)) throw Error('Invalid generation');
  const source = before.native && before.generation ? join(home, before.generation, historyFile) : undefined;
  const old = source ? load(source) : new Map<string, Saved>();
  const changed: Candidate[] = [];
  const checked = new Date().toISOString();
  for (const feed of feeds) {
    const { files, denied, children } = inventory(feed);
    const version = hash(JSON.stringify(feed));
    const rows: Candidate[] = [];
    let scanned = 0;
    for (const input of files) {
      const fingerprint = hash(version, input.stamp, JSON.stringify(input.catalog ?? null));
      const prev = old.get(input.path);
      let info = prev?.info;
      if (
        !info ||
        prev?.fingerprint !== fingerprint ||
        ['unreadable', 'malformed', 'zstd'].includes(info.reason ?? '')
      ) {
        info = (await readNative(feed, input, denied)).info;
        scanned++;
      }
      rows.push({ feed, input, path: input.path, fingerprint, info, visible: false, denied });
    }
    state.sources[feed.key] = { checked, success: checked, scanned, ...screen(rows, denied, children) };
    for (const item of rows) {
      const prev = old.get(item.path);
      if (prev?.fingerprint === item.fingerprint && prev.visible === item.visible && prev.info === item.info)
        old.delete(item.path);
      else changed.push(item);
    }
  }
  if (dry || (source && !changed.length && !old.size)) return state;
  mkdirSync(stage);
  const path = join(stage, historyFile);
  // Reflink on supporting filesystems, otherwise use a normal private copy.
  if (source) copyFileSync(source, path, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  else writeHistory(stage, []);
  const db = new Database(path, { fileMustExist: true });
  try {
    db.exec(`BEGIN;
      CREATE TABLE IF NOT EXISTS native_files(
        path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, info TEXT NOT NULL, visible INTEGER NOT NULL
      )`);
    const remove = removals(db);
    for (const prev of old.values()) remove(prev);
    const save = db.prepare('INSERT INTO native_files VALUES(?,?,?,?)');
    const insert = historyInserter(db);
    for (const item of changed) {
      if (item.visible) {
        // Reopen only approved changes. Peak transcript memory is bounded by
        // one session and its original message references, independent of history size.
        const { row, info } = await readNative(item.feed, item.input, item.denied);
        if (
          !row ||
          info.digest !== item.info.digest ||
          info.chat !== item.info.chat ||
          info.messages !== item.info.messages
        )
          throw Error('Native transcript changed during sync. Retry.');
        insert(row);
      }
      save.run(item.path, item.fingerprint, JSON.stringify(item.info), Number(item.visible));
    }
    const expected = Object.values(state.sources).reduce((n, s) => n + (s.count || 0), 0);
    if (db.prepare('SELECT count(*) FROM chats').pluck().get() !== expected)
      throw Error('Inconsistent native history');
    if (!source) db.exec("INSERT INTO terms(terms) VALUES('integrity-check')");
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  if (!profile.equals(readFileSync(join(home, 'profile.json')))) throw Error('Profile changed during sync');
  state.generation = basename(stage);
  return state;
}
