import type { ChatMessage, ChatThreadWithMessages } from '@/types/chat';

/**
 * Thread state ledger — the single reconciliation rulebook for the current
 * thread's message list.
 *
 * Motivation (recurring bug family: "streamed messages vanish until reload",
 * PM-120 / new-chat clobber / second-turn wipe): thread messages historically
 * had several competing sources of truth — ChatLayout component state fed by
 * WebSocket events, the SWR `thread-<id>` cache (pre-warmed snapshots and
 * flag-only patches that never receive streamed messages), async refetches,
 * and optimistic inserts. Every ad-hoc "sync" between them could wholesale
 * replace live state with a stale snapshot, silently deleting messages the
 * user was watching stream in.
 *
 * The ledger enforces one invariant everywhere:
 *
 *   A snapshot may only remove a message it can prove is outdated —
 *   either the id is tombstoned (explicit deletion/rollback), or the
 *   snapshot comes from a server fetch REQUESTED AFTER the message's
 *   last live write (so the server authoritatively excluded it, e.g.
 *   a version switch to another branch).
 *
 * Everything else is merge-only. Cache patches (which carry no fetch
 * timestamp) may never touch the message list at all.
 */

/** Last time a message id was written by a live WebSocket event (ms epoch). */
const liveWrites = new Map<string, number>();
/** Ids removed on purpose (deletion, rollback). */
const tombstones = new Map<string, number>();
/** Ids dropped by an authoritative reconcile (e.g. version switch) — exempt from the vanish guard. */
const pathDropped = new Map<string, number>();
/**
 * Ids currently being regenerated (retry). Between "old version removed" and
 * "new version's first broadcast" there is a multi-second window where slot
 * continuity cannot prove the removal legitimate — the replacement doesn't
 * exist yet. Retry initiators register the target here; resolution (success,
 * error, replacement arrival) clears it.
 */
const pendingReplacements = new Map<string, number>();
const PENDING_REPLACEMENT_TTL_MS = 5 * 60 * 1000;

const MAX_ENTRIES = 1000;

function bound(map: Map<string, number>) {
    if (map.size <= MAX_ENTRIES) return;
    const excess = map.size - MAX_ENTRIES;
    let i = 0;
    for (const key of map.keys()) {
        map.delete(key);
        if (++i >= excess) break;
    }
}

/** Record that a live WebSocket event wrote this message. */
export function markLiveWrite(messageId: string): void {
    liveWrites.set(messageId, Date.now());
    // A message that just got written is present again by definition.
    pathDropped.delete(messageId);
    bound(liveWrites);
}

export function getLiveWriteTime(messageId: string): number | undefined {
    return liveWrites.get(messageId);
}

/** Record an intentional removal (deletion, rollback) so snapshots/guards never resurrect it. */
export function addTombstone(messageId: string): void {
    tombstones.set(messageId, Date.now());
    bound(tombstones);
}

export function isTombstoned(messageId: string): boolean {
    return tombstones.has(messageId);
}

export function isPathDropped(messageId: string): boolean {
    return pathDropped.has(messageId);
}

/** Register a message as being regenerated — its disappearance is expected. */
export function markPendingReplacement(messageId: string): void {
    pendingReplacements.set(messageId, Date.now());
    bound(pendingReplacements);
}

export function clearPendingReplacement(messageId: string): void {
    pendingReplacements.delete(messageId);
}

export function isPendingReplacement(messageId: string): boolean {
    const at = pendingReplacements.get(messageId);
    if (at === undefined) return false;
    if (Date.now() - at > PENDING_REPLACEMENT_TTL_MS) {
        pendingReplacements.delete(messageId);
        return false;
    }
    return true;
}

/** Test-only reset. */
export function __resetLedgerForTests(): void {
    liveWrites.clear();
    tombstones.clear();
    pathDropped.clear();
    pendingReplacements.clear();
}

/**
 * A route-entry cache may seed an empty live state only when the snapshot was
 * requested after that navigation began. Old SWR entries retain their original
 * fetch stamp, so they fail this fence even if a metadata-only patch gives the
 * cached object a new identity later.
 */
