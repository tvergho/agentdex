import * as lancedb from '@lancedb/lancedb';
import { getLanceDBPath, getDataDir } from '../utils/config';
import type { Table } from '@lancedb/lancedb';
import { Source } from '../schema/index';
import { existsSync, writeFileSync, unlinkSync, readFileSync } from 'fs';
import { join } from 'path';

let db: lancedb.Connection | null = null;

// ============ Retry Logic for LanceDB Commit Conflicts ============

/**
 * Check if an error is a LanceDB commit conflict
 */
function isCommitConflict(error: unknown): boolean {
  if (error instanceof Error) {
    return error.message.includes('Commit conflict') ||
           error.message.includes('concurrent commit');
  }
  return false;
}

/**
 * Check if an error is a transient LanceDB error that can be retried.
 * This includes commit conflicts and race conditions during concurrent read/write.
 * Note: Does NOT include .lance file errors as those may be permanent corruption.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message;
    // Only retry commit conflicts and concurrent access issues
    // Don't retry missing file errors - those could be permanent corruption
    return isCommitConflict(error) ||
           (msg.includes('LanceError') && !msg.includes('Not found') && !msg.includes('.lance'));
  }
  return false;
}

/**
 * Check if an error indicates a corrupted database (missing .lance data files).
 * This happens when metadata references data files that no longer exist.
 */
export function isCorruptedDatabaseError(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message;
    // Missing .lance data file - permanent corruption
    return (msg.includes('Not found') && msg.includes('.lance')) ||
           (msg.includes('Failed to get next batch') && msg.includes('.lance'));
  }
  return false;
}

/**
 * Extract the table name from a corruption error message.
 * Error format: "...~/.dex/lancedb/TABLE_NAME.lance/data/..."
 */
export function extractCorruptedTableName(error: unknown): string | null {
  if (error instanceof Error) {
    // Pattern: /lancedb/TABLE_NAME.lance/
    const match = error.message.match(/lancedb\/([^/]+)\.lance\//);
    if (match && match[1]) {
      return match[1];
    }
  }
  return null;
}

/**
 * Reset connection and retry an operation when stale table references cause errors.
 * This handles the case where cleanup removed files that a cached table still references.
 */
export async function withConnectionRecovery<T>(
  operation: () => Promise<T>,
  maxRetries = 2
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      // If it's a stale reference error (missing .lance files), reset connection and retry
      if (isCorruptedDatabaseError(error) && attempt < maxRetries) {
        console.error(`[db] Stale table reference detected, resetting connection (attempt ${attempt + 1}/${maxRetries})...`);
        resetConnection();
        // Small delay to let any pending operations complete
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }

      // For transient errors, use standard retry logic
      if (isTransientError(error) && attempt < maxRetries) {
        const delay = 100 * Math.pow(2, attempt) + Math.random() * 50;
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }

      throw error;
    }
  }

  throw lastError;
}

/**
 * Check if an error indicates a corrupted FTS index (fragment not found).
 * This happens when the FTS index references data that was deleted or compacted.
 */
export function isFragmentNotFoundError(error: unknown): boolean {
  if (error instanceof Error) {
    const msg = error.message;
    return msg.includes('fragment id') && msg.includes('does not exist');
  }
  return false;
}

/**
 * Retry a LanceDB operation with exponential backoff on transient errors.
 * This handles commit conflicts and race conditions during concurrent read/write operations.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 100
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (!isTransientError(error) || attempt === maxRetries) {
        throw error;
      }

      // Exponential backoff with jitter
      const delay = baseDelayMs * Math.pow(2, attempt) + Math.random() * 50;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

// ============ Sync Lock to Prevent Concurrent Operations ============

const LOCK_FILE = 'sync.lock';
const LOCK_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes - stale lock threshold

interface LockInfo {
  pid: number;
  startedAt: number;
}

/**
 * Acquire a lock for sync operations.
 * Returns true if lock acquired, false if another sync is running.
 */
