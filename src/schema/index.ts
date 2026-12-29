import { CodingEvent } from '../adapters/coding-events';
import { z } from 'zod';

// Source constants - single source of truth for valid source IDs
export const Source = {
  Cursor: 'cursor',
  ClaudeCode: 'claude-code',
  Codex: 'codex',
  OpenCode: 'opencode',
  Grok: 'grok',
  Claude: 'claude',
  ChatGPT: 'chatgpt',
  T3: 't3',
  Antigravity: 'antigravity',
  Gemini: 'gemini',
} as const;

// Type for source values
export type SourceType = (typeof Source)[keyof typeof Source];

// All valid source values as array
export const ALL_SOURCES: readonly SourceType[] = Object.values(Source);

// Zod schema for validation (uses tuple type for z.enum)
export const SourceTypeSchema = z.enum([
  Source.Cursor,
  Source.ClaudeCode,
  Source.Codex,
  Source.OpenCode,
  Source.Grok,
  Source.Claude,
  Source.ChatGPT,
  Source.T3,
  Source.Antigravity,
  Source.Gemini,
]);

// Source display information
export interface SourceInfo {
  id: SourceType;
  name: string;
  color: string;
}

export const SOURCE_INFO: Record<SourceType, SourceInfo> = {
  [Source.Cursor]: { id: Source.Cursor, name: 'Cursor', color: 'cyan' },
  [Source.ClaudeCode]: { id: Source.ClaudeCode, name: 'Claude Code', color: 'magenta' },
  [Source.Codex]: { id: Source.Codex, name: 'Codex', color: 'yellow' },
  [Source.Gemini]: { id: Source.Gemini, name: 'Gemini', color: 'blue' },
  [Source.Antigravity]: { id: Source.Antigravity, name: 'Antigravity', color: 'blue' },
  [Source.T3]: { id: Source.T3, name: 'T3', color: 'blue' },
  [Source.ChatGPT]: { id: Source.ChatGPT, name: 'ChatGPT', color: 'blue' },
  [Source.Claude]: { id: Source.Claude, name: 'Claude', color: 'blue' },
  [Source.Grok]: { id: Source.Grok, name: 'Grok', color: 'blue' },
  [Source.OpenCode]: { id: Source.OpenCode, name: 'OpenCode', color: 'green' },
};

/**
 * Get display info for a source
 */
export function getSourceInfo(source: string): SourceInfo {
  const normalized = source.toLowerCase();
  const info = SOURCE_INFO[normalized as SourceType];
  if (info) {
    return info;
  }
  // Fallback for unknown sources
  return {
    id: normalized as SourceType,
    name: source.charAt(0).toUpperCase() + source.slice(1),
    color: 'white',
  };
}

// Reference back to original source for deep linking
export const SourceRef = z.object({
  source: SourceTypeSchema,
  workspacePath: z.string().optional(),
  originalId: z.string(),
  dbPath: z.string(),
  scope: z.object({
    account: z.string(), workspace: z.string(), surface: z.string(), root: z.string(),
    key: z.string(), policy: z.string().optional(), instance: z.string().optional(), nativeId: z.string().optional(),
    events: z.array(CodingEvent).optional(),
    turns: z.record(z.object({ originalId: z.string(), parent: z.string().optional(),
      reference: z.string(), branch: z.string().optional() })),
  }).optional(),
});
export type SourceRef = z.infer<typeof SourceRef>;

// Individual message within a conversation
export const Message = z.object({
  id: z.string(),
  conversationId: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  timestamp: z.string().datetime().optional(),
  messageIndex: z.number(),
  // Token usage (from API response)
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheCreationTokens: z.number().optional(), // Claude Code only
  cacheReadTokens: z.number().optional(), // Claude Code only
  // Line edit tracking (aggregated from file_edits)
  totalLinesAdded: z.number().optional(),
  totalLinesRemoved: z.number().optional(),
  // Compact summary flag (Claude Code only) - marks messages that are context restoration summaries
  isCompactSummary: z.boolean().optional(),
  // Git snapshot - commit hash at time of message (OpenCode step-start/step-finish)
  gitSnapshot: z.string().optional(),
});
export type Message = z.infer<typeof Message>;

// Tool invocation (first-class for querying "what files did I edit")
export const ToolCall = z.object({
  id: z.string(),
  messageId: z.string(),
  conversationId: z.string(),
  type: z.string(),
  input: z.string(),
  output: z.string().optional(),
  filePath: z.string().optional(),
});
export type ToolCall = z.infer<typeof ToolCall>;

