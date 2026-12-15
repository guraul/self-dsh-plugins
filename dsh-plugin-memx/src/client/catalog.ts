/**
 * 运行时模型目录的读取适配：把 DSH 两代模型目录接口收成一个函数。
 *
 * - 0.3.0+：`remote.models.catalog()`（返回连接层结果包络 `{ ok, value | error }`）；
 * - 0.2.x：`remote.session.modelCatalog()`（直接返回目录对象）。
 *
 * 新接口存在时优先用它；新命名空间缺席（旧宿主）才回退旧接口。两者都缺时抛错，
 * 由设置页把它显示成「运行时目录读取失败：…」。
 */
import type { MemxModelCatalog } from './MemorySettings.js'

/** 0.3.0+ 的 `remote.models` 命名空间（只声明实际消费的 catalog 方法）。 */
export interface RemoteModelsFace {
  catalog?: () => Promise<unknown>
}

/** 旧宿主（0.2.x）的 `remote.session` 面。 */
export interface LegacySessionFace {
  modelCatalog?: () => Promise<MemxModelCatalog>
}

/** `remote.models.catalog()` 的连接层结果包络。 */
type CatalogEnvelope =
  | { ok: true; value?: MemxModelCatalog }
  | { ok: false; error?: string | { message?: string } }

/** 读取运行时模型目录。 */
export function resolveModelCatalog(
  remoteModels: RemoteModelsFace | undefined,
  legacySession: LegacySessionFace | undefined,
): Promise<MemxModelCatalog> {
  if (typeof remoteModels?.catalog === 'function') {
    return remoteModels.catalog().then((raw) => {
      const result = raw as CatalogEnvelope
      if (result?.ok === true) return result.value ?? {}
      const error = result?.error
      throw new Error(typeof error === 'string' ? error : error?.message ?? '模型目录响应格式不支持')
    })
  }
  if (typeof legacySession?.modelCatalog === 'function') return legacySession.modelCatalog()
  return Promise.reject(new Error('当前 DSH 版本没有可用的模型目录接口'))
}