export function acquireSyncLock(): boolean {
  const lockPath = join(getDataDir(), LOCK_FILE);

  // Check for existing lock
  if (existsSync(lockPath)) {
    try {
      const lockData = JSON.parse(readFileSync(lockPath, 'utf-8')) as LockInfo;
      const lockAge = Date.now() - lockData.startedAt;

      // Check if lock is stale (process died without cleanup)
      if (lockAge < LOCK_TIMEOUT_MS) {
        // Check if process is still running
        try {
          process.kill(lockData.pid, 0); // Signal 0 = check if process exists
          return false; // Process still running, lock is valid
        } catch {
          // Process is dead, lock is stale - fall through to acquire
        }
      }
      // Lock is stale, remove it
      unlinkSync(lockPath);
    } catch {
      // Corrupted lock file, remove it
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }

  // Acquire lock
  const lockInfo: LockInfo = {
    pid: process.pid,
    startedAt: Date.now(),
  };

  try {
    writeFileSync(lockPath, JSON.stringify(lockInfo), { flag: 'wx' }); // wx = fail if exists
    return true;
  } catch {
    return false; // Another process beat us to it
  }
}

/**
 * Release the sync lock.
 */
export function releaseSyncLock(): void {
  const lockPath = join(getDataDir(), LOCK_FILE);
  try {
    if (existsSync(lockPath)) {
      const lockData = JSON.parse(readFileSync(lockPath, 'utf-8')) as LockInfo;
      // Only release if we own the lock
      if (lockData.pid === process.pid) {
        unlinkSync(lockPath);
      }
    }
  } catch {
    // Ignore errors during cleanup
  }
}

// Table references
let conversationsTable: Table | null = null;
let messagesTable: Table | null = null;
let toolCallsTable: Table | null = null;
let syncStateTable: Table | null = null;
let filesTable: Table | null = null;
let messageFilesTable: Table | null = null;
let fileEditsTable: Table | null = null;
let billingEventsTable: Table | null = null;

/**
 * Check if the database can be connected to with a timeout.
 * Reuse the open connection on success to avoid lock contention.
 */
async function preflightDatabaseCheck(dbPath: string, timeoutMs = 5000): Promise<{ ok: boolean; error?: string; connection?: lancedb.Connection }> {
  // Simple timeout-based check - try to connect directly with a timeout
  // We return the connection so it can be reused, avoiding double-connection issues
  return new Promise((resolve) => {
    let resolved = false;
    let testConnection: lancedb.Connection | null = null;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve({ ok: false, error: 'Connection check timed out - database may be locked or corrupted' });
      }
    }, timeoutMs);

    lancedb.connect(dbPath)
      .then(async (conn) => {
        testConnection = conn;
        await conn.tableNames();
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          // Return the connection so it can be reused
          resolve({ ok: true, connection: testConnection });
        }
      })
      .catch((err) => {
        clearTimeout(timeout);
        if (!resolved) {
          resolved = true;
          resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      });
  });
}

// Connection failures and incompatible schemas do not prove that data is corrupt.
// Never delete an existing index to recover from a read or a timeout.
export async function connect(): Promise<lancedb.Connection> {
  if (db) return db;
  const dbPath = getLanceDBPath();
  const watchdog = setTimeout(() => {
    console.error('[db] Timed out opening the index. Close other writers and retry. Back up the index before repair.');
    process.exit(1);
  }, 30000);
  try {
    const check = await preflightDatabaseCheck(dbPath);
    if (!check.ok || !check.connection)
      throw Error('Cannot open index: ' + check.error + '. Close other writers and retry. Back up the index before repair.');
    db = check.connection;
    await ensureTables();
    return db;
  } catch (error) {
    resetConnection();
    throw error;
  } finally {
    clearTimeout(watchdog);
  }
}

/**
 * Reset the database connection (for testing)
 * This clears all cached table references so a fresh connection will be created
 */
