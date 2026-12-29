# agentdex

**Local search engine for your AI coding conversations.**

[agentdex.sh](https://agentdex.sh)

agentdex indexes conversations from AI coding assistants (Cursor, Claude Code, Codex, OpenCode) into a local database with full-text search. Find that conversation where you debugged that tricky auth issue, correlate git commits to AI sessions, or analyze your coding patterns.

## Scoped search

Use a private profile to search selected projects, accounts and local chat exports. Both the CLI and the read-only MCP server use the same search, with filters applied before pagination. Hits include short excerpts and references to original turns.

```sh
export DEX_PROFILE="$HOME/.agentdex-demo"
dex init
# Add approved sources to profile.json as described in the guide.
dex sync --dry-run
dex sync
dex search '"cache invalidation"' --project demo
```

Run `dex serve` with the same profile to expose seven read-only MCP tools. Start with `conversations` to browse without keywords. Use `messages` for numbered ranges and native IDs, and `events` for opt-in Codex tool metadata. Use `search` to find original messages, `recent` to check the latest user direction across chats, and `context` to read the turns around a result. Existing clients can still pass `turn` and `radius` to `search`. Use `query` to filter, rank, check for missing replies and aggregate across chats. Scoped sync writes SQLite FTS5 snapshots. Existing scoped LanceDB snapshots support the six earlier tools until the next sync upgrades them. Keep a private copy before upgrading.

Scoped MCP now uses brief responses by default. Pass a session ID directly to `search`, or use `context` with `tail: 512` to read the end of a long turn. Use `view: "full"` for per-hit paths. See the [profile guide](docs/scoped-history.md) for configuration, supported formats, privacy limits and rollback. Web history requires local exports. Unset `DEX_PROFILE` to use the standard CLI described below.

## Features

- **Full-text search** across all your AI conversations
- **Scoped search** supports whole identifiers, partial names, alternative terms, chronological results and one hit per chat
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

## Supported Sources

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

## Quick Start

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

Run `dex` with no arguments to open the interactive home screen with tabs:
- **Search** - Full-text search
- **Recent** - Browse recent conversations
- **Stats** - Analytics overview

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

## MCP Server

agentdex exposes an MCP (Model Context Protocol) server for AI agent integration:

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

All data is stored locally in `~/.dex/`:

```
~/.dex/
├── lancedb/                  # Main database
└── config.json               # Provider credentials
```

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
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

Stop running sync jobs and old background workers before switching versions. Existing profiles remain searchable. New tables store text and metadata only. Standard unscoped indexes retain old model files and unused columns. Scoped profiles migrate on sync as described above. For a smaller index, build a separate fresh profile from the same approved sources, verify coverage, then switch the launcher. Keep the original if any source is unavailable. The hidden `embed` command and the `hybrid` search mode are retired. Standard `status` now reports counts. Scoped `status` retains its source checkpoints.

## License

MIT
