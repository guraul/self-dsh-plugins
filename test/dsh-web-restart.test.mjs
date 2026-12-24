import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..')
const SCRIPT_SRC = join(REPO_ROOT, 'ops', 'dsh-web-restart.sh')
const LABEL = 'com.deepseek.dsh-web.self-dsh-plugins'

async function writeExe(path, content) {
  await writeFile(path, content)
  await chmod(path, 0o755)
}

async function makeHarness({ printMode = 'exists', bootstrapFailTimes = 0, seedPlist = false, extraEnv = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-web-restart-test-'))
  const home = join(root, 'home')
  const stateDir = join(root, 'state')
  const fakeBin = join(root, 'fakebin')
  const opsDir = join(root, 'ops')
  const launchAgents = join(home, 'Library', 'LaunchAgents')
  await mkdir(launchAgents, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await mkdir(fakeBin, { recursive: true })
  await mkdir(opsDir, { recursive: true })

  const script = join(opsDir, 'dsh-web-restart.sh')
  await writeFile(script, await readFile(SCRIPT_SRC))
  await chmod(script, 0o755)

  if (seedPlist) {
    await writeFile(
      join(launchAgents, `${LABEL}.plist`),
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string></dict></plist>\n`,
    )
  }

  const callsLog = join(stateDir, 'calls.log')
  await writeFile(callsLog, '')

  const fakeLaunchctl = join(fakeBin, 'launchctl')
  await writeExe(
    fakeLaunchctl,
    `#!/bin/bash
set -u
state="\${FAKE_STATE_DIR}"
printf '%s\\n' "$*" >> "\${state}/calls.log"
cmd="\${1:-}"
case "\${cmd}" in
  print)
    mode="\${FAKE_PRINT_MODE:-exists}"
    case "\${mode}" in
      exists) exit 0 ;;
      gone) exit 1 ;;
      seq:*)
        seq="\${mode#seq:}"
        n=0
        if [ -f "\${state}/print.count" ]; then n="$(cat "\${state}/print.count")"; fi
        n=$((n + 1))
        printf '%s\\n' "\${n}" > "\${state}/print.count"
        val="$(printf '%s' "\${seq}" | tr ',' '\\n' | sed -n "\${n}p")"
        if [ -z "\${val}" ]; then val="$(printf '%s' "\${seq}" | tr ',' '\\n' | tail -n 1)"; fi
        if [ "\${val}" = "exists" ]; then exit 0; else exit 1; fi
        ;;
    esac
    exit 0
    ;;
  bootstrap)
    n=0
    if [ -f "\${state}/bootstrap.count" ]; then n="$(cat "\${state}/bootstrap.count")"; fi
    n=$((n + 1))
    printf '%s\\n' "\${n}" > "\${state}/bootstrap.count"
    fail="\${FAKE_BOOTSTRAP_FAIL_TIMES:-0}"
    if [ "\${n}" -le "\${fail}" ]; then
      printf 'Bootstrap failed: 5: Input/output error\\n' >&2
      exit 1
    fi
    exit 0
    ;;
  *) exit 0 ;;