export function resetConnection(): void {
  db = null;
  conversationsTable = null;
  messagesTable = null;
  toolCallsTable = null;
  syncStateTable = null;
  filesTable = null;
  messageFilesTable = null;
  fileEditsTable = null;
  billingEventsTable = null;
}

export async function getConversationsTable(): Promise<Table> {
  if (!conversationsTable) {
    await connect();
  }
  return conversationsTable!;
}

export async function getMessagesTable(): Promise<Table> {
  if (!messagesTable) {
    await connect();
  }
  return messagesTable!;
}

/**
 * Get a fresh messages table reference for read operations.
 * Re-opens the table to get the latest data.
 */
export async function getFreshMessagesTable(): Promise<Table> {
  // Ensure we have a connection
  if (!db) {
    await connect();
  }
  // Re-open the table from the SAME connection to refresh any cached state
  return await db!.openTable('messages');
}

export async function getToolCallsTable(): Promise<Table> {
  if (!toolCallsTable) {
    await connect();
  }
  return toolCallsTable!;
}

export async function getSyncStateTable(): Promise<Table> {
  if (!syncStateTable) {
    await connect();
  }
  return syncStateTable!;
}

export async function getFilesTable(): Promise<Table> {
  if (!filesTable) {
    await connect();
  }
  return filesTable!;
}

export async function getMessageFilesTable(): Promise<Table> {
  if (!messageFilesTable) {
    await connect();
  }
  return messageFilesTable!;
}

export async function getFileEditsTable(): Promise<Table> {
  if (!fileEditsTable) {
    await connect();
  }
  return fileEditsTable!;
}

export async function getBillingEventsTable(): Promise<Table> {
  if (!billingEventsTable) {
    await connect();
  }
  return billingEventsTable!;
}

/**
 * Safely open a table with timeout protection.
 * If the table is corrupted and hangs, this will timeout and throw.
 */