export function isFreshThreadEntrySnapshot(
    snapshotThreadId: string,
    expectedThreadId: string | undefined,
    fetchRequestedAt: number | undefined,
    entryFence: number
): boolean {
    return snapshotThreadId === expectedThreadId && typeof fetchRequestedAt === 'number' && fetchRequestedAt > entryFence;
}

/**
 * Merge a single live message into a thread (used by message_added and by
 * snapshot reconciliation). Replaces the optimistic placeholder occupying the
 * same depth/role slot instead of duplicating it, preserves slotIds so version
 * chips stay stable, and truncates forward when a message replaces an
 * existing slot (edit-resend).
 */
export function mergeMessageIntoThread(thread: ChatThreadWithMessages, newMessage: ChatMessage): ChatThreadWithMessages {
    if (thread.id !== newMessage.threadId) return thread;

    const existingIndex = thread.messages.findIndex(message => message.id === newMessage.id);
    if (existingIndex !== -1) {
        const existingSlotId = thread.messages[existingIndex].metadata?.slotId;
        const messageWithSlotId =
            existingSlotId && existingSlotId !== newMessage.metadata?.slotId
                ? { ...newMessage, metadata: { ...newMessage.metadata, slotId: existingSlotId } }
                : newMessage;
        const updatedMessages = [...thread.messages];
        updatedMessages[existingIndex] = messageWithSlotId;
        return { ...thread, messages: updatedMessages };
    }

    const newDepth = newMessage.metadata?.depth;
    const optimisticIndexes = thread.messages.reduce<number[]>((indexes, message, index) => {
        if (message.id.startsWith('optimistic-') && message.metadata?.depth === newDepth && message.message.role === newMessage.message.role) {
            indexes.push(index);
        }
        return indexes;
    }, []);

    let messageWithSlotId = newMessage;
    if (optimisticIndexes.length > 0) {
        const optimisticIndex = optimisticIndexes[0];
        const optimisticSlotId = thread.messages[optimisticIndex].metadata?.slotId;
        if (optimisticSlotId && optimisticSlotId !== newMessage.metadata?.slotId) {
            messageWithSlotId = { ...newMessage, metadata: { ...newMessage.metadata, slotId: optimisticSlotId } };
        }
        // A new-chat route race used to create two placeholders for one submit.
        // Replace the first and remove every duplicate occupying the same
        // depth/role slot so one server message can never leave a ghost bubble.
        const duplicateIndexes = new Set(optimisticIndexes.slice(1));
        const updatedMessages = thread.messages
            .map((message, index) => (index === optimisticIndex ? messageWithSlotId : message))
            .filter((_, index) => !duplicateIndexes.has(index));
        return { ...thread, messages: updatedMessages };
    }

    const newSlotId = newMessage.metadata?.slotId;
    if (newSlotId) {
        const existingSlotIndex = thread.messages.findIndex(message => message.metadata?.slotId === newSlotId && message.id !== newMessage.id);
        if (existingSlotIndex !== -1) {
            // The incoming message replaces this slot (new version / edit-resend):
            // everything from the slot onward leaves the active path by server
            // authority — record it so the vanish guard doesn't resurrect the
            // replaced version or the truncated tail.
            for (const droppedMessage of thread.messages.slice(existingSlotIndex)) {
                if (droppedMessage.id !== newMessage.id) {
                    pathDropped.set(droppedMessage.id, Date.now());
                }
            }
            bound(pathDropped);
            const updatedMessages = thread.messages.slice(0, existingSlotIndex);
            updatedMessages.push(messageWithSlotId);
            return { ...thread, messages: updatedMessages };
        }
    }

    return { ...thread, messages: [...thread.messages, messageWithSlotId] };
}

/**
 * Last line of defence before messages enter a virtualized renderer.
 *
 * Live state can briefly contain both an optimistic placeholder and its real
 * server row while concurrent WebSocket/cache updates settle. React Virtuoso
 * must never observe two rows for the same role at the same active-path depth:
 * duplicate item keys can leave a cached ghost row behind even after state is
 * reconciled. Role is part of that logical slot because an assistant's initial
 * message_added event can temporarily carry its parent user's depth until later
 * deltas/snapshots settle it. Exact duplicate ids are also collapsed. Prefer the
 * real server row whenever it competes with an optimistic placeholder.
 */
