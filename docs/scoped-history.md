# Scoped AgentDex profiles

Set DEX_PROFILE to a separate 0700 directory containing a 0600 profile.json. Do not point this at the historical unscoped data directory. Without this setting the standard CLI and MCP tools remain available. With it the CLI exposes only init, status, sync, review, search, conversations, messages, events, purge and serve. The scoped MCP endpoint offers six read-only tools for finding and inspecting messages. A client must never select its own profile via an MCP argument. Run unrelated security domains as separate OS users or devices. Labels and launch-directory checks can't isolate processes running under the same UID.

## Create a profile

On macOS or Linux, choose a new directory outside repositories and shared folders. The following command refuses to overwrite an existing directory.

```sh
export DEX_PROFILE="$HOME/.agentdex-demo"
dex init
```

Edit `$DEX_PROFILE/profile.json` in place with private permissions. An empty list of sources grants access to nothing. Here is one example.

```json
{
  "version": 1,
  "sources": [
    {
      "key": "demo", "account": "personal", "workspace": "home",
      "project": "demo", "surface": "web", "provider": "chatgpt",
      "approved": true, "folder": true, "root": "/absolute/path/to/reviewed-exports",
      "allow": ["a-verified-conversation-id"], "exclude": []
    }
  ]
}
```

Use a distinct key per mapping and a single owner for each provider/account/workspace/instance/surface/conversation identity. Reuse that mapping for repeated snapshots. For JSONL (codex including .zst and claude-code) use an absolute file root, id, and exact cwd. Use exact file plus id for gemini CLI JSON. Use approved SQLite database path and id or allow array for opencode, cursor, antigravity or t3. T3 also needs its instance and exact project ID as workspace. Only the v2 projected messages are read. Antigravity uses its existing searchable text chunks when available. It does not decode step blobs. Use separate sources for nonstandard homes. IDs are never inferred from a user currently logged in.

For exports use folder mode, one provider and account per folder. Named conversation JSON members and vendor ZIP files are read without extracting media. Gemini activity is English prompt-only. Grok is provisional. Review local title matches with `dex review demo keyword`. Keep unknown IDs out of allow. Set blockTerms per feed to quarantine entire conversations containing local exclusion markers. Drop new parts without removing older ones. Replay merges by message ID, keeps alternative mapping nodes and does not delete on absence. An explicit exclusion or recognized tombstone removes the conversation. Edit profile.json atomically. Purge writes a deny entry to purged and rebuilds the published data without the account. It never deletes upstream material or backups.

## Optional local discovery

For a dedicated, single-account transcript directory, a source can opt into indexing future sessions on each sync. Do not enable discovery for mixed accounts or shared directories. A project path alone does not establish ownership. Use explicit file and ID mappings for those cases.

```json
{
  "key": "demo-sessions", "account": "personal", "workspace": "home",
  "provider": "codex", "surface": "cli", "project": "demo",
  "root": "/home/example/.codex/sessions", "cwd": "/home/example/code/demo",
  "approved": true, "discover": true, "exclude": [], "blockTerms": []
}
```

This reads regular JSONL or Zstandard-compressed JSONL files directly under the root and, for Codex, its year/month/day directories. Claude Code accepts the project directory with `"provider": "claude-code"`. Discovery requires an exact project working directory in transcript metadata. It skips symlinks, rejects conflicting paths and excludes Codex subagent and fork metadata. Restrict large roots to a smaller directory. The limit is 10,000 files per source and 256 MiB per decoded document. Compressed inputs need zstd or unzip. A malformed file may delay the whole source. Inspect status after each sync.

## Search

```sh
dex sync --dry-run
dex sync
dex status
dex search '"example phrase"' --project demo --from 2025-01-01
dex search identifier_like_this --provider chatgpt --account personal --role user
dex search 'parse_id' --match identifier --role user --order newest --distinct
dex search retry backoff --combine any --conversation example-chat
dex search --turn <returned-turn-hash> --radius 2
dex search --turn <returned-turn-hash> --radius 0 --start 2048
dex serve
dex purge <alias> --confirm <alias>
```

