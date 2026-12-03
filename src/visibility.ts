import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { buildSessionContext, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { asEntryId, type EntryId } from './ids.js';
import { projectMessages } from './project.js';
import { replayTransactions } from './replay.js';
import { transactionEvents } from './session.js';

/**
 * Computes the ids of `message` entries on the active branch whose messages
 * survive into the model-visible context: pi's own session context (compaction
 * cut, context_edit omissions and replacements), filtered through the
 * transaction projection.
 *
 * pi returns untouched messages by reference, so an entry is visible iff its
 * message object reaches the projected output. A replaced entry yields a new
 * object and counts as not visible: its original text has left the context.
 * An unsafe projection keeps every candidate (mirroring the extension, which
 * passes context through unmodified on diagnostics).
 */
export function computeVisibleEntryIds(branch: readonly SessionEntry[]): Set<EntryId> {
  const entryIdByMessage = new Map<AgentMessage, EntryId>();
  for (const entry of branch) {
    if (entry.type === 'message') entryIdByMessage.set(entry.message, asEntryId(entry.id));
  }
  // pi walks parentId links back from the leaf; link the ordered branch so the walk
  // covers exactly these entries (a no-op for getBranch(), which is already linked).
  // The spread is shallow, so message identity survives.
  const linked = branch.map((entry, index) => ({ ...entry, parentId: branch[index - 1]?.id ?? null }));
  const messages = buildSessionContext(linked).messages;

  // Replay events from the WHOLE branch so nesting and LIFO order stay
  // consistent even when the cut hides earlier boundaries. A closed
  // transaction whose boundary messages all fall before the cut is skipped by
  // projectMessages without a diagnostic, so it cannot disable projection for
  // the tail; a boundary the cut bisected surfaces as a diagnostic and fails
  // open below.
  const replay = replayTransactions(transactionEvents(branch));
  const projected = projectMessages(messages, replay);

  const visible = new Set<EntryId>();
  if (!projected.safe) {
    for (const message of messages) {
      const entryId = entryIdByMessage.get(message);
      if (entryId !== undefined) visible.add(entryId);
    }
    return visible;
  }

  // projectMessages returns slices of its input plus synthetic messages, so a
  // candidate survives iff the same object reference appears in the output.
  for (const message of projected.messages) {
    const entryId = entryIdByMessage.get(message);
    if (entryId !== undefined) visible.add(entryId);
  }
  return visible;
}
