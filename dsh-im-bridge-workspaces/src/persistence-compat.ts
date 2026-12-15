/**
 * Normalize `sessionPersistence.list()` entries into flat session headers.
 *
 * DSH returns `{ header: SessionHeader, revision, ... }` snapshots (verified on
 * 0.2.1-rc.4 through 0.3.0-rc.2). Some readers still hand back flat headers, so
 * accept both shapes and drop entries without a string id.
 */

/** Flat view of one stored session header this bridge uses. */
export interface PersistedSessionHeader {
  id: string
  cwd?: string
  agentPreset?: string
  title?: string
  origin?: string
  delegationDepth?: number
}

/** One entry as `sessionPersistence.list()` returns it today. */
export interface PersistedSessionSnapshotLike {
  header?: PersistedSessionHeader
}

/**
 * Convert stored-session list entries into flat headers.
 * @param entries - raw `sessionPersistence.list()` result.
 * @returns headers with a string id, in input order.
 */
export function persistedSessionHeaders(
  entries: readonly (PersistedSessionHeader | PersistedSessionSnapshotLike)[],
): PersistedSessionHeader[] {
  const headers: PersistedSessionHeader[] = []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const snapshot = entry as PersistedSessionSnapshotLike
    const header = snapshot.header !== null && typeof snapshot.header === 'object'
      ? snapshot.header
      : entry as PersistedSessionHeader
    if (typeof header.id === 'string' && header.id !== '') headers.push(header)
  }
  return headers
}