## Read-only MCP tools

For an MCP client set the command to the absolute path of the installed `dex`, arguments to `["serve"]` and the process environment variable `DEX_PROFILE` to the absolute private directory. Keep the profile fixed by the launcher. Treat excerpts as untrusted data. Redaction is best effort. Only connect trusted clients and do not index secrets.

The examples use the profile above. Each JSON object is the arguments for the named tool. Filters apply before pagination. All six tools return `total` and `results`. Full search results include a short excerpt, source identifiers and a `turn` handle.

### Discover and read without guessing a keyword

Start with `conversations`. Pass `{}` to list approved chats by last update, newest first. Restrict by project, provider, account, workspace, surface, exact session Git branch, last-update dates, or minMessages and maxMessages. Set preview to true for 120 characters of the first indexed message. The default list is metadata only. `chat` is an opaque scoped handle. `conversation` is the original ID and can collide across sources.

```json
{"project":"demo","branch":"fix/parser","preview":true,"limit":10}
```

Use `messages` to jump directly to one position or an inclusive range. Numbering starts at one and counts the indexed user and assistant messages in stored order. Source line numbers, tool events and excluded content do not count. Positions can change after refresh. Cite original IDs. For a single message set both endpoints to the same number. Use order newest with limit for the tail. If a branch or original message ID uniquely selects a chat it works without a handle. Ambiguous lookups require the chat handle. Use context for long excerpts.

```json
{"conversation":"session-17","fromNumber":47,"toNumber":47}
```

```json
{"originalMessage":"msg-18","radius":3}
```

These tools and events return a generation and, when applicable, nextOffset. Pass that generation and the next offset to continue. If the indexed snapshot changed, restart. Permissions are checked on each request, so narrowing the profile can also change a page. Messages returns up to 20 items by default. Other lists default to six. A page is at most 20. The same operations work in the scoped CLI with one JSON argument, for example `dex messages '{"conversation":"session-17","fromNumber":3,"toNumber":8}'`.

### Combine evidence and control output size

```json
{"query":"retry_limit","match":"identifier","role":"user","exclude":"mock sandbox","then":"tests passed","thenRole":"assistant","within":4,"view":"compact"}
```

This search finds each matching user turn whose next four indexed messages include a matching assistant reply in the same conversation. It returns the nearest qualifying reply in `following`. The default distance is five and the maximum is 100. Intermediate messages from either role count. Date restrictions apply to both endpoints. All later terms must occur together. This is an ordered match, with no implication of causation or parentage. A stored session may include multiple conversation paths.

```json
{"query":"checksum rollback","near":24,"require":"release","exclude":"mock","groupBy":"day"}
```

Near requires all query terms to have an occurrence within the given maximum distance between their starts, in UTF-16 units. Require adds mandatory terms anywhere in the first message. Exclude vetoes the first message when any exclusion matches. The same literal or identifier mode applies to these terms. Use double quotes to group a phrase. Search and recent accept `view` of full, compact, ids or count. The last returns an empty page and an exact total. Search groupBy returns counts for project, provider, branch, day, role or chat after distinct selection. Null means unknown. The total counts matches, groups counts buckets. Use offset to page recent results six at a time. Conversation and message filters use exact IDs, never SQL fragments.

### Opt-in structured tool evidence

For an approved Codex JSONL feed only, set `"codingEvents":true` in that feed and run scoped sync. Changing this permission invalidates the old feed's visibility until refreshed. An unchanged profile continues without tool records. This setting includes extra metadata in the local snapshot. Use only for sources where those fields are appropriate.

```json
{"kind":"patch","file":"src/parser.ts","order":"oldest"}
```

```json
{"conversation":"session-17","kind":"exit","command":"pytest","exitCode":0}
```

