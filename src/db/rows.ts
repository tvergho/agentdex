import { Source, type Conversation, type Message, type SourceRef } from '../schema/index';

// Helper to safely parse JSON with fallback
export function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  try {
    return JSON.parse(value as string) as T;
  } catch {
    return fallback;
  }
}

// Default SourceRef for missing/corrupt data
export const defaultSourceRef: SourceRef = {
  source: Source.Cursor,
  originalId: '',
  dbPath: '',
};

export function rowToConversation(row: Record<string, unknown>): Conversation {
  return {
    id: row.id as string,
    source: row.source as Conversation['source'],
    title: row.title as string,
    subtitle: (row.subtitle as string) || undefined,
    workspacePath: (row.workspace_path as string) || undefined,
    projectName: (row.project_name as string) || undefined,
    model: (row.model as string) || undefined,
    mode: (row.mode as string) || undefined,
    createdAt: (row.created_at as string) || undefined,
    updatedAt: (row.updated_at as string) || undefined,
    messageCount: (row.message_count as number) || 0,
    sourceRef: safeJsonParse<SourceRef>(row.source_ref_json, defaultSourceRef),
    // PEAK view (sum-of-peaks across compaction segments)
    totalInputTokens: (row.total_input_tokens as number) || undefined,
    totalOutputTokens: (row.total_output_tokens as number) || undefined,
    totalCacheCreationTokens: (row.total_cache_creation_tokens as number) || undefined,
    totalCacheReadTokens: (row.total_cache_read_tokens as number) || undefined,
    // SUM view (total across all API calls, matches billing)
    sumInputTokens: (row.sum_input_tokens as number) || undefined,
    sumOutputTokens: (row.sum_output_tokens as number) || undefined,
    sumCacheCreationTokens: (row.sum_cache_creation_tokens as number) || undefined,
    sumCacheReadTokens: (row.sum_cache_read_tokens as number) || undefined,
    totalLinesAdded: (row.total_lines_added as number) || undefined,
    totalLinesRemoved: (row.total_lines_removed as number) || undefined,
    compactCount: (row.compact_count as number) || undefined,
    gitBranch: (row.git_branch as string) || undefined,
    gitCommitHash: (row.git_commit_hash as string) || undefined,
    gitRepositoryUrl: (row.git_repository_url as string) || undefined,
  };
}

export function rowToMessage(row: Record<string, unknown>): Message {
  return {
    id: row.id as string,
    conversationId: row.conversation_id as string,
    role: row.role as Message['role'],
    content: row.content as string,
    timestamp: (row.timestamp as string) || undefined,
    messageIndex: (row.message_index as number) || 0,
    inputTokens: (row.input_tokens as number) || undefined,
    outputTokens: (row.output_tokens as number) || undefined,
    cacheCreationTokens: (row.cache_creation_tokens as number) || undefined,
    cacheReadTokens: (row.cache_read_tokens as number) || undefined,
    totalLinesAdded: (row.total_lines_added as number) || undefined,
    totalLinesRemoved: (row.total_lines_removed as number) || undefined,
    isCompactSummary: (row.is_compact_summary as boolean) || undefined,
    gitSnapshot: (row.git_snapshot as string) || undefined,
  };
}
