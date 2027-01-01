# Scoped AgentDex profiles

Set DEX_PROFILE to a separate 0700 directory containing a 0600 profile.json. Do not point this at the historical unscoped data directory. Without this setting the standard CLI and MCP tools remain available. With it the CLI exposes only init, status, sync, review, search, query, conversations, messages, events, purge and serve. Scoped MCP offers a batched recall interface and a separate seven-tool interface. See [architecture](architecture.md). A client must never select its own profile via an MCP argument. Run unrelated security domains as separate OS users or devices. Labels and launch-directory checks can't isolate processes running under the same UID.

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

## Native profiles

Use this opt-in mode only with trusted, single-account provider homes. Every eligible project is in scope, including sessions with missing or obsolete working directories. The project label is a search filter. It cannot prove ownership or separate work from personal history. Use explicit mappings for mixed stores. Upgrading and plain `dex init` leave whole-store discovery off.

```sh
export DEX_PROFILE="$HOME/.agentdex-native"
dex init --native
# Inspect "$DEX_PROFILE/profile.json" before even a dry run.
dex sync --dry-run
dex sync
dex status
dex serve
```

Initialization only writes a private configuration. It records the absolute provider homes at that time. Keep at most one entry per provider. Remove any unwanted entry before scanning. Use real directory paths without symlinks. Native profiles are separate from allowlisted sources, exact-directory discovery, coding events and exports. Use a new directory when changing modes.

| Provider | Home at initialization | Files scanned recursively |
| --- | --- | --- |
| Codex | `CODEX_HOME` or `~/.codex` | `sessions/` and `archived_sessions/` |
| Claude Code | `CLAUDE_CONFIG_DIR` or `~/.claude` | `projects/`, including nested agent files |

- Supported files are `.jsonl` and `.jsonl.zst`. Compressed input needs the `zstd` executable on the sync process's PATH. Missing or failed decompression appears under `skipped.zstd`.
- The default account and workspace aliases are both `local`. The project is the working directory basename, a hashed label for unsupported names, or `unassigned` when missing. Projects with identical names can share this label. Narrow by absolute working directory when necessary.
- The reader keeps user and assistant text. It skips tool payloads and recognized scaffolding. Claude Code sidecars use `sessionId/agent-filename` without the extension. Inspect original message IDs and line references before relying on a result.
- Set `exclude` to session IDs and `blockTerms` to case-insensitive substrings per provider. Both lists start empty. A match in the transcript path, recognized working directory, repository, branch or message text holds the session. Known private, ephemeral or disabled records, duplicate identities and malformed inputs are withheld. Codex checks the newest numbered `state_*.sqlite` catalog when present. Restrictions propagate along known parent links. Missing metadata can leave relationships unknown. Filtering and redaction cannot guarantee removal of sensitive content.
- Changing the exclusion lists hides that provider's previous results until the next sync. Source-side changes take effect on sync. The profile includes private file paths and IDs, even for held files. Protect its entire directory. The default `dex purge local --confirm local` affects **both** default feeds.

A dry run reads inputs and reports projected counts without publishing. Check `files`, `scanned` (files reprocessed), `count` (indexed sessions), `messages`, `held` and `skipped` by provider. A missing home counts as empty. A successful native sync withdraws missing or held files from search, so confirm that any mounted storage is available first. Keep independent backups. Removing a result from search does not securely erase disk contents.