async function safeOpenTable(tableName: string, timeoutMs = 10000): Promise<Table> {
  if (!db) throw new Error('Database not connected');

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timeout opening table "${tableName}". Close other writers and retry.`));
    }, timeoutMs);

    db!.openTable(tableName)
      .then((table) => {
        clearTimeout(timeout);
        resolve(table);
      })
      .catch((err) => {
        clearTimeout(timeout);
        reject(err);
      });
  });
}

async function assertTableSchema(name: string, table: Table, expected: string[]) {
  const schema = await table.schema();
  const existing = new Set(schema.fields.map(field => field.name));
  const missing = expected.filter(column => !existing.has(column));
  if (missing.length)
    throw Error(`Incompatible index. Table "${name}" is missing ${missing.join(', ')}. Back up the index before rebuilding in a new DEX_DATA_DIR.`);
}

async function ensureTables(): Promise<void> {
  if (!db) throw new Error('Database not connected');

  const existingTables = await db.tableNames();

  // Conversations table
  // Note: All column names use snake_case to ensure LanceDB SQL compatibility
  const conversationColumns = [
    'id', 'source', 'title', 'subtitle', 'workspace_path', 'project_name',
    'model', 'mode', 'created_at', 'updated_at', 'message_count', 'source_ref_json',
    'total_input_tokens', 'total_output_tokens', 'total_cache_creation_tokens', 'total_cache_read_tokens',
    'sum_input_tokens', 'sum_output_tokens', 'sum_cache_creation_tokens', 'sum_cache_read_tokens',
    'total_lines_added', 'total_lines_removed', 'compact_count',
    'git_branch', 'git_commit_hash', 'git_repository_url',
  ];
  const needsCreateConversations = !existingTables.includes('conversations');
  if (!needsCreateConversations) {
    conversationsTable = await safeOpenTable('conversations');
    await assertTableSchema('conversations', conversationsTable, conversationColumns);
  }
  if (needsCreateConversations) {
    conversationsTable = await db.createTable('conversations', [
      {
        id: '_placeholder_',
        source: Source.Cursor,
        title: '',
        subtitle: '',
        workspace_path: '',
        project_name: '',
        model: '',
        mode: '',
        created_at: '',
        updated_at: '',
        message_count: 0,
        source_ref_json: '{}',
        // PEAK view (sum-of-peaks across compaction segments)
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_cache_creation_tokens: 0,
        total_cache_read_tokens: 0,
        // SUM view (total across all API calls, matches billing)
        sum_input_tokens: 0,
        sum_output_tokens: 0,
        sum_cache_creation_tokens: 0,
        sum_cache_read_tokens: 0,
        total_lines_added: 0,
        total_lines_removed: 0,
        compact_count: 0,
        git_branch: '',
        git_commit_hash: '',
        git_repository_url: '',
      },
    ]);
    // Delete placeholder row
    await conversationsTable.delete("id = '_placeholder_'");
  }

  // Messages table - primary search target
  const messageColumns = [
    'id', 'conversation_id', 'role', 'content', 'indexed_content', 'timestamp',
    'message_index', 'input_tokens', 'output_tokens',
    'cache_creation_tokens', 'cache_read_tokens', 'total_lines_added', 'total_lines_removed',
    'is_compact_summary', 'git_snapshot',
  ];
  const needsCreateMessages = !existingTables.includes('messages');
  if (!needsCreateMessages) {
    messagesTable = await safeOpenTable('messages');
    await assertTableSchema('messages', messagesTable, messageColumns);
  }
  if (needsCreateMessages) {
    messagesTable = await db.createTable('messages', [
      {
        id: '_placeholder_',
        conversation_id: '',
        role: 'user',
        content: '',
        indexed_content: '',
        timestamp: '',
        message_index: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_tokens: 0,
        cache_read_tokens: 0,
        total_lines_added: 0,
        total_lines_removed: 0,
        is_compact_summary: false,
        git_snapshot: '',
      },
    ]);
    await messagesTable.delete("id = '_placeholder_'");
    // Note: FTS indexes will be created/rebuilt after sync when data exists
  }

  // Tool calls table
  const toolCallColumns = ['id', 'message_id', 'conversation_id', 'type', 'input', 'output', 'file_path'];
  const needsCreateToolCalls = !existingTables.includes('tool_calls');
  if (!needsCreateToolCalls) {
    toolCallsTable = await safeOpenTable('tool_calls');
    await assertTableSchema('tool_calls', toolCallsTable, toolCallColumns);
  }
  if (needsCreateToolCalls) {
    toolCallsTable = await db.createTable('tool_calls', [
      {
        id: '_placeholder_',
        message_id: '',
        conversation_id: '',
        type: '',
        input: '',
        output: '',
        file_path: '',
      },
    ]);
    await toolCallsTable.delete("id = '_placeholder_'");
  }

  // Sync state table
  const syncStateColumns = ['source', 'workspace_path', 'db_path', 'last_synced_at', 'last_mtime'];
  const needsCreateSyncState = !existingTables.includes('sync_state');
  if (!needsCreateSyncState) {
    syncStateTable = await safeOpenTable('sync_state');
    await assertTableSchema('sync_state', syncStateTable, syncStateColumns);
  }
  if (needsCreateSyncState) {
    syncStateTable = await db.createTable('sync_state', [
      {
        source: Source.Cursor,
        workspace_path: '_placeholder_',
        db_path: '',
        last_synced_at: new Date().toISOString(),
        last_mtime: 0,
      },
    ]);
    await syncStateTable.delete("workspace_path = '_placeholder_'");
  }

  // Conversation files table
  const convFilesColumns = ['id', 'conversation_id', 'file_path', 'role'];
  const needsCreateConvFiles = !existingTables.includes('conversation_files');
  if (!needsCreateConvFiles) {
    filesTable = await safeOpenTable('conversation_files');
    await assertTableSchema('conversation_files', filesTable, convFilesColumns);
  }
  if (needsCreateConvFiles) {
    filesTable = await db.createTable('conversation_files', [
      {
        id: '_placeholder_',
        conversation_id: '',
        file_path: '',
        role: 'context',
      },
    ]);
    await filesTable.delete("id = '_placeholder_'");
  }

  // Message files table (per-message file associations)
  const msgFilesColumns = ['id', 'message_id', 'conversation_id', 'file_path', 'role'];
  const needsCreateMsgFiles = !existingTables.includes('message_files');
  if (!needsCreateMsgFiles) {
    messageFilesTable = await safeOpenTable('message_files');
    await assertTableSchema('message_files', messageFilesTable, msgFilesColumns);
  }
  if (needsCreateMsgFiles) {
    messageFilesTable = await db.createTable('message_files', [
      {
        id: '_placeholder_',
        message_id: '',
        conversation_id: '',
        file_path: '',
        role: 'context',
      },
    ]);
    await messageFilesTable.delete("id = '_placeholder_'");
  }

  // File edits table (individual line-level edits)
  const fileEditsColumns = [
    'id', 'message_id', 'conversation_id', 'file_path', 'edit_type',
    'lines_added', 'lines_removed', 'start_line', 'end_line', 'new_content',
  ];
  const needsCreateFileEdits = !existingTables.includes('file_edits');
  if (!needsCreateFileEdits) {
    fileEditsTable = await safeOpenTable('file_edits');
    await assertTableSchema('file_edits', fileEditsTable, fileEditsColumns);
  }
  if (needsCreateFileEdits) {
    fileEditsTable = await db.createTable('file_edits', [
      {
        id: '_placeholder_',
        message_id: '',
        conversation_id: '',
        file_path: '',
        edit_type: 'modify',
        lines_added: 0,
        lines_removed: 0,
        start_line: 0,
        end_line: 0,
        new_content: '',
      },
    ]);
    await fileEditsTable.delete("id = '_placeholder_'");
  }

  // Billing events table (Cursor CSV billing data)
  const billingColumns = [
    'id', 'conversation_id', 'timestamp', 'model', 'kind',
    'input_tokens', 'output_tokens', 'cache_read_tokens', 'total_tokens', 'cost', 'csv_source',
  ];
  const needsCreateBilling = !existingTables.includes('billing_events');
  if (!needsCreateBilling) {
    billingEventsTable = await safeOpenTable('billing_events');
    await assertTableSchema('billing_events', billingEventsTable, billingColumns);
  }
  if (needsCreateBilling) {
    billingEventsTable = await db.createTable('billing_events', [
      {
        id: '_placeholder_',
        conversation_id: '',
        timestamp: '',
        model: '',
        kind: '',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 0,
        cost: 0,
        csv_source: '',
      },
    ]);
    await billingEventsTable.delete("id = '_placeholder_'");
  }
}

export async function closeConnection(): Promise<void> {
  db = null;
  conversationsTable = null;
  messagesTable = null;
  toolCallsTable = null;
  syncStateTable = null;
  filesTable = null;
  messageFilesTable = null;
  fileEditsTable = null;
  billingEventsTable = null;
}

export async function rebuildFtsIndex(): Promise<void> {
  const table = await getMessagesTable();

  // LanceDB will update existing index when createIndex is called again
  // with replace: true option
  // Index indexed_content (tool outputs stripped) to avoid noise from
  // tool results like file listings, bash output, etc.
  await table.createIndex('indexed_content', {
    config: lancedb.Index.fts(),
    replace: true,
  });
}

/**
 * Repair FTS index by compacting, cleaning up old versions, and rebuilding.
 * Call this when you encounter a fragment-not-found error during search.
 * This is safe to call at any time and will fix index corruption issues.
 */
export async function repairFtsIndex(): Promise<void> {
  console.error('[db] Repairing FTS index...');

  // Step 1: Compact the table to materialize any deletions
  await compactMessagesTable();

  // Step 2: Clean up old versions that the index might be referencing
  await cleanupOldVersions();

  // Step 3: Rebuild the FTS index from current data
  await rebuildFtsIndex();

  console.error('[db] FTS index repair complete');
}

/**
 * Strip tool output blocks from text.
 * Tool outputs (bash results, file contents, etc.) add noise to search.
 * Format: ---\n**ToolName**...\n```...```\n---
 */
export function stripToolOutputs(text: string): string {
  // Match tool blocks with 3 or 4 backticks (4 is used when content may contain code blocks)
  const toolBlockPattern = /\n---\n\*\*[^*]+\*\*[^\n]*\n(`{3,4})[\s\S]*?\1\n---\n?/g;
  return text.replace(toolBlockPattern, '\n').trim();
}

