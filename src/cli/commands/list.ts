import { connect } from '../../db/index';
import { conversationRepo } from '../../db/repository';

export type ListQuery = NonNullable<Parameters<typeof conversationRepo.list>[0]>;

interface ListOptions {
  limit?: string;
  source?: string;
  project?: string;
  from?: string;
  to?: string;
  offset?: string;
  json?: boolean;
}

async function plainList(options: ListQuery): Promise<void> {
  const { formatRelativeTime, formatSourceInfo, formatMessageCount, formatTokenPair, formatLineCounts } = await import('../../utils/format');
  await connect();
  const { conversations } = await conversationRepo.list(options);

  console.log(`\nConversations (${conversations.length}):\n`);

  if (conversations.length === 0) {
    console.log('No conversations found.');
    if (!options.offset && !options.project && !options.source && !options.fromDate && !options.toDate)
      console.log('Run `dex sync` to index your conversations.');
    return;
  }

  for (const conv of conversations) {
    console.log(`${conv.title}`);
    const sourceInfo = formatSourceInfo(conv.source, conv.model);
    console.log(`   ${sourceInfo}`);
    if (conv.workspacePath) {
      console.log(`   ${conv.workspacePath}`);
    }
    const tokenStr = formatTokenPair(
      conv.totalInputTokens,
      conv.totalOutputTokens,
      conv.totalCacheCreationTokens,
      conv.totalCacheReadTokens
    );
    const lineCountStr = formatLineCounts(conv.totalLinesAdded, conv.totalLinesRemoved);
    const tokenInfo = tokenStr ? ` · ${tokenStr}` : '';
    const lineInfo = lineCountStr ? ` · ${lineCountStr}` : '';
    console.log(`   ${formatMessageCount(conv.messageCount)} · ${formatRelativeTime(conv.updatedAt)}${tokenInfo}${lineInfo}`);
    console.log(`   ID: ${conv.id}`);
    console.log('');
  }
}

// --- JSON Output for MCP/Agent Use ---

interface ListJsonOutput {
  conversations: Array<{
    id: string;
    title: string;
    project: string;
    source: string;
    date: string;
    message_count: number;
    estimated_tokens: number;
  }>;
  total: number;
}

async function printJsonList(options: ListQuery): Promise<void> {
  await connect();
  const { conversations, total } = await conversationRepo.list(options);

  const output: ListJsonOutput = {
    conversations: conversations.map((conv) => ({
      id: conv.id,
      title: conv.title,
      project: conv.workspacePath || conv.projectName || '',
      source: conv.source,
      date: conv.createdAt || conv.updatedAt || '',
      message_count: conv.messageCount,
      estimated_tokens:
        (conv.totalInputTokens || 0) +
        (conv.totalOutputTokens || 0) +
        (conv.totalCacheCreationTokens || 0) +
        (conv.totalCacheReadTokens || 0),
    })),
    total,
  };

  console.log(JSON.stringify(output, null, 2));
}

export async function listCommand(options: ListOptions): Promise<void> {
  const limit = parseInt(options.limit ?? '20', 10);
  const offset = parseInt(options.offset ?? '0', 10);

  const filters = { limit, offset, source: options.source, project: options.project,
    fromDate: options.from, toDate: options.to };
  if (options.json) return printJsonList(filters);
  if (!process.stdin.isTTY || !process.stdout.isTTY) return plainList(filters);
  return (await import('./list-ui')).runList(filters);
}
