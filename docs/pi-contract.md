# pi Integration Contract

This document describes the actual integration contract between pi-memento and `@earendil-works/pi-coding-agent` 1.8.x. The extension pins and tests its supported pi version (1.8.0).

## Architecture

The extension keeps two layers:

1. A pure transaction engine that replays immutable events, validates nesting, builds intervals, and projects `AgentMessage[]`.
2. A thin pi adapter that registers tools and hooks, reads the active session branch, writes custom entries, and invokes a summarizer.

The extension needs only public pi APIs:

| Need | pi surface |
|---|---|
| Agent-facing operations | `pi.registerTool()` |
| Durable metadata | `pi.appendEntry()` |
| Active branch and boundary IDs | `ctx.sessionManager.getBranch()` and `getLeafId()` |
| Model-visible projection | `pi.on('context_with_system')` |
| Safe compaction | `pi.on('session_before_compact')` |
| Nesting nudge on long stretches | `pi.on('tool_result')` |
| Generated summaries | Provider `streamSimple()` with registry auth; `ctx.modelRegistry.complete()` for isolated summaries |

It does not use `before_provider_request`, rewrite the JSONL file, or mutate `SessionManager` internals.

## Durable event schema

Transaction events are persisted as one custom entry type, versioned from the start:

```ts
type TransactionEventV1 =
  | {
      version: 1;
      kind: 'begin';
      transactionId: string;
      parentTransactionId?: string;
      purpose?: string;
      boundaryToolCallId: string;
      boundaryEntryId: string;
    }
  | {
      version: 1;
      kind: 'end';
      transactionId: string;
      disposition: 'commit' | 'compact' | 'squash' | 'revert';
      summary?: string;
      result?: string;
      carryforward?: string;
      next?: string;
      boundaryToolCallId: string;
      boundaryEntryId: string;
    };
```

Persisted with:

```ts
pi.appendEntry('context-transaction', event);
```

These are immutable events rather than state snapshots. Replaying only matching custom entries from `ctx.sessionManager.getBranch()` reconstructs the active branch's stack and closed transactions.

## Tool contract

The extension registers three sequential tools:

```ts
transaction_begin({ purpose?: string })

transaction_end({
  disposition: 'commit' | 'compact' | 'squash' | 'revert';
  result?: string;
  carryforward?: string;
  next?: string;
})

transaction_status()
```

Rules:

- `transaction_begin` and `transaction_end` must be the only tool call in their assistant message. `executionMode: 'sequential'` prevents races but does not enforce exclusivity, so the implementation inspects the current leaf assistant message and rejects mixed batches.
- `transaction_end` always closes the top stack item; v1 exposes no arbitrary transaction ID to the model.
- `squash` requires a non-empty `result`.
- `result` is rejected for other dispositions to avoid ambiguous durable memory.
- `revert` requires non-empty `carryforward` and `next` strings, so a discarded exploration leaves its lesson and the next action. Older stored events without `next` still replay.
- `carryforward` and `next` are rejected for `commit`.
- Empty `purpose` and `carryforward` values are normalized away.
- For `compact`, the summary is generated before appending the end event. Failure or cancellation leaves the transaction open and returns an error tool result.
- `transaction_status` is read-only and may coexist with other tool calls.

The boundary tool's `toolCallId` is the message-level anchor. The current leaf ID is recorded as `boundaryEntryId`; when the tool executes, pi has synchronized the current assistant message into the session.

The extension additionally registers two read-only search tools:

```ts
context_search({
  query: string;
  layer?: 'takeaways' | 'full';   // default 'takeaways'
  scope?: 'branch' | 'session' | 'project'; // default 'branch'
})

context_recall({
  entryId?: string;        // exactly one of entryId / transactionId
  transactionId?: string;
  sessionId?: string;      // defaults to the current session
})
```

Both behave like `transaction_status`: read-only, no `appendEntry`, no exclusivity requirement, and they may coexist with other tool calls. Failures (an unopenable index, an unknown id, an unlocatable foreign session file) throw, like the transaction tools, and surface as error tool results. An empty search is not a failure: it returns a normal result suggesting the escalation path.

## Projection contract

The `context_with_system` handler receives the full transcript and returns a replacement list without changing session history. Since pi 1.x the prompt and tool declarations live in the session as system messages: the leading one, then patches where the prompt or tools changed. The projection leaves every system message in place, including those inside a hidden transaction body, which stay between its begin result and its end call. It does not use the `context` hook: pi re-sends a changed `context` result behind one replayed system message, which moves every mid-conversation patch to the front and invalidates the cached prefix. The handler:

1. Replays transaction events from the active branch.
2. Locates begin/end assistant tool calls and matching tool results by `boundaryToolCallId`.
3. Rejects or conservatively retains malformed intervals; it never deletes content based on a partially matched boundary.
4. Builds the nested interval tree.
5. Projects children before parents.

Disposition behavior:

