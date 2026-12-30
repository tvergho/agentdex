#!/usr/bin/env node

// Global error handlers - must be set up FIRST to catch native crashes
// LanceDB uses native bindings that can crash without proper JS errors
process.on('uncaughtException', (error) => {
  console.error('[dex] Fatal error:', error.message || error);
  if (error.stack) {
    console.error(error.stack);
  }
  process.exit(1);
});

process.on('unhandledRejection', (reason, _promise) => {
  console.error('[dex] Unhandled promise rejection:', reason);
  process.exit(1);
});

// Handle SIGTERM/SIGINT gracefully
let isShuttingDown = false;
const gracefulShutdown = (signal: string) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.error(`\n[dex] Received ${signal}, shutting down...`);
  process.exit(0);
};
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

import { Command, Option } from 'commander';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const packageJson = require('../package.json') as { version: string };

const program = new Command()
  .name('dex')
  .description('Universal search for your coding agent conversations')
  .version(packageJson.version);

// Do not load native database bindings or the interactive UI for unrelated commands.
process.stdout.on('error', error => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

program.hook('preAction', (_, command) => {
  const opts = command.opts();
  for (const key of ['limit', 'offset', 'expand', 'before', 'after', 'period', 'maxTokens', 'port', 'days']) {
    const value = opts[key];
    if (value === undefined) continue;
    const min = ['offset', 'expand', 'before', 'after'].includes(key) ? 0 : 1;
    const max = key === 'port' ? 65535 : Number.MAX_SAFE_INTEGER;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max)
      command.error('error: --' + (key === 'maxTokens' ? 'max-tokens' : key) +
        (key === 'port' ? ' must be between 1 and 65535' : ' must be an integer >= ' + min));
  }
  for (const key of ['from', 'to']) {
    const value = opts[key];
    if (value !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString().slice(0, 10) !== value))
      command.error('error: --' + key + ' requires a valid date (YYYY-MM-DD)');
  }
  if (command.name() === 'show' && opts.expand === undefined &&
      ['before', 'after'].some(key => command.getOptionValueSource(key) === 'cli'))
    command.error('error: --before and --after require --expand');
  if (opts.from && opts.to && opts.from > opts.to) command.error('error: --from must not be later than --to');
});