export function dedupeMessagesForRender(messages: ChatMessage[]): ChatMessage[] {
    const result: ChatMessage[] = [];
    const indexById = new Map<string, number>();
    const indexByRoleAndDepth = new Map<string, number>();
    let changed = false;

    for (const message of messages) {
        const exactIndex = indexById.get(message.id);
        const depth = message.metadata?.depth;
        const roleDepthKey = typeof depth === 'number' ? `${message.message.role}:${depth}` : undefined;
        const logicalIndex = exactIndex ?? (roleDepthKey ? indexByRoleAndDepth.get(roleDepthKey) : undefined);

        if (logicalIndex === undefined) {
            const index = result.length;
            result.push(message);
            indexById.set(message.id, index);
            if (roleDepthKey) indexByRoleAndDepth.set(roleDepthKey, index);
            continue;
        }

        changed = true;
        const existing = result[logicalIndex];
        const existingIsOptimistic = existing.id.startsWith('optimistic-');
        const incomingIsOptimistic = message.id.startsWith('optimistic-');
        // A real server row always wins. For two copies of the same kind, the
        // later one is the freshest event payload.
        if (existingIsOptimistic && !incomingIsOptimistic) {
            indexById.delete(existing.id);
            result[logicalIndex] = message;
            indexById.set(message.id, logicalIndex);
        } else if (existingIsOptimistic === incomingIsOptimistic) {
            indexById.delete(existing.id);
            result[logicalIndex] = message;
            indexById.set(message.id, logicalIndex);
        }
    }

    return changed ? result : messages;
}

export interface ReconcileResult {
    thread: ChatThreadWithMessages;
    /** Ids the reconcile intentionally dropped (server-authoritative removals). */
    dropped: string[];
}

/**
 * Reconcile live state with a server-fetched snapshot.
 *
 * @param prev        Current live thread state (may be null on first load).
 * @param snapshot    The thread returned by the server fetch.
 * @param requestedAt When the fetch was INITIATED (ms epoch). Messages live-written
 *                    after this instant cannot be removed by this snapshot — the
 *                    fetch predates them, so their absence proves nothing.
 */
export function reconcileSnapshot(prev: ChatThreadWithMessages | null, snapshot: ChatThreadWithMessages, requestedAt: number): ReconcileResult {
    const dropped: string[] = [];

    // Different thread (or nothing to protect): adopt the snapshot, minus tombstones.
    if (!prev || prev.id !== snapshot.id) {
        return { thread: { ...snapshot, messages: snapshot.messages.filter(m => !isTombstoned(m.id)) }, dropped };
    }

    const prevById = new Map(prev.messages.map(m => [m.id, m] as const));

    // Base list: the snapshot's ordering, tombstones removed. For messages
    // present on both sides, keep the live copy when it was written after the
    // fetch started (the snapshot's DB row is older than the streamed truth),
    // and preserve the live slotId either way.
    const baseMessages: ChatMessage[] = [];
    for (const snapMessage of snapshot.messages) {
        if (isTombstoned(snapMessage.id)) continue;
        const liveCopy = prevById.get(snapMessage.id);
        if (!liveCopy) {
            baseMessages.push(snapMessage);
            continue;
        }
        const liveTime = getLiveWriteTime(snapMessage.id) ?? 0;
        let chosen = liveTime > requestedAt ? liveCopy : snapMessage;
        const liveSlotId = liveCopy.metadata?.slotId;
        if (liveSlotId && chosen.metadata?.slotId !== liveSlotId) {
            chosen = { ...chosen, metadata: { ...chosen.metadata, slotId: liveSlotId } };
        }
        baseMessages.push(chosen);
    }

    let merged: ChatThreadWithMessages = { ...snapshot, messages: baseMessages };
    const baseIds = new Set(baseMessages.map(m => m.id));
    const mergedSlotIds = new Set(baseMessages.map(m => m.metadata?.slotId).filter(Boolean));

    for (const liveMessage of prev.messages) {
        if (baseIds.has(liveMessage.id)) continue;
        if (isTombstoned(liveMessage.id)) continue;

        const isOptimistic = liveMessage.id.startsWith('optimistic-');
        if (isOptimistic) {
            // An optimistic placeholder is superseded once its slot is occupied
            // by a real message; otherwise keep it (its real counterpart just
            // hasn't broadcast yet).
            const slotId = liveMessage.metadata?.slotId;
            if (slotId && mergedSlotIds.has(slotId)) {
                continue;
            }
            merged = mergeMessageIntoThread(merged, liveMessage);
            continue;
        }

        const liveTime = getLiveWriteTime(liveMessage.id) ?? 0;
        if (liveTime > requestedAt) {
            // Live-written after the fetch started — the snapshot simply
            // predates it. Keep it.
            merged = mergeMessageIntoThread(merged, liveMessage);
        } else {
            // The server had every chance to include this message and did not:
            // authoritative removal (version switch to another branch, external
            // deletion). Record so the vanish guard doesn't resurrect it.
            dropped.push(liveMessage.id);
            pathDropped.set(liveMessage.id, Date.now());
            bound(pathDropped);
        }
    }

    return { thread: merged, dropped };
}