| State/disposition | Projected context |
|---|---|
| Open | Raw transaction, with closed child projections applied |
| Commit | Raw transaction, with closed child projections applied |
| Compact | Boundary calls/results, with the summary and optional carryforward/next in the end result |
| Squash | Boundary calls/results, with the explicit result and optional carryforward/next in the end result |
| Revert | Boundary calls/results, with carryforward and next in the end result |

The parent disposition owns its entire interval after child projection. Consequently, reverting an outer transaction also removes a committed inner transaction.

The end tool persists the retained text in its result. Projection reuses that result unchanged; for older sessions with a bare acknowledgement, it renders the retained text from the end event without rewriting history. Only the body between the boundary turns is removed.

Transaction summaries try to reuse the agent's prompt prefix, tools, thinking level and session ID through the provider's `streamSimple()`. The prompt and tools are not read from the extension API: the request projects the session transcript, system messages included, as the hook does, and passes it through `normalizeContext()`. pi steps applied after the hook are not reproduced: a `systemPrompt` forced from `before_agent_start`, hidden tool declarations from tool loadouts, other extensions' `context_with_system` handlers that run later, and image blocking. With any of those active the summary request misses the cache; it still works, at full price. This is a cache optimization, not a cache-hit guarantee: other extensions, provider routing, transport settings and cache expiry can change reuse. Empty, truncated or tool-calling answers fall back to an isolated summary; errors and cancellation leave the transaction open. Isolated summaries must also complete normally before any history is hidden.

## Compaction contract

Transaction-aware compaction is mandatory. Pi's default compactor works from canonical branch history and can otherwise summarize reverted material back into model context.

The `session_before_compact` handler:

1. Chooses a cut that does not bisect any transaction interval.
2. Keeps every open transaction entirely in the retained tail.
3. Applies the same projection engine to the prefix being summarized.
4. Generates a summary from that projected prefix through `ctx.modelRegistry.complete()`.
5. Returns a complete custom compaction result with the adjusted `firstKeptEntryId`, original `tokensBefore`, summary-model usage, and versioned details.

If an open transaction is too large to retain, compaction is cancelled with an explicit instruction to close the transaction. Automatically summarizing its interior would make a later exact commit, squash, or revert impossible.

Compaction details record:

```ts
{
  contextTransactions: {
    version: 1,
    projectionApplied: true,
    requestedFirstKeptEntryId,
    adjustedFirstKeptEntryId,
  }
}
```

This enables safe migration and prevents future versions from assuming that an old summary respected transaction dispositions.

## Search index sidecar

The search tools are backed by a SQLite FTS5 index at `<sessionDir>/memento-index.sqlite3`, next to pi's per-project session files. It relies only on public read surfaces of the session manager:

| Need | pi surface |
|---|---|
| Index location | `ctx.sessionManager.getSessionDir()` |
| Live session identity | `getSessionId()` |
| Live session entries (whole tree, append order) | `getEntries()` |
| Active path and visibility | `getBranch()` |

Other sessions in the same project are indexed by reading their JSONL files directly from the session directory; each file's path is recorded in `sync_state.file_path` so `context_recall` can reconstruct a foreign transaction body later. The live session is synced from memory rather than through `getSessionFile()`, so its `file_path` stays NULL. The sidecar never writes session files.

The index is a derived, disposable artifact. Its schema is stamped via `PRAGMA user_version` (currently `INDEX_SCHEMA_VERSION = 2`); on any mismatch the schema is dropped and rebuilt empty, and lazy sync re-indexes from canonical history on the next search. Deleting the sidecar file is always safe. Syncing is lazy and incremental: each search syncs the live session's new entries, and `scope: 'project'` additionally scans sibling `*.jsonl` session files, skipping files whose size has not changed.

## Branching and lifecycle

- State is recomputed from `getBranch()` rather than maintained in a global in-memory stack. Branch navigation and resume then work naturally.
- A branch taken before an end event sees the transaction as open.
- A branch taken before a begin event does not see the transaction.
- Session reload during an open transaction preserves it as open.
- Session switch, fork, and `/tree` need no special mutation handlers because every operation reads the active branch on demand.
- A malformed event log disables destructive projection entirely: the context is passed through unmodified, and the diagnostics are reported by `transaction_status`.

## Compatibility boundary

The adapter relies on these public behaviors:

- Context messages preserve assistant tool-call IDs and matching tool-result IDs.
- `context_with_system` handlers see the full transcript, and their result is sent as returned (after pi's own late steps listed above).
- `buildSessionContext()` returns untouched session messages by reference; search visibility relies on it to account for compaction and `context_edit` entries.
- A custom entry appended during tool execution becomes part of the active branch.
- `context` runs before each provider request and handler results are chained.
- `session_before_compact` can replace default compaction.
- `modelRegistry.complete()` remains callable from extension handlers and tools.

The extension pins pi 1.8.x. Widening the supported range remains future work and should be preceded by contract tests around these assumptions against the newer version.
