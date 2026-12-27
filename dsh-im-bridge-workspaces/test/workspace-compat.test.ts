import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  workspaceDirectory,
  workspaceDirectoryStatus,
  type WorkspaceEnvironmentsLike,
} from '../src/workspace-compat.ts'

describe('workspaceDirectory', () => {
  it('reads the legacy record path when present', () => {
    const env: WorkspaceEnvironmentsLike = { mainDirectory: () => '/from/env' }
    assert.equal(
      workspaceDirectory({ path: '/legacy/dir', defaultEnvironmentId: 'env-1' }, env),
      '/legacy/dir',
    )
  })

  it('resolves the 0.4 default environment directory', () => {
    const seen: string[] = []
    const env: WorkspaceEnvironmentsLike = {
      mainDirectory: (id) => {
        seen.push(id)
        return '/new/dir'
      },
    }
    assert.equal(workspaceDirectory({ defaultEnvironmentId: 'env-1' }, env), '/new/dir')
    assert.deepEqual(seen, ['env-1'])
  })

  it('returns undefined when neither shape yields a directory', () => {
    assert.equal(workspaceDirectory({}, undefined), undefined)
    assert.equal(workspaceDirectory({ defaultEnvironmentId: 'env-1' }, undefined), undefined)
    assert.equal(workspaceDirectory({ defaultEnvironmentId: '' }, { mainDirectory: () => '/x' }), undefined)
  })

  it('tolerates an environment store that throws', () => {
    const env: WorkspaceEnvironmentsLike = {
      mainDirectory: () => {
        throw new Error('unknown environment')
      },
    }
    assert.equal(workspaceDirectory({ defaultEnvironmentId: 'env-1' }, env), undefined)
  })
})

describe('workspaceDirectoryStatus', () => {
  it('prefers the legacy status() method', async () => {
    let checks = 0
    const status = await workspaceDirectoryStatus(
      { status: async () => 'missing-dir' },
      '/somewhere',
      () => {
        checks += 1
        return true
      },
    )
    assert.equal(status, 'missing-dir')
    assert.equal(checks, 0)
  })

  it('checks the resolved directory on the 0.4 line', async () => {
    assert.equal(await workspaceDirectoryStatus({}, '/exists', () => true), 'ok')
    assert.equal(await workspaceDirectoryStatus({}, '/gone', () => false), 'missing-dir')
  })

  it('treats an unresolved directory as missing', async () => {
    assert.equal(await workspaceDirectoryStatus({}, undefined, () => true), 'missing-dir')
  })
})
