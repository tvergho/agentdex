import { findResults, type SearchOptions } from './find';
import type { SearchResponse } from '../../schema';

interface SearchJsonOutput {
  results: Array<{
    id: string;
    title: string;
    project: string;
    source: string;
    date: string;
    snippet: string;
    message_index: number;
    estimated_tokens: number;
  }>;
  total: number;
}

function printJsonSearch({ results, totalConversations: total }: SearchResponse) {
  const output: SearchJsonOutput = {
    results: results.map((r) => ({
      id: r.conversation.id,
      title: r.conversation.title,
      project: r.conversation.workspacePath || r.conversation.projectName || '',
      source: r.conversation.source,
      date: r.conversation.createdAt || r.conversation.updatedAt || '',
      snippet: r.bestMatch.snippet.slice(0, 300),
      message_index: r.bestMatch.messageIndex,
      estimated_tokens:
        (r.conversation.totalInputTokens || 0) +
        (r.conversation.totalOutputTokens || 0) +
        (r.conversation.totalCacheCreationTokens || 0) +
        (r.conversation.totalCacheReadTokens || 0),
    })),
    total,
  };

  console.log(JSON.stringify(output, null, 2));
}

async function plainSearch(query: string, options: SearchOptions, response: SearchResponse) {
  const { formatConversationCount, formatMessageCount, formatRelativeTime, formatSourceLabel } = await import('../../utils/format');
  const { file: filePattern, model: modelFilter, source: sourceFilter } = options;
  const { results, totalConversations, totalMessages, searchTimeMs } = response;
  const filterParts: string[] = [];
  if (query) filterParts.push(`"${query}"`);
  if (filePattern) filterParts.push(`--file "${filePattern}"`);
  if (sourceFilter) filterParts.push(`--source ${sourceFilter}`);
  if (modelFilter) filterParts.push(`--model ${modelFilter}`);
  for (const key of ['project', 'from', 'to'] as const)
    if (options[key]) filterParts.push('--' + key + ' ' + options[key]);
  const searchLabel = filterParts.join(' ');

  console.log(`\nSearch: ${searchLabel}`);
  console.log(
    `${formatConversationCount(totalConversations)}${totalMessages > 0 ? `, ${formatMessageCount(totalMessages)}` : ''} (${searchTimeMs}ms)\n`
  );

  if (results.length === 0) {
    console.log('No results found.');
    return;
  }

  for (const r of results) {
    console.log(`${r.conversation.title}`);
    const sourceName = formatSourceLabel(r.conversation.source);
    console.log(`   ${sourceName}`);
    if (r.conversation.workspacePath) {
      console.log(`   ${r.conversation.workspacePath}`);
    }
    console.log(`   ${r.totalMatches} match(es) · ${formatRelativeTime(r.conversation.updatedAt)}`);

    // Center snippet around search term
    const snippetContent = r.bestMatch.snippet.replace(/\n/g, ' ').trim();
    const maxWidth = 100;
    let snippetText = snippetContent;
    if (snippetContent.length > maxWidth && query) {
      const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 0);
      const lowerSnippet = snippetContent.toLowerCase();

      // Try full phrase first, then individual terms
      let matchPos = lowerSnippet.indexOf(query.toLowerCase());
      if (matchPos === -1) {
        for (const term of terms) {
          const pos = lowerSnippet.indexOf(term);
          if (pos !== -1) {
            matchPos = pos;
            break;
          }
        }
      }

      if (matchPos !== -1 && matchPos > maxWidth / 2) {
        // Center around the match
        const start = Math.max(0, matchPos - Math.floor(maxWidth / 2));
        const end = Math.min(snippetContent.length, start + maxWidth - 2);
        const prefix = start > 0 ? '...' : '';
        const suffix = end < snippetContent.length ? '...' : '';
        snippetText = prefix + snippetContent.slice(start, end) + suffix;
      } else {
        snippetText = snippetContent.slice(0, maxWidth - 3) + '...';
      }
    } else if (snippetContent.length > maxWidth) {
      snippetText = snippetContent.slice(0, maxWidth - 3) + '...';
    }
    console.log(`   "${snippetText}"`);
    // Show adjacent context (e.g., assistant response after a user query)
    if (r.bestMatch.adjacentContext) {
      const prefix = r.bestMatch.adjacentContext.role === 'assistant' ? '→ Assistant' : '← You';
      let adjSnippet = r.bestMatch.adjacentContext.snippet;
      if (adjSnippet.length > maxWidth - prefix.length - 4) {
        adjSnippet = adjSnippet.slice(0, maxWidth - prefix.length - 7) + '...';
      }
      console.log(`   ${prefix}: ${adjSnippet}`);
    }
    console.log(`   ID: ${r.conversation.id}`);
    console.log('');
  }
}

export async function searchCommand(query: string, options: SearchOptions): Promise<void> {
  query = query.trim();
  if (!query && !options.file && !options.source && !options.model && !options.project && !options.from && !options.to) {
    console.error('Error: Please provide a search query, --file pattern, or filter options');
    process.exit(1);
  }
  if (!options.json && process.stdin.isTTY && process.stdout.isTTY)
    return (await import('./search-ui')).runSearch(query, options);
  const { response } = await findResults(query, options);
  if (options.json) return printJsonSearch(response);
  await plainSearch(query, options, response);
}
