import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveModelCatalog } from '../src/client/catalog.ts'

const groups = [{ id: 'opencode-go', name: 'Go', models: [{ id: 'deepseek-v4.1-flash', name: 'Flash' }] }]

test('0.3.0：remote.models.catalog() 成功 → 解包 value', async () => {
  let calls = 0
  const remote = {
    models: {
      catalog: async () => {
        calls += 1
        return { ok: true, value: { groups, failures: [] } }
      },
    },
  }
  const legacy = { modelCatalog: async () => assert.fail('新接口可用时不该回退旧接口') }
  const result = await resolveModelCatalog(remote.models, legacy)
  assert.deepEqual(result, { groups, failures: [] })
  assert.equal(calls, 1)
})

test('0.3.0：catalog() 返回失败包络 → 抛出 error.message', async () => {
  const remote = { models: { catalog: async () => ({ ok: false, error: { code: 'llm/failed', message: 'provider 不可用' } }) } }
  await assert.rejects(() => resolveModelCatalog(remote.models, undefined), /provider 不可用/)
})

test('0.3.0：catalog() 返回字符串错误 → 原样抛出', async () => {
  const remote = { models: { catalog: async () => ({ ok: false, error: '连接断开' }) } }
  await assert.rejects(() => resolveModelCatalog(remote.models, undefined), /连接断开/)
})

test('旧宿主：无 remote.models → 回退 session.modelCatalog()', async () => {
  let calls = 0
  const legacy = {
    modelCatalog: async () => {
      calls += 1
      return { groups }
    },
  }
  assert.deepEqual(await resolveModelCatalog(undefined, legacy), { groups })
  assert.equal(calls, 1)
})

test('两者都缺 → 抛出明确错误', async () => {
  await assert.rejects(() => resolveModelCatalog(undefined, undefined), /没有可用的模型目录接口/)
})
