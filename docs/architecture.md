# How AgentDex 0.8 retrieves history

AgentDex retrieves evidence from local histories. The calling agent reads that evidence and writes the answer. Search uses text indexes. There is no model download, embedding worker, vector lookup, hybrid ranking or LLM call in the search path.

## Two storage paths

| Setting | Storage | MCP catalog |
| --- | --- | --- |
| Absolute `DEX_PROFILE`, after sync | SQLite FTS5 in a private generation directory | `recall` by default, seven individual tools with `--standard` |
| Absolute `DEX_PROFILE`, pre-0.7 LanceDB snapshot | Existing scoped LanceDB | Individual tools until migrated. Composable queries require SQLite. |
| `DEX_PROFILE` unset | Unscoped LanceDB full-text index | `stats`, `list`, `search`, `get`, `pr_reviews` |

A launcher fixes the profile location. Requests can narrow the scope of a profile. For unrelated trust domains, use separate OS accounts or machines. An agent with filesystem access under the same user can read files independently of MCP.

## Scoped write path

1. The writer locks the profile and checks approved feed mappings and fingerprints. It reads local source files or approved exports. Changes to exclusions or permissions can reduce what is visible immediately.
2. The adapters normalize conversations, ordered messages and original source identifiers. For Codex, coding events require explicit opt-in per source. The writer merges retained history, applies exclusions and tombstones and builds a new generation on change.
3. One transaction creates `history.sqlite` with conversations in `chats`, ordered `messages`, structured `events` and a contentless FTS5 trigram index over lowercased message text. The writer verifies counts before publishing the new `current.json` pointer. The old generation can then be removed.

A successful sync can include failed feeds. Inspect `dex status` and compare checkpoints before relying on coverage. Removing a source file alone does not necessarily purge historical messages. [Migration and rollback](scoped-history.md#refresh-and-rollback) require a separate backup if the previous version must remain usable.

### Incremental native profiles

[Native profiles](scoped-history.md#native-profiles) mirror current source files. The writer inventories paths and compares file identity, size, timestamps, feed policy and catalog metadata with a private `native_files` table. It screens changed transcripts, then resolves duplicate IDs and descendant exclusions across the inventory, including unchanged sessions. When nothing changes it keeps the current generation. Inventory work still scales with file count.

For changes, the writer clones the previous database into staging or copies it on filesystems without reflinks. Allow space for another database. It removes obsolete messages and their FTS postings, rereads admitted changes one session at a time, verifies the screened digest and commits the transaction before publishing. Active JSONL files are bounded to the discovered byte length when a complete line boundary is available. The previous generation stays active on failure. This path preserves the same MCP contract as other scoped SQLite profiles.

Run `bun run build` followed by `node scripts/bench-native.mjs 10000` to measure initial, unchanged and single-file updates against synthetic two-message Claude Code sessions. The script checks generation reuse, scan counts, replacement and scoped search. Longer histories, decompression and different filesystems can substantially change the timings.

## Scoped read path

The server checks current policy and matches source identities on each request, including continuations. It may reuse immutable conversation metadata within a generation. Indexed lookups narrow the candidate rows, then exact predicates check terms and boundaries. Short or broad searches can still require scans. Structured plans compile a fixed vocabulary of predicates, ranking and aggregation to parameterized SQL. Raw SQL is not exposed.

### Recall for collecting evidence

One call carries a shared scope and up to 16 independent lookups. Use exact words or identifiers, neighboring turns, numbered positions, reply checks, grouped counts or patch paths. Results are ordered tables. A result's `total` describes matches, while its rows can also include context and suggested links. Keep the native provider, conversation and message IDs for citations.

- A sparse search with project, account and workspace set may append one hop of related records. `via` gives the matched phrase and `sourceTurn` identifies the source. A ticket, reused name or similar device description can point to the wrong outcome. Check the subject, date, role and decision. Disable with `links: false`.
- A 10 KiB JSON budget bounds each response before the MCP envelope. Resolve shared passages locally. Continue an unfinished batch with `resume` on the same connection, a long turn with `cursor`, or a result list with `nextOffset` as the new `offset`. Automatic turn pages can be marked `alreadyRead`. Use `reread: true` to recover their text.
- After a refresh, restart a stale search. Neither a handle nor a cursor bypasses current authorization.

### Individual tools for exploration

Use `dex serve --standard` when a client needs chat metadata, numbered ranges, the latest user turn per chat, detailed provenance or advanced sequence and aggregation filters. See the [tool reference](scoped-history.md#standard-mcp-tools). Both interfaces read the same scoped snapshot.

## What the benchmark measured

Two matched synthetic trials compared a persistent recall server, the individual tools on the same SQLite index, and shell or Python access to the raw JSONL. Each trial used two different projects with 960 conversations and 211,200 messages per project. Each model (Sol and Helium) answered eight questions per project with a fresh session per method. Tasks included resolving aliases across chats, distinguishing test results for similar devices, exact replies and superseded decisions.

| Median elapsed time per eight questions | Raw JSONL | Individual tools | Recall |
| --- | ---: | ---: | ---: |
| Trial 1 | 71.56 s | 58.21 s | 43.27 s |
| Trial 2 | 85.42 s | 51.43 s | 43.05 s |
| Supported answers across both trials | 63/64 | 63/64 | 64/64 |

Timing includes session start, discovery, retrieval and answering. It excludes one-time indexing. The same experimental retrieval build was used for both trials before changing the default launcher. These are small, overlapping sessions on synthetic data, with one reader per model, project and method. They measure end-to-end task time, not individual query latency. The fixture author graded masked answers against required facts and native message IDs.

In the second trial, 11 of 23 distinct suggested links crossed subjects. One recall answer attached the wrong provider name to a correct native ID. Optional provider labels were outside the scoring rule. The results support batching for this workload. They do not establish higher accuracy on private histories.