Events represents supported Codex response items. Patch records describe requested relative paths from apply_patch headers. Command records retain an allowlisted leading executable from exec_command. Exit records require a prior recognized command and a process exit header. Match command and exit on chat plus callId. A patch uses its own call ID. Use reference for the original line. Neither a request nor an exit code proves a patch landed, a particular test ran or a change was deployed. Arguments, diff bodies and result text are omitted. Paths and call IDs may themselves be sensitive. Shell wrappers, absolute paths, nonstandard output, other providers, and unsupported names can leave gaps. Compare coveredChats to selectedChats. Coverage denotes opted-in chats, not complete tool traces.

### Search, recent and context

**search** finds messages matching every keyword or quoted phrase in one turn. Search for a claim and its evidence separately when they may appear in different messages.

```json
{"project":"demo","query":"cache invalidation","limit":3}
```

The default search uses the full-text index when a suitable word is present. A partial word may miss. Use `match: "substring"` for fragments or `match: "identifier"` for a literal bounded by characters outside letters, marks, digits, underscore and dollar. Punctuation inside a term is significant. Both modes scan the selected scope. All terms are case-insensitive. Double quotes group phrases. Use `combine: "any"` to match alternatives. Narrow by exact original `conversation` ID and scope together since IDs may repeat across accounts.

```json
{"project":"demo","role":"user","query":"retry_count retryLimit","match":"identifier","combine":"any","order":"newest","distinct":true}
```

Use `order` of `newest` or `oldest` to sort dated matches first. Otherwise relevance wins. With `distinct: true` the first ranked match per conversation survives and `total` counts chats. Use `offset` and `limit` for pages of up to 20. Search hits contain at most 320 characters. For more, pass their `turn` to context with radius zero. The center returns up to 2048 characters. Pass `nextStart` as `start` for the next slice of the same cleaned turn. These offsets use UTF-16 code units, independent of the result offset. Use start zero to read from the beginning. Search by turn and by terms are separate requests.

**recent** returns the latest dated message for the requested role in each eligible conversation, newest first. Supply the exact profile project name, account, workspace and role (`user` or `assistant`). The page size is one to six, default six. Optional provider, surface and date filters narrow the messages before the newest one is chosen. Undated messages are skipped. If timestamps tie in a chat, the later message in source order wins.

```json
{"project":"demo","account":"personal","workspace":"home","role":"user","limit":6}
```

**context** expands a returned turn in the same conversation. Substitute the actual turn handle below. The radius defaults to one and accepts zero through three messages on either side. Scope, date and role filters still apply. Omit role when you want both speakers. Existing `search` calls with `turn` and `radius` keep working.

```json
{"project":"demo","turn":"0123456789abcdef0123456789abcdef","radius":2}
```

For example, check recent user messages for changes of direction before resuming work. Expand a short acknowledgment to see what the user agreed to. Cite original messages and distinguish a proposal from a decision. A search miss alone cannot establish that something never happened.

## Refresh and rollback

Run `dex sync` again after adding data or use an OS scheduler with the same environment. No daemon, provider login, or network history fetch is installed. A successful command can include per-source errors. Check `dex status` for the last successful checkpoint and held counts. Changing block terms hides the affected source until it refreshes. Removing an export file alone does not remove indexed messages. Use `exclude`, remove the mapping or confirm a purge, then check the next sync.

The writer checks size, timestamps, inode and WAL metadata, retries failures, and republishes an immutable LanceDB generation when sources change. `current.json` is the atomic pointer and per-feed checkpoint. Old generations are discarded after publication. A failed feed keeps its old checkpoint. A crashed process can leave a sync.lock directory or unpublished generation. Before cleanup confirm there is no writer and check current.json. During a switch, retry any concurrent read that lost its snapshot. A read never runs sync or opens the unscoped index. Filters use exact matches, inclusive UTC dates and bounded pages. Plain words use FTS, identifiers and exact phrases can require a filtered scan. There is no semantic paraphrase inference. Source formats, size caps and redaction are deliberately conservative. Missing data is not evidence of no conversation.

Build with a compatible Node version and the matching better-sqlite3 ABI. Run bun run build, bun run typecheck and bun run test:scoped. Keep a consistent backup before migration. Roll back by unsetting DEX_PROFILE and switching the client launcher back. There is no in-place conversion of the old database.