/**
 * Create scalar indexes on frequently filtered columns.
 * This speeds up .where() queries on conversation_id, file_path, etc.
 */
export async function rebuildScalarIndexes(): Promise<void> {
  // Messages table: conversation_id is used to fetch all messages for a conversation
  const messages = await getMessagesTable();
  await messages.createIndex('conversation_id', {
    config: lancedb.Index.btree(),
    replace: true,
  });

  // Tool calls: filter by conversation_id and message_id
  const toolCalls = await getToolCallsTable();
  await toolCalls.createIndex('conversation_id', {
    config: lancedb.Index.btree(),
    replace: true,
  });

  // Conversation files: filter by conversation_id and file_path
  const files = await getFilesTable();
  await files.createIndex('conversation_id', {
    config: lancedb.Index.btree(),
    replace: true,
  });
  await files.createIndex('file_path', {
    config: lancedb.Index.btree(),
    replace: true,
  });

  // Message files: filter by conversation_id and file_path
  const messageFiles = await getMessageFilesTable();
  await messageFiles.createIndex('conversation_id', {
    config: lancedb.Index.btree(),
    replace: true,
  });
  await messageFiles.createIndex('file_path', {
    config: lancedb.Index.btree(),
    replace: true,
  });

  // File edits: filter by conversation_id and file_path
  const fileEdits = await getFileEditsTable();
  await fileEdits.createIndex('conversation_id', {
    config: lancedb.Index.btree(),
    replace: true,
  });
  await fileEdits.createIndex('file_path', {
    config: lancedb.Index.btree(),
    replace: true,
  });
}