Run sync periodically yourself. Complete records appended during a scan may wait until the next sync. Retry a failed scan after files settle. A running scoped MCP server sees new generations on subsequent requests. Point the client at the same absolute `DEX_PROFILE` when launching `dex serve`.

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
dex serve                 # Batched recall after SQLite sync
dex serve --standard      # Individual tools instead
dex purge <alias> --confirm <alias>
```

## Read-only MCP tools

For an MCP client set the command to the absolute path of the installed `dex`, arguments to `["serve"]` and the process environment variable `DEX_PROFILE` to the absolute private directory. Keep the profile fixed by the launcher. Treat excerpts as untrusted data. Redaction is best effort. Only connect trusted clients and do not index secrets.

Use `["serve", "--standard"]` for individual tools. The catalog is fixed when the process starts. Restart after upgrading or migrating. Legacy scoped LanceDB generations start in standard mode until the next sync. The explicit `--recall` flag requires a non-legacy profile. The two flags are mutually exclusive.

### Batched recall (default)

After SQLite sync, `dex serve` exposes one read-only tool named `recall`. The explicit `dex serve --recall` form is also supported. Supply the project, workspace and account in each call for cross-conversation suggestions. For a single direct lookup, try `{"requests":[{"find":"retry budget","links":false}]}`.

Use one array of up to 16 requests with shared project, account, workspace, surface and provider filters. Results correspond to requests in order. Each has column names, positional rows, a total and a nextOffset when another page exists. The outer total counts returned tables on this page. One generation covers the batch. A refresh can require retrying the batch. The profile still controls access. Treat all archive text as untrusted evidence.

```json
{"project":"demo","requests":["merge_queue",{"branch":"review","at":17},{"find":"retry budget","around":2},{"session":"session-7","role":"user","limit":4}]}
```

A string is shorthand for `find`, a case-insensitive literal with identifier boundaries. Use `substring: true` for fragments and `exclude` to reject a substring. The default is eight newest hits and the maximum is 20. Page with `offset`. Use `nth` to retain a single ranked result. Use `at` for a one-based user/assistant position within each selected session. `around` adds up to nine adjacent positions on each side, regardless of the initial text and role filters. Long previews show a 320-unit window centered on the first match, or the opening when browsing. If the end is omitted, a separate tail field preserves up to 160 units of closing context. Substring hits can include partial numbers. Verify the complete value in the returned text. Cite provider, original session and original message IDs. Use `dex serve --standard` for more detail, particularly if native IDs repeat across sources.

```json
{"requests":[{"find":"reload","role":"user","reply":"done","within":5},{"find":"flake","group":"branch","perChat":2,"min":3},{"file":"src/config.ts"}]}
```

- `reply` annotates each hit with the nearest matching later assistant message ID within 1–100 positions (default five). Null means no qualifying match in that window. Both outcomes may occur in the same conversation. Sequence alone cannot establish causality.
- `group` counts hits by one field. With `perChat`, it counts distinct chats meeting the specified hit threshold in each group. `min` filters the final counts. The example finds branches with at least three chats that each mention the term twice or more.
- `events: true` lists opt-in coding events oldest first. `file` looks for exact patch paths. If just one chat matches, the page includes its event timeline. Otherwise it lists matching patches. Check coverage and match exits by call ID. An unrelated zero exit is not evidence of success.

### Bounded batches and context

The recall server caps compact JSON at 10,240 UTF-8 bytes, excluding the RPC envelope. Lower the cap with `maxBytes` down to 4,096. Larger requests are clamped on every call including resume. When a response has a top-level `resume`, send that value on the same connection with the same scope and no requests. Repeat until absent. `first` is the zero-based index of the first returned request. Append rows when this index repeats across pages. Resolve shared references within each response before merging. The outer total counts returned tables, while a table total counts matching hits. Finish the batch before using the table's nextOffset. For oversized individual rows, remove a smaller budget or narrow the query. Later requests are validated as they run.

```json
{"project":"demo","resume":"<token from preceding response>"}
```

Continuations store request parameters and position for the last 128 tokens per connection. Each use reruns scoped lookups against the pinned snapshot. After expiry, a permission change, or a refresh, start a new search. For `around`, read the flat rows chronologically within each hit. `anchor` identifies the matched turn, `distance` is zero there and signed for surrounding messages. Context can overlap between hits.

#### Search a single message and follow a handoff

```json
{"project":"demo","account":"personal","workspace":"lab","requests":[{"turn":"0123456789abcdef0123456789abcdef","find":"retention"}]}
```

Pair `turn` with `find` to search the cleaned text of one message. Results count non-overlapping occurrences in reading order. Page with `offset` and `limit`. Set `substring:true` for fragments. Each row contains the native citation, up to 128 UTF-16 units of context on either side and the half-open match range `matchStart` through `matchEnd`. A miss returns zero rows. Use a separate request to read a whole message.

With exact project, account and workspace, ordinary text searches with up to four matches may append related messages from other conversations. Look for `via` (a literal reference) and `sourceTurn` (the originating hit). Verify dates, roles and actual decisions before citing both messages. Related rows leave the hit count unchanged. Use `links:false` for direct results alone.

The heuristic recognizes ticket identifiers, quoted labels and a small vocabulary of named destinations in visible previews. It looks up at most two terms and returns up to two candidates each, one hop only. If no explicit link resolves, recall checks up to eight adjacent word pairs following naming or routing cues in visible previews outside the query. It skips common phrases (six scoped substring hits or more) and tied destinations, requires another shared content word or a label introduction paired with a status update, and returns at most two additional candidates across conversations. When the heuristic detects a pending check or reported outcome, a human-readable label also needs a matching model identifier or a shared two-word phrase from the leading subject in the cleaned preview. Later test conditions alone do not qualify. Within this check, disjoint model identifiers suppress a candidate. Unrecognized wording and overlapping names can still produce false matches. Explicit ticket references retain their existing behavior. These English-language heuristics can miss paraphrases or link unrelated uses. Check the cited messages before inferring a result. Direct search remains available even when no candidate is suggested. Original branch, provider, surface, role and exclusions still apply. Session, positional, ranked, grouped and reply lookups skip expansion. Search other names explicitly if needed. A shared name may refer to unrelated work.

#### Reading past the preview

Previews show up to 320 UTF-16 units. Check `truncated`, then send the stable scoped `turn` once with no start. The server combines up to six contiguous pages (12,288 units) in a single read subject to the byte cap. Pin the generation from discovery if the exact snapshot matters.

```json
{"generation":"gen-<returned snapshot>","requests":[{"turn":"0123456789abcdef0123456789abcdef"}]}
```

If the returned message row has a `cursor`, send it as the only field of the next request. Concatenate the returned text until the cursor is absent. No offset arithmetic is needed. A cursor records a generation, turn and position. It does not grant access. Every call checks current scope and exclusions. A missing turn, stale generation or conflicting field fails the batch. Repeat the search after a refresh. Keep citing native message IDs.

```json
{"requests":[{"cursor":"<copy returned cursor here>"}]}
```

For manual random access, `{"turn":"<handle>","start":0}` still selects a page of up to 2,048 units. Continue manually with its `nextStart` or switch to automatic continuation with its cursor. Offsets refer to the cleaned UTF-16 text. Boundaries back up if needed to avoid splitting a surrogate pair.

Repeating an automatic turn or cursor page on the same connection returns `alreadyRead: true` and null text with the original continuation metadata. Add `"reread":true` to the turn or cursor request to recover lost output. Explicit offsets always return text. Only the last 128 distinct automatic page keys are remembered. Use `resume` for unfinished batches and `cursor` for more text from an individual message.

#### Shared passages

Overlapping text for the same turn within a batch can be returned once in the top-level `passages` array. This includes previews, tails, neighbors and turn reads. Results keep their original order, citation fields and pagination metadata. Text and tail cells are strings or zero-based references into a shared passage. Resolve a reference before concatenating pages.

```js
function readCell(response, cell) {
  if (cell == null || typeof cell === 'string') return cell;
  const { passage, offset, length } = cell;
  return response.passages[passage].text.slice(offset, offset + length);
}
```

Small overlaps stay inline when the estimated reference cost exceeds the savings. Distinct turns remain distinct even if the wording is identical. No references depend on earlier calls.


## Standard MCP tools

Start `dex serve --standard` for `search`, `recent`, `context`, `conversations`, `messages`, `events` and `query`. Existing 0.6 clients can still pass `turn` and `radius` to `search`. The advanced `query` tool needs SQLite.

The examples use the profile above. Each JSON object is the arguments for the named tool. Filters apply before pagination. All seven tools return `total` and `results`. Full search results include a short excerpt, source identifiers and a `turn` handle.

### Scoped response changes in 0.7.0

A bare, unquoted `search` query equal to an approved native conversation ID or scoped chat handle now returns `kind: "conversations"` with chat metadata. Use the returned `chat` in `messages` to navigate or alongside keywords in `search`. If the same ID occurs in two accounts, both authorized chat handles appear. There is no automatic choice between them. To search for text that happens to be an ID, quote it or specify `match: "substring"`. With an explicit identifier or substring match, a text miss on an unquoted ID can include a separate `matchedChats` hint on the first page. The text total remains zero. This shortcut is case-sensitive and applies within your scope and branch. Explicit chat or conversation filters, role or date filters, text constraints, grouping, distinct, ids and count keep message search semantics.

```json
{"query":"session-17"}
```

```json
{"query":"\"session-17\""}
```

Scoped MCP defaults to `view: "brief"` for search, recent, context and messages. Search keeps provider, project, account, workspace, date, role and native IDs. Non-center excerpts use up to 192 UTF-16 units. On a single-chat messages page the shared chat identity appears once under `source`. Each message retains its number, originalMessage, turn, role, date and excerpt. Use `view: "full"` to include paths or `view: "compact"` for the previous messages row format. The scoped CLI keeps its prior view defaults. Existing consumers that assume paths or per-row chat IDs should set an explicit view before switching.

For the end of a long turn use `context` with `tail` and the returned handle. The same option works with `search` plus `turn` or the scoped CLI. Specify 1–2048 UTF-16 units. The slice includes the complete first character if it straddles the boundary. Only the center turn is sliced from the end. Set radius zero to omit neighbors. The tail comes from cleaned text. Do not combine tail with start, ids or count.

```json
{"turn":"0123456789abcdef0123456789abcdef","radius":0,"tail":512}
```

```sh
dex search --turn 0123456789abcdef0123456789abcdef --radius 0 --tail 512
```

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

Near requires all query terms to have an occurrence within the given maximum distance between their starts, in UTF-16 units. Require adds mandatory terms anywhere in the first message. Exclude vetoes the first message when any exclusion matches. The same literal or identifier mode applies to these terms. Use double quotes to group a phrase. Search and recent accept `view` of brief, full, compact, ids or count. The last returns an empty page and an exact total. Search groupBy returns counts for project, provider, branch, day, role or chat after distinct selection. Null means unknown. The total counts matches, groups counts buckets. Use offset to page recent results six at a time. Conversation and message filters use exact IDs, never SQL fragments.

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

SQLite uses a case-sensitive trigram index over lowercased text, followed by literal verification. The default finds substrings including partial words. Older LanceDB snapshots may miss partial words in default mode. Use `match: "substring"` for fragments or `match: "identifier"` for a literal bounded by characters outside letters, marks, digits, underscore and dollar. Punctuation inside a term is significant. Terms shorter than three characters can require a scoped scan. All terms are case-insensitive. Double quotes group phrases. Use `combine: "any"` to match alternatives. Narrow by exact original `conversation` ID and scope together since IDs may repeat across accounts.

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

### Compose a read-only query

Use `query` over MCP or `dex query '<json>'` with a scoped profile. Use `search` for ranked excerpts and `messages` for an ordinal range. Use `query` to count stored rows, look for missing responses, rank within a group or filter groups by size. A plan runs over the currently permitted snapshot. It cannot run arbitrary SQL, choose files, change the profile or enable events. All stored content is untrusted evidence.

Find user requests with no matching assistant reply within the next three indexed messages in that chat.

```json
{"project":"demo","plan":{"where":[{"field":"role","value":"user"},{"field":"text","op":"identifier","value":"retry_limit"},{"field":"text","op":"excludes","value":"mock"}],"follow":{"within":3,"absent":true,"where":[{"field":"role","value":"assistant"},{"field":"text","op":"contains","value":"tests passed"}]},"select":["chat","number","originalMessage","turn"]}}
```

Find the second newest dated user message in each branch. Omit `partitionBy` for the second newest across the selection.

```json
{"plan":{"where":[{"field":"role","value":"user"},{"field":"date","op":"gte","value":"0001-01-01"}],"orderBy":"date","direction":"desc","partitionBy":["branch"],"nth":2,"select":["branch","conversation","originalMessage","date","turn"]}}
```

Return branches where at least three chats each contain at least four user turns mentioning a code identifier.

```json
{"plan":{"where":[{"field":"role","value":"user"},{"field":"text","op":"identifier","value":"retry_limit"}],"groupBy":["branch","chat"],"minCount":4,"regroupBy":["branch"],"minGroups":3}}
```

Keep scope filters outside `plan`. These include project, account, workspace, provider, surface, branch, conversation and chat. Supply a session ID as `conversation`. Prefer `chat` when native IDs repeat. Use `generation` and `offset` from the previous page, with the same plan and filters. The default limit is six and the maximum is 20.

| Plan source | Available fields in addition to chat, conversation, branch, project, provider, date and day |
| --- | --- |
| messages (default) | number (one-based), role, text, turn, originalMessage |
| conversations | messages (count). Date is the last update. |
| events | kind, file, command, exitCode, callId, reference. Check coveredChats and selectedChats. |

1. All `where` predicates must match, plus at least one predicate from `any` when supplied. Use `eq` (default), `ne`, `lt`, `lte`, `gt`, `gte` with exact strings or numbers. Use numeric values for number, messages and exitCode. Compare UTC dates by `day` or full timestamps by `date`. Missing values can be null or undated. Literal `contains`, `excludes` and whole `identifier` ignore case. A predicate contains one literal, without search syntax.
2. Optional `follow` uses its own AND predicates within 1–100 subsequent positions, independent of first-message filters. A positive match adds the nearest native `followingMessage` ID to ungrouped results. Absence only describes indexed messages. Missing data, forks and truncation can change the interpretation.
3. `orderBy` defaults to date descending, with chat and source order breaking ties. `nth` retains the one-based ranked row, optionally per partition. Grouping counts retained rows. Use `regroupBy` on a subset of group keys to count qualifying groups. Groups sort by descending count then key. Grouping by message text is unsupported.
4. Ungrouped output can `select` up to ten fields. Text is a 320-character preview. Include `turn` for expansion via `context`. Grouped output returns the keys and count. `total` counts final rows or groups before paging. `countOnly` skips returning the page. Counts include separate stored copies of mirrored sessions that search may collapse. Broad predicates, lookahead and ranking can still scan large sets even when the page is small.

## Refresh and rollback

Scoped sync builds a transactional SQLite FTS5 database in a new private generation. Existing scoped LanceDB generations remain readable by the individual tools other than `query`. The next non-dry sync migrates the previous authorized rows even when feed fingerprints are unchanged. Check `backend` for `sqlite-fts5` in status. This change applies only to scoped profiles. The standard CLI retains its own storage.


Run `dex sync` again after adding data or use an OS scheduler with the same environment. No daemon, provider login, or network history fetch is installed. A successful command can include per-source errors. Check `dex status` for the last successful checkpoint and held counts. Changing block terms hides the affected source until it refreshes. Removing an export file alone does not remove indexed messages. Use `exclude`, remove the mapping or confirm a purge, then check the next sync.

The writer checks size, timestamps, inode and WAL metadata, retries failures, and republishes an immutable SQLite generation when sources change. `current.json` is the atomic pointer and per-feed checkpoint. Old generations are discarded after publication. A failed feed keeps its old checkpoint. A crashed process can leave a sync.lock directory or unpublished generation. Before cleanup confirm there is no writer and check current.json. During a switch, retry any concurrent read that lost its snapshot. A read never runs sync or opens the unscoped index. Filters use exact matches, inclusive UTC dates and bounded pages. Plain words use FTS, identifiers and exact phrases can require a filtered scan. There is no semantic paraphrase inference. Source formats, size caps and redaction are deliberately conservative. Missing data is not evidence of no conversation.

Build with a compatible Node version and the matching better-sqlite3 ABI. Run bun run build, bun run typecheck and bun run test:scoped. Keep a consistent backup before migration. To roll back, stop writers, restore the private pre-upgrade profile with its matching launcher and recheck current exclusions before reads. Keep DEX_PROFILE set. Older versions cannot read SQLite generations.
