import Database from 'better-sqlite3';
import { join } from 'node:path';
import type { NormalizedConversation } from '../adapters/types';
import type { Conversation } from '../schema';

export const historyFile = 'history.sqlite';
type Row = Record<string, unknown>;

// Each published generation is immutable. Construct the entire next generation
// in staging before the caller moves the atomic pointer.
export function writeHistory(stage: string, rows: NormalizedConversation[]) {
  const db = new Database(join(stage, historyFile));
  try {
    db.transaction(() => {
      db.exec(`
        PRAGMA user_version=1;
        CREATE TABLE chats(chat TEXT PRIMARY KEY, conversation TEXT, branch TEXT, project TEXT,
          provider TEXT, messages INTEGER, date TEXT, metadata TEXT NOT NULL);
        CREATE TABLE messages(id TEXT UNIQUE NOT NULL, conversation_id TEXT REFERENCES chats(chat),
          role TEXT NOT NULL, content TEXT NOT NULL, timestamp TEXT, message_index INTEGER NOT NULL,
          originalMessage TEXT NOT NULL, UNIQUE(conversation_id,message_index));
        CREATE TABLE events(chat TEXT REFERENCES chats(chat), kind TEXT, callId TEXT, file TEXT,
          command TEXT, exitCode INTEGER, date TEXT, reference TEXT);
        CREATE INDEX native_message ON messages(originalMessage,conversation_id);
        CREATE INDEX dated_role ON messages(conversation_id,role,timestamp DESC,message_index DESC);
        CREATE INDEX event_call ON events(chat,callId);
        CREATE INDEX event_file ON events(file,chat);
        CREATE INDEX native_session ON chats(conversation);
        CREATE INDEX project_name ON chats(project);
        CREATE INDEX provider_name ON chats(provider);
        CREATE INDEX branch_date ON chats(branch,date);
        CREATE VIRTUAL TABLE terms USING fts5(body,content='',tokenize='trigram case_sensitive 1');
      `);
      const insert = historyInserter(db);
      let count = 0;
      for (const row of rows) {
        insert(row);
        count += row.messages.length;
      }
      if (db.prepare('SELECT count(*) FROM messages').pluck().get() !== count)
        throw Error('incomplete history');
      db.exec("INSERT INTO terms(terms) VALUES('integrity-check')");
    })();
  } finally {
    db.close();
  }
}

export function historyInserter(db: Database.Database) {
  const chat = db.prepare('INSERT INTO chats VALUES (?,?,?,?,?,?,?,?)');
  const message = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)');
  const term = db.prepare('INSERT INTO terms(rowid,body) VALUES (?,?)');
  const event = db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?)');
  return ({ conversation: c, messages }: NormalizedConversation) => {
    const scope = c.sourceRef.scope!;
    if (c.messageCount !== messages.length) throw Error('inconsistent message count');
    chat.run(
      c.id,
      c.sourceRef.originalId,
      c.gitBranch,
      c.projectName,
      c.source,
      c.messageCount,
      c.updatedAt,
      JSON.stringify(c)
    );
    for (const [i, m] of messages.entries()) {
      if (m.conversationId !== c.id || m.messageIndex !== i) throw Error('inconsistent order');
      const row = message.run(
        m.id,
        c.id,
        m.role,
        m.content,
        m.timestamp ?? '',
        i,
        scope.turns[m.id]!.originalId
      );
      term.run(row.lastInsertRowid, m.content.toLowerCase().replaceAll('\0', ' '));
    }
    for (const e of scope.events ?? [])
      event.run(c.id, e.kind, e.callId, e.file, e.command, e.exitCode, e.date, e.reference);
  };
}
export function readHistory(path: string): Database.Database {
  const sql = new Database(path, { readonly: true, fileMustExist: true });
  try {
    sql.pragma('query_only = ON');
    sql.pragma('trusted_schema = OFF');
    if (sql.pragma('user_version', { simple: true }) !== 1) throw Error('unsupported history schema');
    return sql;
  } catch (error) {
    sql.close();
    throw error;
  }
}