/**
 * Compact the messages table to materialize deletions.
 * This must be called after force sync (which deletes many rows) before
 * mergeInsert operations can work on the table.
 */
export async function compactMessagesTable(): Promise<void> {
  const table = await getMessagesTable();
  await table.optimize();
}

/**
 * Clean up old versions from all tables to reclaim disk space.
 * LanceDB is append-only and keeps historical versions. After many mergeInsert
 * operations, this can cause massive storage bloat.
 *
 * IMPORTANT: We keep versions for 5 minutes to allow in-flight queries to complete.
 * Deleting versions immediately (cleanupOlderThan: new Date()) causes race conditions
 * where queries started before cleanup try to read deleted files → "Not found" errors.
 */
export async function cleanupOldVersions(): Promise<{ bytesRemoved: number; versionsRemoved: number }> {
  if (!db) {
    await connect();
  }

  let totalBytesRemoved = 0;
  let totalVersionsRemoved = 0;

  const tables = [
    messagesTable,
    conversationsTable,
    toolCallsTable,
    filesTable,
    messageFilesTable,
    fileEditsTable,
  ];

  // Keep versions for 5 minutes to allow in-flight queries to complete
  // This prevents race conditions where a query references files that get deleted
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

  for (const table of tables) {
    if (table) {
      try {
        const stats = await table.optimize({
          cleanupOlderThan: fiveMinutesAgo, // Keep recent versions for in-flight queries
          deleteUnverified: false,          // Don't force delete - be conservative
        });
        if (stats.prune) {
          totalBytesRemoved += stats.prune.bytesRemoved;
          totalVersionsRemoved += stats.prune.oldVersionsRemoved;
        }
      } catch {
        // Ignore errors for individual tables
      }
    }
  }

  return { bytesRemoved: totalBytesRemoved, versionsRemoved: totalVersionsRemoved };
}
