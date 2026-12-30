import { connect } from '../../db/index';
import { conversationRepo, enrichMatchesWithAdjacentContext, search, searchByFilePath, type FileSearchMatch } from '../../db/repository';
import type { ConversationResult, SearchResponse } from '../../schema';

export interface SearchOptions {
  limit?: string;
  file?: string;
  source?: string;
  model?: string;
  project?: string;
  from?: string;
  to?: string;
  offset?: string;
  json?: boolean;
}

// Keep all four renderers on the same query path. Filter eligible chats before
// ranking messages and apply the offset once, to conversations rather than files.
export async function findResults(query: string, options: SearchOptions) {
  const start = Date.now();
  const limit = Number(options.limit ?? 20);
  const offset = Number(options.offset ?? 0);
  const { source, model, project, from: fromDate, to: toDate, file } = options;
  const files = new Map<string, FileSearchMatch[]>();
  await connect();
  if (file) {
    for (const match of await searchByFilePath(file, Infinity)) {
      const group = files.get(match.conversationId) ?? [];
      group.push(match);
      files.set(match.conversationId, group);
    }
  }
  const filtered = !!(source || model || project || fromDate || toDate || file);
  const page = !query && !file ? { limit, offset } : {};
  const list = !query || filtered
    ? await conversationRepo.list({ source, model, project, fromDate, toDate, ...page })
    : undefined;
  const chats = list?.conversations.filter(c => !file || files.has(c.id));
  let response: SearchResponse;
  if (query) {
    response = await search(query, Math.max(100, limit + offset), {
      allowed: chats && new Map(chats.map(c => [c.id, c])),
      pageSize: limit + offset,
      context: false,
    });
  } else {
    const results: ConversationResult[] = (chats ?? []).map(conversation => {
      const matches = files.get(conversation.id) ?? [];
      const snippet = file ? matches.slice(0, 3).map(m => m.filePath.split('/').pop()).join(', ')
        : conversation.subtitle ?? '';
      return {
        conversation, matches: [], totalMatches: matches.length,
        bestMatch: {
          messageId: '', conversationId: conversation.id, role: 'user', content: '',
          snippet, highlightRanges: [], score: 0, messageIndex: 0,
        },
      };
    });
    const label = file || [source, model, project, fromDate, toDate].filter(Boolean).join(' ');
    response = { query: label, results, totalConversations: file ? results.length : list!.total,
      totalMessages: 0, searchTimeMs: 0 };
  }
  if (file) {
    for (const result of response.results) {
      const matches = files.get(result.conversation.id) ?? [];
      result.bestMatch.score += matches.reduce((sum, m) => sum + m.score, 0) * (query ? 0.5 : 1);
    }
    response.results.sort((a, b) => b.bestMatch.score - a.bestMatch.score);
  }
  if (query || file) response.results = response.results.slice(offset, offset + limit);
  // Adjacent messages require transcript reads. Load only the displayed page,
  // and skip them completely for JSON (which doesn't emit this field).
  if (query && !options.json) {
    for (const result of response.results) {
      result.matches = await enrichMatchesWithAdjacentContext(result.matches, result.conversation.id);
      result.bestMatch = result.matches[0]!;
    }
  }
  response.searchTimeMs = Date.now() - start;
  return { response, files };
}