export function metadata(sql: Database.Database, headersOnly = false): Conversation[] {
  // A chat can have thousands of turn references. Keep that map out of the
  // cold-start path for browsing, counts and narrow searches on existing indexes.
  const query = headersOnly
    ? "SELECT json_remove(metadata, '$.sourceRef.scope.turns') FROM chats"
    : 'SELECT metadata FROM chats';
  return sql.prepare(query).pluck().all().map(s => JSON.parse(String(s)));
}

// Bind lazy reads to this snapshot only. Never cache a statement across close().
export function withTurns(sql: Database.Database, headers: Conversation[]) {
  const read = sql.prepare('SELECT metadata FROM chats WHERE chat=?').pluck();
  return headers.map(c => {
    const scope = c.sourceRef.scope!;
    let turns: typeof scope.turns | undefined;
    return { ...c, sourceRef: { ...c.sourceRef, scope: {
      ...scope,
      get turns() {
        return turns ??= (JSON.parse(String(read.get(c.id))) as Conversation).sourceRef.scope!.turns;
      },
    } } };
  });
}

// MATCH receives one quoted literal, never a caller-supplied FTS expression.
// Short terms fall back to a scoped scan. JS applies final identifier boundaries.
export function phrase(term: string) {
  return '"' + term.replaceAll('"', '""') + '"';
}
export function indexable(term: string) {
  return [...term].length >= 3 && !term.includes('\0');
}

type Read = {
  role?: string; from?: string; to?: string; recent?: boolean;
  turn?: string; radius: number; combine: 'all' | 'any'; then?: string;
};
function filter(ids: string[], q: Read, terms: string[], later: string[]) {
  const where = ['conversation_id IN (SELECT value FROM json_each(?))'];
  const params: (string | number)[] = [JSON.stringify(ids)];
  if (q.role && !q.then) { where.push('role=?'); params.push(q.role); }
  if (q.from) { where.push('timestamp>=?'); params.push(q.from); }
  if (q.to) { where.push("timestamp<>'' AND timestamp<=?"); params.push(q.to + 'T23:59:59.999Z'); }
  if (q.turn) {
    where.push('message_index BETWEEN (SELECT message_index FROM messages WHERE id=?) - ? AND (SELECT message_index FROM messages WHERE id=?) + ?');
    params.push(q.turn, q.radius, q.turn, q.radius);
  } else if (q.recent) {
    where.push("timestamp<>''");
  } else {
    // Keep both halves of a sequence. Distance uses original ordinals, so
    // removing unrelated rows cannot bring a late response inside the window.
    const first = terms.filter(indexable);
    const second = later.filter(indexable);
    if (first.length && (q.combine === 'all' || first.length === terms.length)
      && (!later.length || second.length)) {
      const left = first.map(phrase).join(q.combine === 'any' ? ' OR ' : ' AND ');
      const right = second.map(phrase).join(' AND ');
      where.push('rowid IN (SELECT rowid FROM terms WHERE terms MATCH ?)');
      params.push(right ? '(' + left + ') OR (' + right + ')' : left);
    }
  }
  return { where, params };
}

export function candidates(sql: Database.Database, ids: string[], q: Read, terms: string[], later: string[]) {
  const { where, params } = filter(ids, q, terms, later);
  if (q.recent) {
    // One ordered index seek per allowed chat avoids ranking every message body.
    where[0] = 'conversation_id = allowed.value';
    const latest = 'SELECT rowid FROM messages WHERE ' + where.join(' AND ') +
      ' ORDER BY timestamp DESC, message_index DESC LIMIT 1';
    return sql.prepare('SELECT m.* FROM json_each(?) allowed JOIN messages m ON m.rowid=(' +
      latest + ')').all(...params) as Row[];
  }
  return sql.prepare('SELECT * FROM messages WHERE ' + where.join(' AND ')).all(...params) as Row[];
}

export function countMatches(sql: Database.Database, ids: string[], q: Read, terms: string[],
  matches: (value: string) => boolean) {
  const { where, params } = filter(ids, q, terms, []);
  sql.function('matches', { deterministic: true }, (body: string) => Number(matches(body.toLowerCase())));
  const query = 'SELECT count(*) FROM messages WHERE ' + where.join(' AND ') + ' AND matches(content)';
  return sql.prepare(query).pluck().get(...params) as number;
}