/**
 * Apply a cache-originated thread object (pre-warmed snapshot, isGenerating
 * flag patch, switch-away writeback) to live state: thread METADATA only.
 * Cache copies never receive streamed messages, so their message arrays are
 * chronically stale and must never replace the live list.
 */
export function applyCacheMetadata(prev: ChatThreadWithMessages | null, cached: ChatThreadWithMessages): ChatThreadWithMessages {
    if (!prev || prev.id !== cached.id) {
        // Nothing live to protect — adopt the cache copy (e.g. initial mount).
        return { ...cached, messages: cached.messages.filter(m => !isTombstoned(m.id)) };
    }
    return { ...cached, messages: prev.messages };
}

const VANISH_GUARD_WINDOW_MS = 10 * 60 * 1000;

/**
 * Last-resort vanish guard: given a state transition prev → next for the SAME
 * thread, return the messages that disappeared without any legitimate cause.
 * Any non-empty result is a bug in whatever code produced `next`; callers
 * should restore the messages and report loudly.
 */
export function findIllegitimatelyLostMessages(prev: ChatThreadWithMessages, next: ChatThreadWithMessages): ChatMessage[] {
    if (prev.id !== next.id) return [];
    const nextIds = new Set(next.messages.map(m => m.id));
    const nextSlotIds = new Set(next.messages.map(m => m.metadata?.slotId).filter(Boolean));
    const now = Date.now();

    return prev.messages.filter(m => {
        if (nextIds.has(m.id)) return false;
        // Optimistic placeholders are replaced by design.
        if (m.id.startsWith('optimistic-')) return false;
        // Slot continuity: a new version replaced this message in its slot.
        if (m.metadata?.slotId && nextSlotIds.has(m.metadata.slotId)) return false;
        if (isTombstoned(m.id)) return false;
        if (isPathDropped(m.id)) return false;
        // Being regenerated: the replacement hasn't broadcast yet, so slot
        // continuity can't prove legitimacy — the retry initiator vouches.
        if (isPendingReplacement(m.id)) return false;
        const liveTime = getLiveWriteTime(m.id);
        // Only guard messages we saw arrive over the wire recently; ancient
        // history is the server's business (pagination, compaction, ...).
        return liveTime !== undefined && now - liveTime < VANISH_GUARD_WINDOW_MS;
    });
}

/** Restore lost messages at their original positions (by depth, falling back to append). */
export function restoreLostMessages(next: ChatThreadWithMessages, lost: ChatMessage[]): ChatThreadWithMessages {
    if (lost.length === 0) return next;
    let merged = next;
    for (const message of lost) {
        merged = mergeMessageIntoThread(merged, message);
    }
    return merged;
}