esac
`,
  )

  await writeExe(join(fakeBin, 'curl'), '#!/bin/bash\nprintf 200\n')
  await writeExe(join(fakeBin, 'lsof'), '#!/bin/bash\nexit 0\n')
  await writeExe(join(fakeBin, 'ps'), '#!/bin/bash\nexit 0\n')

  const env = {
    ...process.env,
    HOME: home,
    NO_COLOR: '1',
    DSH_WEB_LAUNCHCTL: fakeLaunchctl,
    DSH_WEB_PS: join(fakeBin, 'ps'),
    DSH_WEB_LSOF: join(fakeBin, 'lsof'),
    DSH_WEB_CURL: join(fakeBin, 'curl'),
    DSH_WEB_CHMOD: '/bin/chmod',
    DSH_WEB_BOOTOUT_POLLS: '5',
    DSH_WEB_BOOTOUT_INTERVAL: '0',
    DSH_WEB_BOOTSTRAP_ATTEMPTS: '3',
    DSH_WEB_BOOTSTRAP_INTERVAL: '0',
    FAKE_STATE_DIR: stateDir,
    FAKE_PRINT_MODE: printMode,
    FAKE_BOOTSTRAP_FAIL_TIMES: String(bootstrapFailTimes),
    ...extraEnv,
  }

  return {
    root,
    home,
    launchAgents,
    script,
    env,
    run: (args = []) => spawnSync('bash', [script, ...args], { env, encoding: 'utf8', timeout: 10000 }),
    calls: async () => (await readFile(callsLog, 'utf8')).split('\n').filter(Boolean),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

test('默认路径（job 在管）只 kickstart -k，不 bootout/bootstrap', async (t) => {
  const h = await makeHarness({ printMode: 'exists' })
  t.after(() => h.cleanup())

  const r = h.run([])
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const calls = await h.calls()
  assert.ok(calls.some((line) => line.startsWith('kickstart -k ')), calls.join('\n'))
  assert.ok(!calls.some((line) => line.startsWith('bootout')), calls.join('\n'))
  assert.ok(!calls.some((line) => line.startsWith('bootstrap')), calls.join('\n'))
})

test('--reload-plist：job 未消失时持续等待，消失后才 bootstrap', async (t) => {
  const h = await makeHarness({ printMode: 'seq:exists,exists,gone', seedPlist: true })
  t.after(() => h.cleanup())

  const r = h.run(['--reload-plist'])
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const calls = await h.calls()
  assert.ok(calls[0].startsWith('bootout '), calls.join('\n'))
  const bootIdx = calls.findIndex((line) => line.startsWith('bootstrap '))
  assert.ok(bootIdx > 0, calls.join('\n'))
  const printsBeforeBoot = calls.slice(0, bootIdx).filter((line) => line.startsWith('print '))
  assert.equal(printsBeforeBoot.length, 3, calls.join('\n'))
  assert.match(calls[bootIdx], new RegExp(`^bootstrap gui/[0-9]+ .*${LABEL.replace(/\./g, '\\.')}\\.plist$`))
  assert.equal(calls.filter((line) => line.startsWith('bootstrap ')).length, 1)
})

test('--reload-plist：bootstrap 首次失败后重试成功', async (t) => {
  const h = await makeHarness({ printMode: 'gone', seedPlist: true, bootstrapFailTimes: 1 })
  t.after(() => h.cleanup())

  const r = h.run(['--reload-plist'])
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const calls = await h.calls()
  assert.equal(calls.filter((line) => line.startsWith('bootstrap ')).length, 2, calls.join('\n'))
})

test('--reload-plist：bootstrap 持续失败则非 0 退出', async (t) => {
  const h = await makeHarness({ printMode: 'gone', seedPlist: true, bootstrapFailTimes: 99 })
  t.after(() => h.cleanup())

  const r = h.run(['--reload-plist'])
  assert.notEqual(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const calls = await h.calls()
  assert.equal(calls.filter((line) => line.startsWith('bootstrap ')).length, 3, calls.join('\n'))
})

test('--reload-plist：等待 job 消失超时则非 0 且不 bootstrap', async (t) => {
  const h = await makeHarness({
    printMode: 'exists',
    seedPlist: true,
    extraEnv: { DSH_WEB_BOOTOUT_POLLS: '2' },
  })
  t.after(() => h.cleanup())

  const r = h.run(['--reload-plist'])
  assert.notEqual(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const calls = await h.calls()
  assert.ok(calls.some((line) => line.startsWith('bootout ')), calls.join('\n'))
  assert.ok(!calls.some((line) => line.startsWith('bootstrap')), calls.join('\n'))
})

test('--delay：主命令立即返回并加载 helper；helper 完成后清理临时 plist/job', async (t) => {
  const h = await makeHarness({ printMode: 'gone', seedPlist: true })
  t.after(() => h.cleanup())

  const started = Date.now()
  const r = h.run(['--delay', '2', '--reload-plist', '--force'])
  const elapsed = Date.now() - started
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  assert.ok(elapsed < 1500, `主命令应立即返回，实际耗时 ${elapsed}ms`)

  const callsAfterSchedule = await h.calls()
  assert.ok(!callsAfterSchedule.some((line) => line.startsWith('kickstart')), callsAfterSchedule.join('\n'))
  assert.equal(callsAfterSchedule.filter((line) => line.startsWith('bootstrap ')).length, 1, callsAfterSchedule.join('\n'))

  const entries = await readdir(h.launchAgents)
  const plistFiles = entries.filter((name) => /\.restart-delay-\d+\.plist$/.test(name))
  assert.equal(plistFiles.length, 1, entries.join('\n'))
  const plistPath = join(h.launchAgents, plistFiles[0])
  const helperLabel = plistFiles[0].replace(/\.plist$/, '')
  const helperDir = join(h.launchAgents, `.${helperLabel}.d`)
  const helperScript = join(helperDir, 'run.sh')
  assert.ok(existsSync(helperScript), '应生成 helper 脚本')

  const plistText = await readFile(plistPath, 'utf8')
  assert.match(plistText, new RegExp(`<string>${helperLabel.replace(/\./g, '\\.')}</string>`))
  const helperText = await readFile(helperScript, 'utf8')
  assert.match(helperText, /--reload-plist/)
  assert.match(helperText, /--force/)

  const helper = spawnSync('bash', [helperScript], { env: h.env, encoding: 'utf8', timeout: 15000 })
  assert.equal(helper.status, 0, `${helper.stdout}\n${helper.stderr}`)

  assert.ok(!existsSync(plistPath), 'helper 应删除临时 plist')
  assert.ok(!existsSync(helperDir), 'helper 应删除临时目录/脚本')
  const calls = await h.calls()
  assert.equal(calls.filter((line) => line.startsWith('bootstrap ')).length, 2, calls.join('\n'))
  assert.ok(
    calls.some((line) => line === `bootout gui/${process.getuid()}/${helperLabel}`),
    calls.join('\n'),
  )
  assert.ok(
    calls.some((line) => line === `bootout gui/${process.getuid()}/${LABEL}`),
    calls.join('\n'),
  )
})

test('--delay 非法参数明确报错且不排定重启', async (t) => {
  const h = await makeHarness({ printMode: 'exists' })
  t.after(() => h.cleanup())

  for (const args of [['--delay'], ['--delay', 'abc'], ['--delay', '0'], ['--delay', '-1'], ['--delay', '1', '--check']]) {
    const r = h.run(args)
    assert.notEqual(r.status, 0, `${args.join(' ')} 应报错`)
    assert.match(r.stderr, /--delay/, `${args.join(' ')} 应明确提到 --delay`)
  }
  const calls = await h.calls()
  assert.ok(!calls.some((line) => line.startsWith('bootstrap')), calls.join('\n'))
})

test('--check 纯只读：不写文件、不起停 job', async (t) => {
  const h = await makeHarness({ printMode: 'exists' })
  t.after(() => h.cleanup())

  const r = h.run(['--check'])
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const calls = await h.calls()
  assert.ok(calls.length > 0, '应调用 launchctl print 探测')
  assert.ok(calls.every((line) => line.startsWith('print ')), calls.join('\n'))
  assert.ok(!existsSync(join(h.root, '.dsh-web')), '--check 不应创建 .dsh-web 目录或日志')
  assert.ok(!existsSync(join(h.launchAgents, `${LABEL}.plist`)), '--check 不应写 plist')
})
