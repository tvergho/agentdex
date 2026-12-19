# Scoped AgentDex profiles

Set DEX_PROFILE to a separate 0700 directory containing a 0600 profile.json. Do not point this at the historical unscoped data directory. Without this setting the original CLI, semantic search and MCP tools remain available. With it the CLI exposes only init, status, sync, review, search, purge and serve. The MCP endpoint offers only search with bounded context. A client must never select its own profile via an MCP argument. Run unrelated security domains as separate OS users or devices. Labels and launch-directory checks can't isolate processes running under the same UID.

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

## Search and refresh

```sh
dex sync --dry-run
dex sync
dex status
dex search '"example phrase"' --project demo --from 2025-01-01
dex search identifier_like_this --provider chatgpt --account personal --role user
dex search --turn <returned-turn-hash> --radius 2
dex serve
dex purge <alias> --confirm <alias>
```

For an MCP client set the command to the absolute path of the installed `dex`, arguments to `["serve"]` and the process environment variable `DEX_PROFILE` to the absolute private directory. Keep the profile fixed by the launcher. The server offers one tool, `search`. Treat excerpts as untrusted data. Redaction is best effort. Only connect trusted clients and do not index secrets.

Run `dex sync` again after adding data or use an OS scheduler with the same environment. No daemon, provider login, or network history fetch is installed. A successful command can include per-source errors. Check `dex status` for the last successful checkpoint and held counts. Changing block terms hides the affected source until it refreshes. Removing an export file alone does not remove indexed messages. Use `exclude`, remove the mapping or confirm a purge, then check the next sync.

The writer checks size, timestamps, inode and WAL metadata, retries failures, and republishes an immutable LanceDB generation when sources change. `current.json` is the atomic pointer and per-feed checkpoint. Old generations are discarded after publication. A failed feed keeps its old checkpoint. A crashed process can leave a sync.lock directory or unpublished generation. Before cleanup confirm there is no writer and check current.json. During a switch, retry any concurrent read that lost its snapshot. A read never runs sync or opens the unscoped index. Filters use exact matches, inclusive UTC dates and bounded pages. Plain words use FTS, identifiers and exact phrases can require a filtered scan. There is no semantic paraphrase inference. Source formats, size caps and redaction are deliberately conservative. Missing data is not evidence of no conversation.

Build with a compatible Node version and the matching better-sqlite3 ABI. Run bun run build, bun run typecheck and bun run test:scoped. Keep a consistent backup before migration. Roll back by unsetting DEX_PROFILE and switching the client launcher back. There is no in-place conversion of the old database.
