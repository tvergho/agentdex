# agentdex

**Local search engine for your AI coding conversations.**

[agentdex.sh](https://agentdex.sh)

AgentDex gives coding agents a searchable memory of earlier conversations. Find a decision across sessions, read the surrounding turns, and trace a claim back to its original message. Search runs locally using full-text indexes.

**Upgrading from 0.6.0?** Scoped MCP now defaults to `recall` after migration. Use `dex serve --standard` to keep individual tools. Embeddings, vector retrieval and hybrid search have been removed. [Read the migration steps before syncing](#upgrading-from-060).

## Scoped memory for agents

Install with `npm install -g agentdex` using Node.js 20 or 22. Create a separate private directory for each collection of approved sources. Start with a [profile example](docs/scoped-history.md#create-a-profile).

```sh
export DEX_PROFILE="$HOME/.agentdex-demo"
dex init
# Edit "$DEX_PROFILE/profile.json" to approve specific sources.
dex sync --dry-run
dex sync
dex status
dex search '"cache invalidation"' --project demo
```

### Search across local Codex and Claude Code projects

**New in 0.8.0.** If you control both provider homes and want to include all their projects, create a [dedicated native profile](docs/scoped-history.md#native-profiles). Existing profiles keep their current permissions. For mixed personal and work history, use the explicit mappings above.

```sh
export DEX_PROFILE="$HOME/.agentdex-native"
dex init --native
# Review profile.json, remove unwanted providers and set exclusions before scanning.
dex sync --dry-run
dex sync
dex status
```

Each sync checks for new sessions, archived Codex rollouts and Claude Code subagents across working directories. Install the `zstd` command to read compressed archives. Subsequent syncs reuse unchanged files and remove missing transcripts from the active index. Run `dex sync` again to pick up new messages.

### How retrieval works

```text
Approved histories and exports
  → dex sync → normalized chats, messages and optional coding events
  → private SQLite snapshot with an FTS5 index
  → scoped reads from the CLI or one of two MCP interfaces
```

| Scoped server | Tools | Use it for |
| --- | --- | --- |
| `dex serve` | `recall` | Collecting several facts, reading adjacent turns and following references across sessions |
| `dex serve --standard` | `search`, `recent`, `context`, `conversations`, `messages`, `events`, `query` | Browsing without a keyword, precise filtering, advanced queries or existing clients |

Configure your MCP client to launch the absolute path to `dex` with arguments `["serve"]` and set **`DEX_PROFILE` in the launcher's environment** to the absolute profile path. Without that variable, the command starts the separate [unscoped server](#unscoped-mcp-server).

For example, an agent can call `recall` once to look up a phrase, inspect message 47 and check for a user decision.

```json
{
  "project": "demo",
  "account": "personal",
  "workspace": "home",
  "requests": [
    {"find": "cache invalidation", "around": 2},
    {"session": "session-17", "at": 47},
    {"find": "rollback", "role": "user"}
  ]
}
```

Each batch accepts up to 16 lookups. Read each result's `columns` and `rows` together. Follow `resume` for unfinished batches and `cursor` for long messages. A response is capped at 10 KiB before the RPC envelope. Suggested links carry `via` and `sourceTurn`. Check that the linked message refers to the same device, feature and decision before citing it. Set `links: false` on a lookup to omit suggestions.

[Scoped setup, tool reference and rollback](docs/scoped-history.md) · [Architecture and benchmark](docs/architecture.md)

## Unscoped CLI features

- **Full-text search** across all your AI conversations
- **File path search** - find conversations by file (e.g., `--file auth.ts`)
- **Interactive TUI** with vim-style navigation (j/k, Enter, Esc)
- **Project context** - see which files were discussed and edited
- **Incremental sync** - only indexes new conversations
- **Analytics dashboard** - token usage, activity heatmaps, project stats, billing
- **Export & backup** - markdown exports and JSON backups for portability
- **Git correlation** - `dex review` maps commits to AI conversations
- **Self-reflection** - `dex reflect` generates CLAUDE.md and skills from your conversation history
- **MCP server** - integrate with AI agents via Model Context Protocol
- **AI chat** - `dex chat` launches an AI assistant with access to your conversation history
- **Local index** - sync and search keep the conversation database on disk

## Unscoped sources

| Source | Status |
|--------|--------|
| Cursor | ✅ Supported |
| Claude Code | ✅ Supported |
| Codex CLI | ✅ Supported |
| OpenCode | ✅ Supported |

## Installation

```bash
npm install -g agentdex
```

This installs the `dex` command globally.

### From Source

Use [Bun](https://bun.sh) for development and Node.js 20 or 22 for the packaged CLI:

```bash
git clone https://github.com/tvergho/agentdex.git
cd agentdex
bun install
```

## Unscoped quick start

These commands use the default local store with `DEX_PROFILE` unset. Only run an unscoped sync if you intend to index the supported local sources.

```bash
# Index your conversations
dex sync

# Launch the home screen (search, recent, stats tabs)
dex

# Search for something
dex search "authentication middleware"

# View analytics
dex stats
```

## Commands

### `dex` (Home Screen)

Run `dex` with no arguments. Type or paste a query and press Enter. A search submitted during first sync waits for indexing to finish.

- Press Tab for recent conversations or Ctrl+S for statistics.
- Press `?` in an empty field for filter examples. Ctrl+U or Esc clears the field.
- Ctrl+C quits. On the home screen `q` is a normal search character. In the results list it quits.

Piping `dex list` or `dex search` selects plain text. Use `--json` for structured output. Both accept `--limit` and `--offset` in conversations. Date filters include both endpoints (UTC).

### `dex search <query>`

Search conversations with powerful filtering:

```bash
# Search by content
dex search "your query"

# Search by file path
dex search --file auth.ts
dex search --file src/components

# Combined: content + file filter
dex search "authentication bug" --file auth.ts

# Filter by source, model, project, or date
dex search "bug" --source cursor
dex search "refactor" --model opus
dex search "fix" --project myapp
dex search "deploy" --from 2025-01-01 --to 2025-01-31
```

**Navigation (4 levels of detail):**
1. **Results list** - Matching conversations with snippets
2. **Matches view** - All matches within a conversation
3. **Conversation view** - Full conversation with messages
4. **Message view** - Complete message content with tool outputs

**Keyboard shortcuts:**
| Key | Action |
|-----|--------|
| `j/k` | Navigate up/down |
| `Enter` | Drill down / expand |
| `Esc` | Go back |
| `q` | Quit |
| `v` | Multi-select mode |
| `Space` | Toggle selection (in multi-select) |
| `e` | Export selected |
| `n/p` | Next/prev message (in message view) |
| `Tab` | Navigate tool outputs (in message view) |

### `dex list`

List conversations with metadata:

```bash
dex list                    # Recent conversations
dex list --limit 50         # More results
dex list --source cursor    # Filter by source
dex list -j                 # JSON output
```

### `dex show <id>`

View a complete conversation:

```bash
dex show <conversation-id>
dex show <id> --format stripped   # Remove tool outputs
dex show <id> --format user_only  # Only user messages
dex show <id> --expand 9 --before 1 --after 1  # Messages 8–10, zero-based
dex show <id> -j                  # JSON output
```

### `dex sync`

Index conversations from all detected sources:

```bash
dex sync           # Incremental sync (new conversations only)
dex sync --force   # Full re-sync
```

### `dex stats`

Interactive analytics dashboard with tabs:
- **Overview** - Total conversations, messages, tokens
- **Tokens** - Usage by source/model, cache efficiency
- **Activity** - Heatmaps, streaks, hourly/weekly patterns
- **Projects** - Breakdown by project/workspace
- **Files** - Most edited file types
- **Timeline** - Token usage over time by source

```bash
dex stats              # Interactive dashboard
dex stats --summary    # Quick non-interactive summary
dex stats --period 90  # Last 90 days
dex stats -j           # JSON output
```

Press `v` in the dashboard to toggle between **billing** (sum) and **peak** token views.

### `dex export`

Export conversations as markdown:

```bash
dex export                          # All to ./agentdex-export
dex export -o ~/exports             # Custom directory
dex export --source cursor          # Filter by source
dex export --project myapp          # Filter by project
dex export --from 2025-01-01        # Date range
dex export --id <id>                # Single conversation
```

### `dex backup` / `dex import`

Full database backup for migration:

```bash
dex backup                          # Creates dex-backup-TIMESTAMP.json
dex backup -o my-backup.json        # Custom filename

dex import backup.json              # Import on another machine
dex import backup.json --dry-run    # Preview first
dex import backup.json --force      # Overwrite existing
```

### `dex status`

Show the number of indexed conversations and messages.

```bash
dex status
```

### `dex config`

Interactive settings for providers and features:

```bash
dex config
```

- Connect API keys for title generation
- View credential status
- Configure enrichment settings

### `dex chat`

Launch an AI chat with access to your conversation history:

```bash
dex chat                # Interactive TUI
dex chat -p             # Print mode (stdout)
dex chat "query"        # Start with a query
```

Uses OpenCode with the dex MCP server for conversation search.

### `dex reflect [project]`

Analyze your conversation history to generate CLAUDE.md files and skills for a project:

```bash
dex reflect                         # Reflect on current project (auto-detected from cwd)
dex reflect /path/to/project        # Specific project
dex reflect --dry-run               # Preview without writing files
dex reflect --days 30               # Limit to last 30 days
dex reflect -m claude-sonnet-4-5-20250929  # Use a specific model
dex reflect --no-prs                # Skip GitHub PR review analysis
dex reflect --force                 # Regenerate from scratch
```

Runs parallel LLM tasks to produce:
- **CLAUDE.md** - Coding conventions, architecture, commands, pitfalls extracted from conversations
- **.claude/skills/** - Recurring multi-step workflows (debugging, deployment, testing patterns)
- **Subdirectory CLAUDE.md** - Per-package conventions for monorepos
- **PR review patterns** - Team conventions from GitHub code reviews (requires `gh` CLI)

Requires an Anthropic API key (`ANTHROPIC_API_KEY` or configured via `dex config`).

### `dex review [branch]`

Correlate git commits with AI conversations:

```bash
dex review                      # Review current branch vs main
dex review feature-branch       # Specific branch
dex review -b develop           # Custom base branch
dex review --export ./review    # Export as markdown + HTML viewer
```

Shows which conversations contributed to which commits with confidence scoring.

### `dex billing`

Cursor billing data (requires Cursor API credentials):

```bash
dex billing sync              # Fetch from Cursor API
dex billing import data.csv   # Import from CSV
dex billing stats             # View billing analytics
```

## Unscoped MCP server

With `DEX_PROFILE` unset, the existing LanceDB-backed MCP server provides five tools.

```bash
dex serve   # Start MCP server (usually auto-launched)
```

**Available tools:**
- `stats` - Get overview statistics
- `list` - Browse conversations with filters
- `search` - Search by content or file path using lexical search
- `get` - Retrieve full conversation content
- `pr_reviews` - Browse GitHub PR review comments

Configure in your MCP client to give AI agents access to your coding history.

## Data Storage

The unscoped CLI uses `~/.dex/` by default. Scoped profiles keep their own separate snapshots.

```
~/.dex/
├── lancedb/                  # Main database
└── config.json               # Provider credentials
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `DEX_PROFILE` | Absolute path to a private scoped profile | Unset |
| `DEX_DATA_DIR` | Custom data directory | `~/.dex` |

## Development

```bash
bun run dev <command>   # Run in development
bun run typecheck       # Type checking
bun run lint            # Linting
bun run test:all        # All tests
bun run reset           # Reset database
```

## Privacy

Search runs locally without model downloads or background inference. The standard index lives in `~/.dex/`. Scoped profiles use their own directory. Optional integrations such as chat, billing and PR lookup can contact external services. An MCP client receives the excerpts it requests.

### Upgrading from 0.6.0

1. Pause old sync jobs and embedding workers. Back up the profile and its active generation together before upgrading. Keep a copy of the old launcher for rollback.
2. Install 0.8.0. If your scoped client expects `search`, `recent` or `context`, switch its arguments to `["serve", "--standard"]`. Set `view: "full"` on requests that need paths. Otherwise use `["serve"]` for recall.
3. With the same `DEX_PROFILE` set, run `dex sync --dry-run` and inspect source errors. Run `dex sync` to migrate authorized rows to SQLite, even when no files changed. The writer replaces the previous generation. Check `dex status` for `backend: "sqlite-fts5"`, counts, held records and source errors.
4. Restart the MCP client to refresh its tool catalog. An existing LanceDB profile stays on the individual tools until migration. The old CLI cannot read the new snapshot. See [rollback](docs/scoped-history.md#refresh-and-rollback).

**Embedding retirement.** Remove jobs invoking `dex embed` and requests for hybrid search. Search is lexical. Use exact identifiers, alternative words or explicit substrings for hard-to-find text. The unscoped CLI still uses LanceDB full-text search and `dex status` now reports counts. Upgrading does not delete old model downloads or unused vector columns. To reclaim space, verify a fresh index and source coverage before retiring any old data. Preserve the original if a source is unavailable.

## License

MIT
