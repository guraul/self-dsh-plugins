import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  persistedSessionHeaders,
  type PersistedSessionHeader,
  type PersistedSessionSnapshotLike,
} from '../src/persistence-compat.ts'

type Entry = PersistedSessionHeader | PersistedSessionSnapshotLike

describe('persistedSessionHeaders', () => {
  it('unwraps sessionPersistence snapshots', () => {
    const entries = [{
      header: { id: 's1', cwd: '/w', agentPreset: 'standard', origin: 'subagent', delegationDepth: 2 },
      revision: 'r1',
    }] as unknown as Entry[]
    assert.deepEqual(persistedSessionHeaders(entries), [
      { id: 's1', cwd: '/w', agentPreset: 'standard', origin: 'subagent', delegationDepth: 2 },
    ])
  })

  it('accepts flat legacy headers and mixed lists in input order', () => {
    const entries = [
      { id: 'flat', cwd: '/a' },
      { header: { id: 'snap', cwd: '/b' }, revision: 'r2' },
    ] as unknown as Entry[]
    assert.deepEqual(persistedSessionHeaders(entries), [
      { id: 'flat', cwd: '/a' },
      { id: 'snap', cwd: '/b' },
    ])
  })

  it('drops entries without a non-empty string id', () => {
    const entries = [
      { revision: 'missing-header' },
      { header: { cwd: '/no-id' } },
      { id: '' },
      { id: 'ok' },
    ] as unknown as Entry[]
    assert.deepEqual(persistedSessionHeaders(entries), [{ id: 'ok' }])
  })
})