if (process.env.DEX_PROFILE !== undefined) {
  if (!process.env.DEX_PROFILE || !(await import('node:path')).isAbsolute(process.env.DEX_PROFILE))
    program.error('dex: DEX_PROFILE must be an absolute directory');
  const { scoped } = await import('./cli/commands/scoped');
  scoped(program);
} else {
  program
    .command('sync')
    .description('Index conversations from all sources')
    .option('-f, --force', 'Force re-index all conversations')
    .action(async (options) => (await import('./cli/commands/sync')).syncCommand(options));

  program
    .command('search [query...]')
    .description('Full-text search across conversations')
    .option('-l, --limit <number>', 'Maximum number of results', '20')
    .option('-f, --file <pattern>', 'Filter by file path (e.g., auth.ts, src/components)')
    .option('-s, --source <source>', 'Filter by source (cursor, claude-code, codex, opencode)')
    .option('-m, --model <model>', 'Filter by model (opus, sonnet, gpt-4, etc.)')
    .option('-p, --project <path>', 'Filter by project/workspace path (substring match)')
    .option('--from <date>', 'Start date (YYYY-MM-DD)')
    .option('--to <date>', 'End date (YYYY-MM-DD)')
    .option('--offset <number>', 'Skip first N results (for pagination)')
    .option('-j, --json', 'Output as JSON (for MCP/agent use)')
    .action(async (queryParts: string[], options) => (await import('./cli/commands/search')).searchCommand(queryParts.join(' '), options));

  program
    .command('list')
    .description('Browse recent conversations')
    .option('-l, --limit <number>', 'Maximum number of conversations', '20')
    .option('-s, --source <source>', 'Filter by source (cursor, claude-code, codex, opencode)')
    .option('-p, --project <path>', 'Filter by project/workspace path (substring match)')
    .option('--from <date>', 'Start date (YYYY-MM-DD)')
    .option('--to <date>', 'End date (YYYY-MM-DD)')
    .option('--offset <number>', 'Skip first N results (for pagination)')
    .option('-j, --json', 'Output as JSON (for MCP/agent use)')
    .action(async (options) => (await import('./cli/commands/list')).listCommand(options));

  program
    .command('show <id...>')
    .description('View a conversation')
    .option('-j, --json', 'Output as JSON (for MCP/agent use)')
    .addOption(new Option('--format <format>', 'Content format').choices(['full', 'stripped', 'user_only', 'outline']).default('full'))
    .option('--expand <index>', 'Expand around a zero-based message index (use with --before/--after)')
    .option('--before <n>', 'Messages before expand point', '2')
    .option('--after <n>', 'Messages after expand point', '2')
    .option('--max-tokens <n>', 'Truncate if total tokens exceed this limit')
    .action(async (value, options) => (await import('./cli/commands/show')).showCommand(value, options));

  program
    .command('status')
    .description('Show indexed conversation and message counts')
    .action(async () => (await import('./cli/commands/status')).statusCommand());

  program
    .command('stats')
    .description('View usage analytics and statistics')
    .option('-p, --period <days>', 'Time period in days', '30')
    .option('-s, --summary', 'Print quick summary (non-interactive)')
    .option('-j, --json', 'Output as JSON (for MCP/agent use)')
    .action(async (options) => (await import('./cli/commands/stats')).statsCommand(options));

  program
    .command('export')
    .description('Export conversations as markdown files')
    .option('-o, --output <dir>', 'Output directory', './agentdex-export')
    .option('-p, --project <path>', 'Filter by project/workspace path')
    .option('-s, --source <source>', 'Filter by source (cursor, claude-code, codex, opencode)')
    .option('--from <date>', 'Start date (YYYY-MM-DD)')
    .option('--to <date>', 'End date (YYYY-MM-DD)')
    .option('--id <id>', 'Export a single conversation by ID')
    .action(async (options) => (await import('./cli/commands/export')).exportCommand(options));

  program
    .command('backup')
    .description('Export full database for backup/migration')
    .option('-o, --output <file>', 'Output file (default: dex-backup-TIMESTAMP.json)')
    .option('-p, --project <path>', 'Filter by project/workspace path')
    .option('-s, --source <source>', 'Filter by source (cursor, claude-code, codex, opencode)')
    .option('--from <date>', 'Start date (YYYY-MM-DD)')
    .option('--to <date>', 'End date (YYYY-MM-DD)')
    .action(async (options) => (await import('./cli/commands/backup')).backupCommand(options));

  program
    .command('import <file>')
    .description('Import conversations from a backup archive')
    .option('--dry-run', 'Preview what would be imported without writing')
    .option('--force', 'Overwrite existing conversations')
    .action(async (value, options) => (await import('./cli/commands/import')).importCommand(value, options));

  program
    .command('config')
    .description('Open settings')
    .action(async () => (await import('./cli/commands/config')).configCommand());

  program
    .command('chat [query...]')
    .description('Start an AI chat session with dex tools (requires OpenCode)')
    .option('-p, --print', 'Print mode: output response to stdout without TUI')
    .action(async (queryParts: string[], options: { print?: boolean }) =>
      (await import('./cli/commands/chat')).chatCommand({ query: queryParts.join(' '), print: options.print }));

  program
    .command('review [branch]')
    .description('Correlate git commits with chat conversations')
    .option('-b, --base <branch>', 'Base branch to compare against', 'main')
    .option('-l, --limit <number>', 'Maximum number of commits to analyze', '100')
    .option('-r, --repo <path>', 'Repository path (defaults to current directory)')
    .option('-j, --json', 'Output as JSON')
    .option('-e, --export <path>', 'Export review as markdown to directory')
    .action(async (value, options) => (await import('./cli/commands/review')).reviewCommand(value, options));

  program
    .command('reflect [project]')
    .description('Analyze conversations to generate CLAUDE.md files')
    .option('-d, --days <n>', 'Time window in days', '90')
    .option('-s, --source <source>', 'Filter by source (cursor, claude-code, codex, opencode)')
    .option('--dry-run', 'Preview output without writing files')
    .option('-o, --output <dir>', 'Custom output directory')
    .option('--json', 'Output as JSON')
    .option('--force', 'Regenerate from scratch (ignore existing CLAUDE.md)')
    .option('-m, --model <model>', 'Model ID (default: claude-opus-4-6)')
    .option('--no-prs', 'Skip GitHub PR review analysis')
    .action(async (value, options) => (await import('./cli/commands/reflect')).reflectCommand(value, options));

  program
    .command('review-web <exportPath>')
    .description('Start web server for existing review export')
    .option('-p, --port <number>', 'Port to run server on', '3456')
    .action(async (exportPath: string, options: { port?: string }) => {
      const fs = await import('fs');
      const path = await import('path');
      const dataPath = path.default.join(exportPath, 'data.json');

      if (!fs.default.existsSync(dataPath)) {
        console.error(`Error: ${dataPath} not found. Run 'dex review --export ${exportPath}' first.`);
        process.exit(1);
      }

      const data = JSON.parse(fs.default.readFileSync(dataPath, 'utf-8'));
      const { startReviewServer } = await import('./cli/commands/review-web/server.js');
      const { default: open } = await import('open');

      const port = parseInt(options.port || '3456', 10);
      const { port: actualPort } = await startReviewServer({ data, port });
      const url = `http://localhost:${actualPort}`;

      console.log(`\n🌐 Review server running at ${url}`);
      console.log('   Press Ctrl+C to stop\n');
      await open(url);
    });

  const billing = program
    .command('billing')
    .description('Manage Cursor billing data');

  billing
    .command('import <file>')
    .description('Import billing events from a Cursor CSV export')
    .option('--dry-run', 'Preview what would be imported without writing')
    .action(async (value, options) => (await import('./cli/commands/billing')).billingImportCommand(value, options));

  billing
    .command('stats')
    .description('Show billing data statistics')
    .action(async () => (await import('./cli/commands/billing')).billingStatsCommand());

  billing
    .command('sync')
    .description('Fetch and sync billing data directly from Cursor API')
    .option('--dry-run', 'Preview what would be synced without writing')
    .option('--days <number>', 'Number of days of history to fetch', '365')
    .action(async (options) => (await import('./cli/commands/billing')).billingSyncCommand(options));

  // MCP server command
  program
    .command('serve')
    .description('Start MCP server for agent integration (stdio transport)')
    .action(async () => {
      const { startMcpServer } = await import('./mcp/server');
      await startMcpServer();
    });

  // Internal command for getting counts (used by unified.tsx background checks)
  program
    .command('count', { hidden: true })
    .option('--messages', 'Count messages')
    .option('--conversations', 'Count conversations')
    .action(async (options: { messages?: boolean; conversations?: boolean }) => {
      const { connect } = await import('./db/index');
      const { conversationRepo, messageRepo } = await import('./db/repository');
      await connect();
      if (options.messages) {
        const count = await messageRepo.count();
        console.log(count);
      } else {
        // Default to conversation count
        const count = await conversationRepo.count();
        console.log(count);
      }
      process.exit(0);
    });

  // Default action when no subcommand is provided
  program.allowExcessArguments(false).action(async () => {
    await (await import('./cli/commands/unified')).unifiedCommand();
  });
}

try {
  await program.parseAsync();
} catch (error) {
  let message = error instanceof Error ? error.message : 'Command failed';
  if (error instanceof SyntaxError) message = 'Invalid JSON. Check the input and use double quotes for JSON keys.';
  if (error instanceof Error && 'issues' in error && Array.isArray(error.issues))
    message = error.issues.map(issue => [issue.path.join('.'), issue.message].filter(Boolean).join(': ')).join('\n');
  console.error('dex: ' + message);
  process.exitCode = 1;
}