// Conversation (top-level entity)
export const Conversation = z.object({
  id: z.string(),
  source: SourceTypeSchema,
  title: z.string(),
  subtitle: z.string().optional(),
  workspacePath: z.string().optional(),
  projectName: z.string().optional(),
  model: z.string().optional(),
  mode: z.string().optional(), // 'chat', 'edit', 'agent', etc.
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  messageCount: z.number(),
  sourceRef: SourceRef,
  // Token usage - PEAK context view (largest context window in conversation)
  // Use for understanding context window utilization
  totalInputTokens: z.number().optional(),
  totalOutputTokens: z.number().optional(),
  totalCacheCreationTokens: z.number().optional(),
  totalCacheReadTokens: z.number().optional(),
  // Token usage - SUM view (total across all API calls, matches billing)
  // Use for cost tracking and billing comparison
  sumInputTokens: z.number().optional(),
  sumOutputTokens: z.number().optional(),
  sumCacheCreationTokens: z.number().optional(),
  sumCacheReadTokens: z.number().optional(),
  // Line edit tracking (aggregated from file_edits)
  totalLinesAdded: z.number().optional(),
  totalLinesRemoved: z.number().optional(),
  // Context compaction tracking (Claude Code only)
  compactCount: z.number().optional(),
  // Git metadata for commit attribution
  gitBranch: z.string().optional(),
  gitCommitHash: z.string().optional(),
  gitRepositoryUrl: z.string().optional(),
});
export type Conversation = z.infer<typeof Conversation>;

// Files associated with a conversation
export const ConversationFile = z.object({
  id: z.string(),
  conversationId: z.string(),
  filePath: z.string(),
  role: z.enum(['context', 'edited', 'mentioned']), // how the file was involved
});
export type ConversationFile = z.infer<typeof ConversationFile>;

// Files associated with a specific message
export const MessageFile = z.object({
  id: z.string(),
  messageId: z.string(),
  conversationId: z.string(),
  filePath: z.string(),
  role: z.enum(['context', 'edited', 'mentioned']), // how the file was involved in this message
});
export type MessageFile = z.infer<typeof MessageFile>;

// Individual file edit tracked per message
export const FileEdit = z.object({
  id: z.string(), // SHA256 hash for deduplication
  messageId: z.string(),
  conversationId: z.string(),
  filePath: z.string(),
  editType: z.enum(['create', 'modify', 'delete']),
  linesAdded: z.number(),
  linesRemoved: z.number(),
  startLine: z.number().optional(), // Only available for Cursor
  endLine: z.number().optional(), // Only available for Cursor
  newContent: z.string().optional(), // The new code content from the diff (Cursor only)
});
export type FileEdit = z.infer<typeof FileEdit>;

// Sync state for incremental updates
export const SyncState = z.object({
  source: SourceTypeSchema,
  workspacePath: z.string(),
  dbPath: z.string(),
  lastSyncedAt: z.string().datetime(),
  lastMtime: z.number(),
});
export type SyncState = z.infer<typeof SyncState>;

// Adjacent message context for search results
export const AdjacentContext = z.object({
  role: z.enum(['user', 'assistant', 'system']),
  snippet: z.string(),
  messageIndex: z.number(),
});
export type AdjacentContext = z.infer<typeof AdjacentContext>;

// Search result types
export const MessageMatch = z.object({
  messageId: z.string(),
  conversationId: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  snippet: z.string(),
  highlightRanges: z.array(z.tuple([z.number(), z.number()])),
  score: z.number(),
  messageIndex: z.number(),
  // Adjacent message context (e.g., assistant response after a matched user message)
  adjacentContext: AdjacentContext.optional(),
});
export type MessageMatch = z.infer<typeof MessageMatch>;

export const ConversationResult = z.object({
  conversation: Conversation,
  matches: z.array(MessageMatch),
  bestMatch: MessageMatch,
  totalMatches: z.number(),
});
export type ConversationResult = z.infer<typeof ConversationResult>;

export const SearchResponse = z.object({
  query: z.string(),
  results: z.array(ConversationResult),
  totalConversations: z.number(),
  totalMessages: z.number(),
  searchTimeMs: z.number(),
  searchMode: z.enum(['fts', 'basic']).optional(), // fts=FTS only, basic=substring
});
export type SearchResponse = z.infer<typeof SearchResponse>;

// Export/backup archive format for migration between machines
export const ExportedConversation = z.object({
  conversation: Conversation,
  messages: z.array(Message),
  toolCalls: z.array(ToolCall),
  files: z.array(ConversationFile),
  messageFiles: z.array(MessageFile),
  fileEdits: z.array(FileEdit),
});
export type ExportedConversation = z.infer<typeof ExportedConversation>;

export const ExportArchive = z.object({
  version: z.string(),
  exportedAt: z.string().datetime(),
  machine: z.string().optional(),
  conversations: z.array(ExportedConversation),
});
export type ExportArchive = z.infer<typeof ExportArchive>;

// Billing event from CSV import (Cursor billing data)
// Stores individual API call events attributed to conversations
export const BillingEvent = z.object({
  id: z.string(), // SHA256 hash of row data for deduplication
  conversationId: z.string().optional(), // FK to conversation (null if unattributed)
  timestamp: z.string().datetime(),
  model: z.string(),
  kind: z.string(), // e.g., "chat", "completion"
  inputTokens: z.number().optional(), // null if CSV data missing
  outputTokens: z.number().optional(), // null if CSV data missing
  cacheReadTokens: z.number().optional(),
  totalTokens: z.number().optional(), // null if CSV data missing (NOT imputed)
  cost: z.number().optional(),
  csvSource: z.string(), // filename for idempotent re-import
});
export type BillingEvent = z.infer<typeof BillingEvent>;
