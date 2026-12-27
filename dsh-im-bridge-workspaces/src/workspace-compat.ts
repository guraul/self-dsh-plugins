/**
 * Adapters for the workspace record shape across DSH lines.
 *
 * Up to 0.3.x a workspace record carries its directory in `Workspace.path` and
 * answers `Workspace.status()`. Starting with 0.4.0-rc.1 the directory lives in
 * the workspace's default environment (`workspaceRegistry.environments`,
 * addressed by `defaultEnvironmentId`), and both `path` and `status()` are
 * removed. The plugin's peer range spans both lines, so read either shape.
 */

/** Minimal environment store face (`ctx.workspaceRegistry.environments`). */
export interface WorkspaceEnvironmentsLike {
  mainDirectory(id: string): string
}

/** Accessibility check injected by the host side so this module stays pure. */
export type DirectoryCheck = (path: string) => boolean

/** The workspace directory fields these adapters read. */
export interface WorkspaceDirectoryLike {
  /** Legacy (≤ 0.3.x) canonical directory path on the record itself. */
  readonly path?: string
  /** 0.4+ id of the workspace's default environment. */
  readonly defaultEnvironmentId?: string
}

/**
 * Read a workspace's canonical main directory from either shape.
 * @param workspace - workspace record or its directory-bearing subset.
 * @param environments - registry's environment store (`undefined` before 0.4).
 * @returns the directory path, or `undefined` when neither shape yields one.
 */
export function workspaceDirectory(
  workspace: WorkspaceDirectoryLike,
  environments: WorkspaceEnvironmentsLike | undefined,
): string | undefined {
  if (typeof workspace.path === 'string') return workspace.path
  const id = workspace.defaultEnvironmentId
  if (typeof id !== 'string' || id === '' || environments === undefined) return undefined
  try {
    return environments.mainDirectory(id)
  } catch {
    return undefined
  }
}

/**
 * Report whether a workspace's directory still exists: use the legacy
 * `status()` when the host still provides it, otherwise check the resolved
 * directory on the filesystem.
 * @param workspace - workspace record, optionally carrying `status()`.
 * @param directory - directory path resolved by {@link workspaceDirectory}.
 * @param isDirectory - filesystem check supplied by the host side.
 * @returns `'ok'` or `'missing-dir'`.
 */
export async function workspaceDirectoryStatus(
  workspace: { status?(): Promise<'ok' | 'missing-dir'> },
  directory: string | undefined,
  isDirectory: DirectoryCheck,
): Promise<'ok' | 'missing-dir'> {
  if (typeof workspace.status === 'function') return workspace.status()
  return directory !== undefined && isDirectory(directory) ? 'ok' : 'missing-dir'
}
