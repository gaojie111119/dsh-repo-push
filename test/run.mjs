// 零依赖测试：单进程顺序执行，不 spawn 子进程（受限沙箱里 node --test 的子进程同样会被拒）。
// 运行：node test/run.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  allowedRoots,
  assertAllowed,
  assertTransportAllowed,
  globToRegExp,
  isInside,
  isTrustedRepo,
  isWhitelisted,
  matchesPattern,
  normalizeConfig,
  realOrResolved,
  resolveInsideWorkspace,
  resolveRemote,
  resolveRepo,
  resolveRoot,
  validatePaths,
} from '../lib/config.js'
import { classifyFailure, describeFailure, findFallbackGit, gitEnv, nativeSshPath } from '../lib/git.js'
import { apply, createSyncTool } from '../lib/index.js'
import { pruneRemote, resolveBase, validatePruneArgs } from '../lib/prune.js'
import { assertMirrorArgs, mirrorPush, pushBranch, synchronize } from '../lib/push.js'
import {
  createProgressTap,
  findUnsafeConfigKey,
  isSshPipeFailure,
  parseConfigList,
  resolveSshKey,
  runTransport,
  safeGitArgs,
  sshCommandWithKey,
  validateRefName,
  validateSource,
} from '../lib/transport.js'

const cases = []
const test = (name, fn) => cases.push({ name, fn })
const win = process.platform === 'win32'
// 构造"绝对且在工作区之外"的路径：'C:/x' 在 POSIX 上是相对路径，会落回工作区内。
const external = (name) => path.join(os.tmpdir(), `dsh-repo-push-${name}`)

// 假 git：按「参数拼成的命令」回放结果，并记录每次调用的参数。
// 这样能核对推送命令与顺序，又不必 spawn 子进程。
function fakeGit(responses = {}) {
  const calls = []
  const run = async (repo, args, options) => {
    calls.push({ repo, args, options })
    const key = args.join(' ')
    const found = Object.hasOwn(responses, key)
      ? responses[key]
      : typeof responses.match === 'function'
        ? responses.match(repo, args, options)
        : typeof responses.default === 'function'
          ? responses.default(repo, args, options)
          : responses.default ?? { code: 0, stdout: '', stderr: '' }
    if (!found) return { code: 0, stdout: '', stderr: '' }
    return typeof found === 'function' ? found(args) : found
  }
  return { calls, run }
}

test('normalizeConfig: 空配置给出默认值', () => {
  const { config, errors } = normalizeConfig(undefined)
  assert.deepEqual(errors, [])
  assert.deepEqual(config.repos, [])
  assert.deepEqual(config.remotes, ['origin'])
  assert.equal(config.remote, 'origin')
  assert.equal(config.allowPush, true)
  assert.equal(config.timeoutMs, 120_000)
  assert.equal(config.gitPath, 'git')
})

test('normalizeConfig: repos 保留原始写法，不在加载时解析', () => {
  const { config, errors } = normalizeConfig({ repos: [' docs ', 'C:/docs'] })
  assert.deepEqual(errors, [])
  assert.deepEqual(config.repos, ['docs', 'C:/docs'])
})

test('resolveRoot: 绝对路径原样，相对路径跟随会话工作区', () => {
  const exec = { agent: { session: { header: { cwd: 'C:/work' } } } }
  assert.equal(resolveRoot(path.resolve('C:/docs'), exec), path.resolve('C:/docs'))
  assert.equal(resolveRoot('docs', exec), path.resolve('C:/work/docs'))
  assert.equal(resolveRoot('docs', {}), undefined)
})

test('allowedRoots: 相对根只在当前工作区存在时生效', () => {
  const here = { agent: { session: { header: { cwd: process.cwd() } } } }
  const { config } = normalizeConfig({ repos: ['test', 'nope'] })
  assert.deepEqual(allowedRoots(config, here), [path.resolve('test')])
})

test('allowedRoots: 绝对根不受存在性影响', () => {
  const here = { agent: { session: { header: { cwd: process.cwd() } } } }
  const missing = path.resolve('C:/definitely/missing')
  const { config } = normalizeConfig({ repos: [missing] })
  assert.deepEqual(allowedRoots(config, here), [missing])
})

test('resolveRepo: 默认取工作区内的唯一可用根（多工作区共用一份配置）', () => {
  const here = { agent: { session: { header: { cwd: process.cwd() } } } }
  const { config } = normalizeConfig({ repos: ['test', 'nope'], allowDefaultRepo: true })
  assert.equal(resolveRepo(undefined, here, config), path.resolve('test'))
})

test('resolveRepo: 唯一根但不在当前工作区内时不猜', () => {
  const here = { agent: { session: { header: { cwd: process.cwd() } } } }
  const { config } = normalizeConfig({ repos: [external('docs')], allowDefaultRepo: true })
  assert.throws(() => resolveRepo(undefined, here, config), /都与当前工作区无关/)
})

test('resolveRepo: 多个根且都不含工作区时要求显式指定', () => {
  const here = { agent: { session: { header: { cwd: process.cwd() } } } }
  const { config } = normalizeConfig({ repos: [external('a'), external('b')], allowDefaultRepo: true })
  assert.throws(() => resolveRepo(undefined, here, config), /都与当前工作区无关/)
})

test('resolveRepo: 多个根但工作区落在其中一个根内时用工作区', () => {
  const here = { agent: { session: { header: { cwd: process.cwd() } } } }
  const { config } = normalizeConfig({ repos: [process.cwd(), external('b')], allowDefaultRepo: true })
  assert.equal(resolveRepo(undefined, here, config), realOrResolved(process.cwd()))
})

test('resolveRepo: 优先选工作区内的那个根，而不是无关的绝对根', () => {
  const here = { agent: { session: { header: { cwd: process.cwd() } } } }
  const { config } = normalizeConfig({ repos: [path.join(process.cwd(), 'test'), external('unrelated')], allowDefaultRepo: true })
  assert.equal(resolveRepo(undefined, here, config), path.join(process.cwd(), 'test'))
})

test('resolveRoot: ~ 展开到用户目录', () => {
  assert.equal(resolveRoot('~/.dsh', {}), realOrResolved(path.join(os.homedir(), '.dsh')))
})

test('globToRegExp: ** 跨目录，* 不跨目录', () => {
  assert.equal(globToRegExp('**/*-notes').test('docs/team-notes'), true)
  assert.equal(globToRegExp('**/*-notes').test('team-notes'), true)
  assert.equal(globToRegExp('**/*-notes').test('docs/other'), false)
  assert.equal(globToRegExp('docs/*').test('docs/a/b'), false)
})

test('matchesPattern: 相对模式按工作区相对路径匹配，不允许越出工作区', () => {
  const here = { agent: { session: { header: { cwd: path.resolve('C:/work') } } } }
  assert.equal(matchesPattern(path.resolve('C:/work/docs/team-notes'), '**/*-notes', here), true)
  assert.equal(matchesPattern(path.resolve('C:/work/team-notes'), '**/*-notes', here), true)
  assert.equal(matchesPattern(path.resolve('C:/other/team-notes'), '**/*-notes', here), false)
})

test('assertAllowed: patterns 命中即放行', () => {
  const here = { agent: { session: { header: { cwd: path.resolve('C:/work') } } } }
  const { config } = normalizeConfig({ patterns: ['**/*-notes'] })
  assert.doesNotThrow(() => assertAllowed(path.resolve('C:/work/docs/team-notes'), config, here))
  assert.throws(() => assertAllowed(path.resolve('C:/work/src'), config, here), /不在允许清单内/)
})

test('normalizeConfig: sync 默认 ff-only，非法值记错误', () => {
  assert.equal(normalizeConfig({}).config.sync, 'ff-only')
  assert.equal(normalizeConfig({ sync: 'rebase' }).config.sync, 'rebase')
  assert.equal(normalizeConfig({ sync: 'none' }).config.sync, 'none')
  const { errors } = normalizeConfig({ sync: 'merge' })
  assert.equal(errors.length, 1)
  assert.ok(errors[0].includes('sync'))
})

test('normalizeConfig: remotes 去空去重，保留书写顺序', () => {
  const { config, errors } = normalizeConfig({ remotes: [' github ', '', 'origin', 'github'] })
  assert.deepEqual(errors, [])
  assert.deepEqual(config.remotes, ['github', 'origin'])
})

test('normalizeConfig: remote 名必须是安全字符，且落在 remotes 内', () => {
  const bad = normalizeConfig({ remotes: ['origin', 'bad name'] })
  assert.ok(bad.errors.some((e) => e.includes('不合法')), bad.errors.join('；'))
  const empty = normalizeConfig({ remotes: [] })
  assert.ok(empty.errors.some((e) => e.includes('至少')), empty.errors.join('；'))
  const missing = normalizeConfig({ remote: 'github' })
  assert.ok(missing.errors.some((e) => e.includes('必须在 remotes 中')), missing.errors.join('；'))
  const ok = normalizeConfig({ remote: 'github', remotes: ['origin', 'github'] })
  assert.deepEqual(ok.errors, [])
  assert.equal(ok.config.remote, 'github')
})

test('resolveRemote: 默认用 config.remote，只接受 remotes 里的名字（其余由 execute 转 invalid-args）', () => {
  const { config } = normalizeConfig({ remotes: ['origin', 'github'] })
  assert.equal(resolveRemote(undefined, config), 'origin')
  assert.equal(resolveRemote(' github ', config), 'github')
  assert.throws(() => resolveRemote('upstream', config), /不在允许清单内/)
  assert.throws(() => resolveRemote('--upload-pack=evil', config), /不合法/)
})

test('normalizeConfig: 非法值只记错误，不抛异常', () => {
  const { errors } = normalizeConfig({ repos: 'not-an-array', timeoutMs: -1, allowPush: 'yes', remote: '  ' })
  assert.equal(errors.length, 4)
  assert.ok(errors.some((e) => e.includes('repos')))
  assert.ok(errors.some((e) => e.includes('timeoutMs')))
  assert.ok(errors.some((e) => e.includes('allowPush')))
  assert.ok(errors.some((e) => e.includes('remote')))
})

test('normalizeConfig: 非对象配置直接报错', () => {
  const { errors } = normalizeConfig(['x'])
  assert.equal(errors.length, 1)
})

test('allowedRoots: 未配置 repos 时退化为会话工作区', () => {
  const { config } = normalizeConfig({})
  const exec = { agent: { session: { header: { cwd: 'C:/work' } } } }
  assert.deepEqual(allowedRoots(config, exec), [path.resolve('C:/work')])
  assert.deepEqual(allowedRoots(config, {}), [])
})

test('resolveRepo: 默认关闭时不给 repo 直接报错', () => {
  const exec = { agent: { session: { header: { cwd: 'C:/work' } } } }
  const { config } = normalizeConfig({})
  assert.equal(config.allowDefaultRepo, false)
  assert.throws(() => resolveRepo(undefined, exec, config), /必须显式指定 repo/)
})

test('resolveRepo: 相对路径按会话工作区解析', () => {
  const { config } = normalizeConfig({})
  const exec = { agent: { session: { header: { cwd: 'C:/work' } } } }
  assert.equal(resolveRepo('docs', exec, config), path.resolve('C:/work/docs'))
})

test('resolveRepo: defaultRepo 优先于会话工作区', () => {
  // 用 path.resolve 构造绝对路径：'C:/…' 在 POSIX 上不是绝对路径，直接写字面量会跨平台失败。
  const defaultRepo = path.resolve('C:/docs-repo')
  const { config } = normalizeConfig({ defaultRepo, allowDefaultRepo: true })
  const exec = { agent: { session: { header: { cwd: path.resolve('C:/work') } } } }
  assert.equal(resolveRepo(undefined, exec, config), defaultRepo)
})

test('assertAllowed: 白名单外的仓库被拒', () => {
  const allowed = path.resolve('C:/allowed')
  const { config } = normalizeConfig({ repos: [allowed] })
  const exec = { agent: { session: { header: { cwd: path.resolve('C:/work') } } } }
  assert.doesNotThrow(() => assertAllowed(path.resolve(allowed, 'repo'), config, exec))
  assert.throws(() => assertAllowed(path.resolve('C:/other/repo'), config, exec), /不在允许清单内/)
})

test('isInside: 前缀相似但不是子目录不算命中', () => {
  assert.equal(isInside(path.resolve('/x/repo'), path.resolve('/x/repo')), true)
  assert.equal(isInside(path.resolve('/x/repo/sub'), path.resolve('/x/repo')), true)
  assert.equal(isInside(path.resolve('/x/repo-evil'), path.resolve('/x/repo')), false)
})

test('isInside: Windows 上路径大小写不敏感', () => {
  if (!win) return
  assert.equal(isInside(path.resolve('C:/Docs/Repo'), path.resolve('c:/docs')), true)
})

test('isInside: Windows 上正反斜杠混用也能判定（git 回的是正斜杠）', () => {
  if (!win) return
  assert.equal(isInside('C:/work/repo/a.md', 'C:\\work\\repo'), true)
  assert.equal(isInside('C:\\work\\repo\\a.md', 'C:/work/repo/'), true)
})

test('validatePaths: 拒绝绝对路径与越界路径', () => {
  const root = path.resolve('C:/repo')
  assert.deepEqual(validatePaths(root, ['skills/a.md', 'skills/a.md']), ['skills/a.md'])
  assert.throws(() => validatePaths(root, [path.resolve('C:/repo/a.md')]), /相对路径/)
  assert.throws(() => validatePaths(root, ['../escape.md']), /越出仓库/)
  assert.throws(() => validatePaths(root, ['']), /空值/)
})

test('classifyFailure: 常见错误归类', () => {
  assert.equal(classifyFailure({ code: 128, stdout: '', stderr: 'Permission denied (publickey).' }), 'auth')
  assert.equal(classifyFailure({ code: 128, stdout: '', stderr: 'fatal: unable to access: Could not resolve host: github.com' }), 'network')
  assert.equal(classifyFailure({ code: 1, stdout: '', stderr: '! [rejected] main -> main (non-fast-forward)' }), 'non-fast-forward')
  assert.equal(classifyFailure({ code: null, stdout: '', stderr: '', spawnError: 'ENOENT' }), 'spawn-failed')
  assert.equal(classifyFailure({ code: 1, stdout: '', stderr: '', timedOut: true }), 'timeout')
  assert.equal(classifyFailure({ code: 1, stdout: '', stderr: 'something else' }), 'git-failed')
})

test('describeFailure: 取 stderr 末三行', () => {
  const text = describeFailure({ code: 1, stdout: '', stderr: 'a\nb\nc\nd' })
  assert.equal(text, 'b / c / d')
  assert.equal(describeFailure({ code: null, stdout: '', stderr: '', spawnError: 'ENOENT' }), '无法启动 git：ENOENT')
})

test('gitEnv: Windows 上补原生 OpenSSH 且禁止交互提示', () => {
  const env = gitEnv()
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  if (win && process.env.SystemRoot) {
    assert.ok(env.GIT_SSH.endsWith('ssh.exe'))
    assert.equal(env.GIT_SSH_VARIANT, 'ssh')
  }
})

test('gitEnv: Windows 清掉 GIT_SSH_COMMAND，并支持删除覆盖项', () => {
  const env = gitEnv({ GIT_SSH_COMMAND: 'ssh -o Foo=bar', GIT_REPO_PUSH_DROP: undefined })
  assert.equal('GIT_REPO_PUSH_DROP' in env, false)
  if (win && nativeSshPath()) {
    assert.ok(env.GIT_SSH.endsWith('ssh.exe'))
    assert.equal(env.GIT_SSH_VARIANT, 'ssh')
    assert.equal('GIT_SSH_COMMAND' in env, false)
  }
})

test('findFallbackGit: Windows 上按约定顺序探测客户端自带 git', () => {
  if (!win) return
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-gitprobe-'))
  try {
    const local = path.join(root, 'Local')
    const forkGit = path.join(local, 'Fork', 'gitInstance', '2.50.0', 'cmd', 'git.exe')
    fs.mkdirSync(path.dirname(forkGit), { recursive: true })
    fs.writeFileSync(forkGit, '')
    const env = { LOCALAPPDATA: local, ProgramFiles: path.join(root, 'PF') }
    assert.equal(findFallbackGit(env), forkGit)
    fs.rmSync(forkGit, { force: true })
    const desktopGit = path.join(local, 'GitHubDesktop', 'app-3.5', 'resources', 'app', 'git', 'cmd', 'git.exe')
    fs.mkdirSync(path.dirname(desktopGit), { recursive: true })
    fs.writeFileSync(desktopGit, '')
    assert.equal(findFallbackGit(env), desktopGit)
    assert.equal(findFallbackGit({ LOCALAPPDATA: path.join(root, 'none'), ProgramFiles: path.join(root, 'none') }), undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pushBranch: 默认 remote=origin，命令与 0.2.x 一致', async () => {
  const { config } = normalizeConfig({})
  const remote = resolveRemote(undefined, config)
  const { calls, run } = fakeGit({
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': { code: 0, stdout: 'origin/main\n', stderr: '' },
    'push origin main': { code: 0, stdout: 'abc1234..def5678  main -> main', stderr: '' },
  })
  const result = await pushBranch('/repo', 'main', remote, {}, run)
  assert.equal(result.pushed, true)
  assert.deepEqual(calls.map((call) => call.args), [
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    ['push', 'origin', 'main'],
  ])
})

test('pushBranch: 首次推送保留 -u，并使用指定的 remote', async () => {
  const { config } = normalizeConfig({ remote: 'mirror', remotes: ['origin', 'mirror'] })
  const remote = resolveRemote('mirror', config)
  const { calls, run } = fakeGit({
    'rev-parse --abbrev-ref --symbolic-full-name @{u}': { code: 128, stdout: '', stderr: 'fatal: no upstream configured' },
  })
  const result = await pushBranch('/repo', 'main', remote, {}, run)
  assert.equal(result.pushed, true)
  assert.deepEqual(calls[1].args, ['push', '-u', 'mirror', 'main'])
})

test('synchronize: fetch 使用选中的 remote', async () => {
  const { config } = normalizeConfig({})
  const { calls, run } = fakeGit({
    'fetch --no-tags mirror main': { code: 0, stdout: '', stderr: '' },
    'rev-list --left-right --count HEAD...FETCH_HEAD': { code: 0, stdout: '0\t0\n', stderr: '' },
  })
  const result = await synchronize('/repo', 'main', 'mirror', config, {}, run)
  assert.equal(result.ok, true)
  assert.deepEqual(calls[0].args, ['fetch', '--no-tags', 'mirror', 'main'])
})

test('synchronize: sync=none 不执行任何 git 命令', async () => {
  const { config } = normalizeConfig({ sync: 'none' })
  const { calls, run } = fakeGit()
  const result = await synchronize('/repo', 'main', 'origin', config, {}, run)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 0)
})

test('mirrorPush: 先 --all 再 --tags，成功返回 mirrored', async () => {
  const { calls, run } = fakeGit()
  const result = await mirrorPush('/repo', 'mirror', {}, run)
  assert.deepEqual(calls.map((call) => call.args), [
    ['push', 'mirror', '--all'],
    ['push', 'mirror', '--tags'],
  ])
  assert.equal(result.action, 'mirrored')
  assert.equal(result.remote, 'mirror')
  assert.equal(result.pushed, true)
})

test('mirrorPush: 第一条失败即停，不再推 tags', async () => {
  const { calls, run } = fakeGit({
    'push mirror --all': { code: 128, stdout: '', stderr: 'fatal: could not read from remote repository.' },
  })
  const result = await mirrorPush('/repo', 'mirror', {}, run)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'auth')
  assert.equal(calls.length, 1)
})

test('assertMirrorArgs: 拒绝 paths / message / branch / push=false', () => {
  assert.doesNotThrow(() => assertMirrorArgs({ mirror: true, paths: [], message: '  ' }))
  assert.throws(() => assertMirrorArgs({ paths: ['a.md'] }), /paths/)
  assert.throws(() => assertMirrorArgs({ message: 'docs: x' }), /message/)
  assert.throws(() => assertMirrorArgs({ branch: 'main' }), /branch/)
  assert.throws(() => assertMirrorArgs({ push: false }), /push=false/)
})

// 用假 ctx 捕获注册的工具定义，验证参数校验确实在工具层生效，且失败前不跑 git。
function captureTools(config, extra = {}) {
  const definitions = new Map()
  const ctx = {
    tools: {
      register(value) {
        definitions.set(value.name, value)
        return () => definitions.delete(value.name)
      },
    },
    ...extra,
  }
  apply(ctx, config)
  return definitions
}

function captureTool(config) {
  return captureTools(config).get('repo_push')
}

test('repo_push: mirror 拒绝 paths / message，返回 invalid-args', async () => {
  const tool = captureTool({})
  const withPaths = await tool.execute({ repo: 'x', mirror: true, paths: ['a.md'] }, {})
  assert.equal(withPaths.ok, false)
  assert.equal(withPaths.code, 'invalid-args')
  assert.match(withPaths.detail, /paths/)
  const withMessage = await tool.execute({ repo: 'x', mirror: true, message: 'docs: x' }, {})
  assert.equal(withMessage.code, 'invalid-args')
  assert.match(withMessage.detail, /message/)
})

test('repo_push: remote 不在 remotes 中返回 invalid-args', async () => {
  const tool = captureTool({ remotes: ['origin'] })
  const result = await tool.execute({ repo: 'x', remote: 'github' }, {})
  assert.equal(result.ok, false)
  assert.equal(result.code, 'invalid-args')
  assert.match(result.detail, /不在允许清单内/)
})

test('repo_push: 配置错误返回 invalid-config，且不跑 git', async () => {
  const tool = captureTool({ remote: 'github' })
  const result = await tool.execute({ repo: 'x' }, {})
  assert.equal(result.ok, false)
  assert.equal(result.code, 'invalid-config')
  assert.match(result.detail, /remotes/)
})

test('repo_push: mirror 需要 allowPush=true', async () => {
  const tool = captureTool({ allowPush: false })
  const result = await tool.execute({ repo: 'x', mirror: true }, {})
  assert.equal(result.code, 'invalid-args')
  assert.match(result.detail, /allowPush/)
})

test('resolveBase: 默认 main，只接受安全的分支名', () => {
  assert.equal(resolveBase(undefined), 'main')
  assert.equal(resolveBase(' main '), 'main')
  assert.equal(resolveBase('release/1.0'), 'release/1.0')
  assert.throws(() => resolveBase('-x'), /不是合法的分支名/)
  assert.throws(() => resolveBase('a..b'), /不是合法的分支名/)
  assert.throws(() => resolveBase('a b'), /不是合法的分支名/)
  assert.throws(() => resolveBase(1), /必须是字符串/)
})

test('validatePruneArgs: 拒绝提交/推送/镜像/换分支，保留纯校验', () => {
  assert.doesNotThrow(() => validatePruneArgs({}))
  assert.doesNotThrow(() => validatePruneArgs({ push: false, paths: [], message: '  ' }))
  assert.throws(() => validatePruneArgs({ paths: ['a.md'] }), /paths/)
  assert.throws(() => validatePruneArgs({ message: 'docs: x' }), /message/)
  assert.throws(() => validatePruneArgs({ mirror: true }), /mirror/)
  assert.throws(() => validatePruneArgs({ branch: 'main' }), /branch/)
  assert.throws(() => validatePruneArgs({ push: true }), /push=true/)
})

const pruneArgs = { remote: 'origin', base: 'main', gitOptions: {} }
const pruneFetch = 'fetch --prune --no-tags origin +refs/heads/*:refs/remotes/origin/*'
const pruneShowRef = 'show-ref --verify --quiet refs/remotes/origin/fix/task'
const pruneBaseCheck = 'rev-parse --verify --quiet refs/remotes/origin/main'
const pruneAncestor = 'merge-base --is-ancestor refs/heads/fix/task refs/remotes/origin/main'
const pruneCherry = 'cherry refs/remotes/origin/main refs/heads/fix/task'
const pruneMergeBase = 'merge-base refs/remotes/origin/main refs/heads/fix/task'
const pruneChanged = 'diff --name-only --no-renames -z mb refs/heads/fix/task'
const pruneSame = 'diff --quiet refs/remotes/origin/main refs/heads/fix/task -- a.md'
const pruneAhead = 'rev-list --count refs/remotes/origin/main..refs/heads/fix/task'

test('pruneRemote: 远端分支已删且已合并（merge commit）', async () => {
  const { calls, run } = fakeGit({
    [pruneFetch]: { code: 0, stdout: '', stderr: '' },
    [pruneShowRef]: { code: 1, stdout: '', stderr: '' },
    [pruneBaseCheck]: { code: 0, stdout: 'basesha\n', stderr: '' },
    [pruneAncestor]: { code: 0, stdout: '', stderr: '' },
  })
  const result = await pruneRemote('/repo', 'fix/task', pruneArgs, run)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'prune-verified')
  assert.equal(result.merged, true)
  assert.equal(result.remoteBranchRemoved, true)
  assert.equal(result.mergeMethod, 'ancestor')
  assert.deepEqual(calls.map((call) => call.args), [
    ['fetch', '--prune', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*'],
    ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/fix/task'],
    ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'],
    ['merge-base', '--is-ancestor', 'refs/heads/fix/task', 'refs/remotes/origin/main'],
  ])
})

test('pruneRemote: 远端分支仍在时失败，不继续比较 base', async () => {
  const { calls, run } = fakeGit({
    [pruneFetch]: { code: 0, stdout: '', stderr: '' },
    [pruneShowRef]: { code: 0, stdout: 'refsha\n', stderr: '' },
  })
  const result = await pruneRemote('/repo', 'fix/task', pruneArgs, run)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'remote-branch-exists')
  assert.equal(result.remoteBranchRemoved, false)
  assert.equal(calls.length, 2)
})

test('pruneRemote: base 不存在时失败', async () => {
  const { run } = fakeGit({
    [pruneFetch]: { code: 0, stdout: '', stderr: '' },
    [pruneShowRef]: { code: 1, stdout: '', stderr: '' },
    [pruneBaseCheck]: { code: 128, stdout: '', stderr: 'fatal: Needed a single revision' },
  })
  const result = await pruneRemote('/repo', 'fix/task', pruneArgs, run)
  assert.equal(result.code, 'base-not-found')
})

test('pruneRemote: fetch 失败时用分类码，停止后续校验', async () => {
  const { calls, run } = fakeGit({
    [pruneFetch]: { code: 128, stdout: '', stderr: 'Permission denied (publickey).' },
  })
  const result = await pruneRemote('/repo', 'fix/task', pruneArgs, run)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'auth')
  assert.match(result.detail, /fetch --prune/)
  assert.equal(calls.length, 1)
})

test('pruneRemote: 未合并时失败并给出未进入 base 的提交数', async () => {
  const { run } = fakeGit({
    [pruneFetch]: { code: 0, stdout: '', stderr: '' },
    [pruneShowRef]: { code: 1, stdout: '', stderr: '' },
    [pruneBaseCheck]: { code: 0, stdout: 'basesha\n', stderr: '' },
    [pruneAncestor]: { code: 1, stdout: '', stderr: '' },
    [pruneCherry]: { code: 0, stdout: '+ deadbeef\n', stderr: '' },
    [pruneMergeBase]: { code: 0, stdout: 'mb\n', stderr: '' },
    [pruneChanged]: { code: 0, stdout: 'a.md\0', stderr: '' },
    [pruneSame]: { code: 1, stdout: '', stderr: '' },
    [pruneAhead]: { code: 0, stdout: '2\n', stderr: '' },
  })
  const result = await pruneRemote('/repo', 'fix/task', pruneArgs, run)
  assert.equal(result.code, 'branch-not-merged')
  assert.match(result.detail, /2 个提交/)
})

test('pruneRemote: 补丁等价（rebase / cherry-pick）也算已合并', async () => {
  const { calls, run } = fakeGit({
    [pruneFetch]: { code: 0, stdout: '', stderr: '' },
    [pruneShowRef]: { code: 1, stdout: '', stderr: '' },
    [pruneBaseCheck]: { code: 0, stdout: 'basesha\n', stderr: '' },
    [pruneAncestor]: { code: 1, stdout: '', stderr: '' },
    [pruneCherry]: { code: 0, stdout: '- deadbeef\n- cafebabe\n', stderr: '' },
  })
  const result = await pruneRemote('/repo', 'fix/task', pruneArgs, run)
  assert.equal(result.ok, true)
  assert.equal(result.mergeMethod, 'patch-equivalent')
  assert.equal(calls.length, 5)
})

test('pruneRemote: squash 合并按内容包含通过', async () => {
  const { run } = fakeGit({
    [pruneFetch]: { code: 0, stdout: '', stderr: '' },
    [pruneShowRef]: { code: 1, stdout: '', stderr: '' },
    [pruneBaseCheck]: { code: 0, stdout: 'basesha\n', stderr: '' },
    [pruneAncestor]: { code: 1, stdout: '', stderr: '' },
    [pruneCherry]: { code: 0, stdout: '+ deadbeef\n', stderr: '' },
    [pruneMergeBase]: { code: 0, stdout: 'mb\n', stderr: '' },
    [pruneChanged]: { code: 0, stdout: 'a.md\0', stderr: '' },
    [pruneSame]: { code: 0, stdout: '', stderr: '' },
  })
  const result = await pruneRemote('/repo', 'fix/task', pruneArgs, run)
  assert.equal(result.ok, true)
  assert.equal(result.mergeMethod, 'content')
})

test('repo_push: 注册参数包含 prune 与 base', () => {
  const tool = captureTool({})
  assert.equal(tool.parameters.properties.prune.type, 'boolean')
  assert.equal(tool.parameters.properties.base.type, 'string')
})

test('repo_push: prune 与提交/推送参数冲突时 invalid-args，不跑 git', async () => {
  const tool = captureTool({})
  for (const args of [
    { repo: 'x', prune: true, paths: ['a.md'] },
    { repo: 'x', prune: true, mirror: true },
    { repo: 'x', prune: true, branch: 'main' },
    { repo: 'x', prune: true, push: true },
  ]) {
    const result = await tool.execute(args, {})
    assert.equal(result.ok, false)
    assert.equal(result.code, 'invalid-args')
  }
  const nonBoolean = await tool.execute({ repo: 'x', prune: 'yes' }, {})
  assert.equal(nonBoolean.code, 'invalid-args')
  const baseOnly = await tool.execute({ repo: 'x', base: 'main' }, {})
  assert.equal(baseOnly.code, 'invalid-args')
})

// ---- repo_sync：传输权限、不可信仓库与进度 ----

const realTmp = realOrResolved(os.tmpdir())
const transportWorkspace = path.join(realTmp, 'dsh-repo-push-work')
const transportExec = { agent: { session: { header: { cwd: transportWorkspace } }, id: 'owner-1' } }

function transportConfig(overrides = {}) {
  const { config, errors } = normalizeConfig({
    repos: [path.join(realTmp, 'dsh-repo-push-trusted')],
    remotes: ['origin', 'mirror'],
    remote: 'origin',
    ...overrides,
  })
  assert.deepEqual(errors, [])
  return config
}

function repoGit(responses = {}) {
  const repoPath = path.join(transportWorkspace, 'repoA')
  return fakeGit({
    ...responses,
    match(repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoPath}\n`, stderr: '' }
      if (cmd.includes('rev-parse --absolute-git-dir')) return { code: 0, stdout: path.join(repoPath, '.git'), stderr: '' }
      if (Object.hasOwn(responses, cmd)) return responses[cmd]
      return { code: 0, stdout: '', stderr: '' }
    },
  })
}

test('normalizeConfig: fetchRoots / trustedRepos 默认空数组并校验', () => {
  const { config } = normalizeConfig({})
  assert.deepEqual(config.fetchRoots, [])
  assert.deepEqual(config.trustedRepos, [])
  const bad = normalizeConfig({ fetchRoots: 'x', trustedRepos: [1] })
  assert.ok(bad.errors.some((entry) => entry.includes('fetchRoots')))
  assert.ok(bad.errors.some((entry) => entry.includes('trustedRepos')))
})

test('trust 判定：白名单受信；工作区非白名单不可信；trustedRepos 显式授权', () => {
  const workspaceRepo = path.join(transportWorkspace, 'repoA')
  const trustedRoot = path.join(realTmp, 'dsh-repo-push-trusted')
  const config = transportConfig()
  assert.equal(isWhitelisted(path.join(trustedRoot, 'sub'), config, transportExec), true)
  assert.equal(isTrustedRepo(path.join(trustedRoot, 'sub'), config, transportExec), true)
  assert.equal(isWhitelisted(workspaceRepo, config, transportExec), false)
  assert.equal(isTrustedRepo(workspaceRepo, config, transportExec), false)
  assert.deepEqual(assertTransportAllowed(workspaceRepo, config, transportExec), { trusted: false })
  const withTrust = transportConfig({ trustedRepos: [workspaceRepo] })
  assert.equal(isTrustedRepo(workspaceRepo, withTrust, transportExec), true)
  assert.throws(() => assertTransportAllowed(path.join(realTmp, 'elsewhere'), config, transportExec), /传输允许范围/)
})

test('resolveInsideWorkspace: 拒绝越界与符号链接逃逸', () => {
  const inside = resolveInsideWorkspace('repoA', transportExec, 'dest')
  assert.ok(isInside(inside, transportWorkspace))
  assert.throws(() => resolveInsideWorkspace('../escape', transportExec, 'dest'), /会话工作区内/)
  assert.throws(() => resolveInsideWorkspace(path.resolve('/x/out'), transportExec, 'dest'), /会话工作区内/)
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-ws-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-out-'))
  try {
    const link = path.join(base, 'link')
    fs.symlinkSync(outside, link, win ? 'junction' : 'dir')
    assert.throws(
      () => resolveInsideWorkspace('link/repo', { agent: { session: { header: { cwd: base } } } }, 'dest'),
      /会话工作区内/,
    )
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('validateRefName / validateSource: 挡住选项注入与 ext:: 协议', () => {
  assert.equal(validateRefName(' main '), 'main')
  assert.equal(validateRefName('release/1.0'), 'release/1.0')
  assert.throws(() => validateRefName('--help'), /不是合法/)
  assert.throws(() => validateRefName('a..b'), /不是合法/)
  assert.equal(validateSource('https://example.com/a.git'), 'https://example.com/a.git')
  assert.throws(() => validateSource('ext::sh -c evil'), /ext::/)
  assert.throws(() => validateSource('fd::1'), /fd::/)
})

test('resolveSshKey / safeGitArgs: 显式私钥校验与 ssh 配置拼装', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-key-'))
  try {
    const keyFile = path.join(dir, 'id key.pem')
    fs.writeFileSync(keyFile, 'dummy')
    const key = resolveSshKey(keyFile, transportExec)
    assert.equal(key, realOrResolved(keyFile).replace(/\\/g, '/'))
    assert.equal(resolveSshKey(undefined, transportExec), '')
    assert.equal(resolveSshKey('  ', transportExec), '')
    assert.throws(() => resolveSshKey(path.join(dir, 'missing'), transportExec), /不存在/)
    assert.throws(() => resolveSshKey(dir, transportExec), /不是普通文件/)
    assert.throws(() => resolveSshKey('bad\nkey', transportExec), /换行/)
    assert.throws(() => resolveSshKey(123, transportExec), /必须是字符串/)
    assert.equal(defaultSshIncludesKey(safeGitArgs(key), key), true)
    assert.equal(defaultSshIncludesKey(safeGitArgs(), key), false)
    assert.match(sshCommandWithKey(key), /-o IdentitiesOnly=yes -o BatchMode=yes$/)
    const sshArg = safeGitArgs().find((arg) => String(arg).startsWith('core.sshCommand='))
    assert.equal(sshArg, 'core.sshCommand=ssh')
    assert.match(sshCommandWithKey(key), /^ssh -i /)
    assert.equal(resolveSshKey('id key.pem', { agent: { session: { header: { cwd: dir } } } }), key)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function defaultSshIncludesKey(args, key) {
  const entry = args.find((arg) => String(arg).startsWith('core.sshCommand='))
  if (!entry) return false
  return entry.includes(`-i "${key}"`) && entry.includes('IdentitiesOnly=yes') && entry.includes('BatchMode=yes')
}

test('parseConfigList / findUnsafeConfigKey: 识别可执行配置项，允许普通远端配置', () => {
  const entries = parseConfigList('remote.origin.url\nhttps://x\0core.hooksPath\nC:/evil\0remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0')
  assert.equal(findUnsafeConfigKey(entries), 'core.hooksPath')
  const safe = parseConfigList('remote.origin.url\nhttps://x\0remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0branch.main.remote\norigin\0')
  assert.equal(findUnsafeConfigKey(safe), undefined)
  const submodule = parseConfigList('submodule.s.update\n!evil\0')
  assert.equal(findUnsafeConfigKey(submodule), 'submodule.s.update')
  const submoduleSafe = parseConfigList('submodule.s.update\ncheckout\0')
  assert.equal(findUnsafeConfigKey(submoduleSafe), undefined)
})

test('createProgressTap: 解析 CR 进度并去掉 ANSI 转义', () => {
  const lines = []
  const tap = createProgressTap((line) => lines.push(line))
  tap('\u001b[32mReceiving objects: 10%', 'stderr')
  tap(' (1/10)\rReceiving objects: 20% (2/10)\r', 'stderr')
  tap('ignored stdout', 'stdout')
  assert.deepEqual(lines, ['Receiving objects: 10% (1/10)', 'Receiving objects: 20% (2/10)'])
})

test('runTransport clone: 安全配置前缀、目标在工作区内、非白名单标记不可信', async () => {
  const config = transportConfig()
  const { calls, run } = fakeGit({
    match(repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('clone')) return { code: 0, stdout: '', stderr: 'Cloning into repoA...' }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport({ action: 'clone', source: 'https://example.com/team/repoA.git', dest: 'repoA' }, transportExec, config, {}, { runGit: run })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'cloned')
  assert.equal(result.trusted, false)
  assert.match(result.detail, /不在白名单/)
  assert.equal(result.branch, 'main')
  const cloneCall = calls.find((call) => call.args.includes('clone'))
  assert.ok(cloneCall.args.includes('core.hooksPath=') || cloneCall.args.some((arg) => arg.startsWith('core.hooksPath=')))
  assert.ok(cloneCall.args.some((arg) => arg.startsWith('protocol.ext.allow=')))
  assert.ok(cloneCall.args.includes('--no-recurse-submodules'))
  assert.ok(cloneCall.args.includes('--progress'))
  assert.deepEqual(cloneCall.args.slice(-3), ['--', 'https://example.com/team/repoA.git', path.join(transportWorkspace, 'repoA')])
})

test('runTransport clone: partial 走 blob:none + no-checkout，并校验服务端已生效', async () => {
  const config = transportConfig()
  const { calls, run } = fakeGit({
    match(repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes(' clone ')) return { code: 0, stdout: '', stderr: 'Cloning into repoA...' }
      if (cmd.includes('config --get remote.origin.promisor')) return { code: 0, stdout: 'true\n', stderr: '' }
      if (cmd.includes('config --get remote.origin.partialclonefilter')) return { code: 0, stdout: 'blob:none\n', stderr: '' }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport({
    action: 'clone',
    source: 'ssh://git@example.com/team/repoA.git',
    dest: 'repoA',
    branch: 'snk',
    partial: true,
  }, transportExec, config, {}, { runGit: run })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'cloned')
  assert.match(result.detail, /部分克隆/)
  const cloneCall = calls.find((call) => call.args.includes('clone'))
  assert.ok(cloneCall.args.includes('--filter=blob:none'))
  assert.ok(cloneCall.args.includes('--no-checkout'))
  assert.ok(cloneCall.args.includes('--branch'))
  assert.ok(cloneCall.args.includes('snk'))
})

test('runTransport clone: singleBranch 传 --single-branch（可配 branch/partial）', async () => {
  const config = transportConfig()
  const { calls, run } = fakeGit({
    match(repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes(' clone ')) return { code: 0, stdout: '', stderr: 'Cloning into repoA...' }
      if (cmd.includes('config --get remote.origin.promisor')) return { code: 0, stdout: 'true\n', stderr: '' }
      if (cmd.includes('config --get remote.origin.partialclonefilter')) return { code: 0, stdout: 'blob:none\n', stderr: '' }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'ReleaseX\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport({
    action: 'clone',
    source: 'ssh://git@example.com/team/repoA.git',
    dest: 'repoSingle',
    branch: 'ReleaseX',
    singleBranch: true,
    partial: true,
  }, transportExec, config, {}, { runGit: run })
  assert.equal(result.ok, true)
  const cloneCall = calls.find((call) => call.args.includes('clone'))
  assert.ok(cloneCall.args.includes('--single-branch'))
  assert.ok(cloneCall.args.includes('--branch'))
  assert.ok(cloneCall.args.includes('ReleaseX'))
  assert.ok(cloneCall.args.includes('--filter=blob:none'))
  await assert.rejects(
    () => runTransport({ action: 'clone', source: 'https://example.com/x.git', dest: 'x', singleBranch: 'yes' }, transportExec, config, {}, { runGit: run }),
    /singleBranch 必须是布尔值/,
  )
})

test('runTransport clone: 远端不支持 partial 时返回可理解的 filter-unsupported', async () => {
  const config = transportConfig()
  const warned = fakeGit({
    match(repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes(' clone ')) {
        return { code: 0, stdout: '', stderr: 'warning: filtering not recognized by server, ignoring\nCloning into x...\n' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport({
    action: 'clone', source: 'https://example.com/x.git', dest: 'repoPartialWarn', partial: true,
  }, transportExec, config, {}, { runGit: warned.run })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'filter-unsupported')
  assert.match(result.detail, /部分克隆/)
  assert.match(result.detail, /GitLab\/GitHub/)
  assert.match(result.detail, /uploadpack\.allowFilter/)

  const notApplied = fakeGit({
    match(repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes(' clone ')) return { code: 0, stdout: '', stderr: 'Cloning into x...' }
      if (cmd.includes('config --get remote.origin.promisor')) return { code: 0, stdout: 'false\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result2 = await runTransport({
    action: 'clone', source: 'https://example.com/x.git', dest: 'repoPartialNotApplied', partial: true,
  }, transportExec, config, {}, { runGit: notApplied.run })
  assert.equal(result2.ok, false)
  assert.equal(result2.code, 'filter-unsupported')
})

test('runTransport clone: partial 传输中断返回 partial-clone-failed 并清理半成品', async () => {
  const config = transportConfig()
  const destName = 'repoPartialBroken'
  const destPath = path.join(transportWorkspace, destName)
  const fake = fakeGit({
    match(repo, args) {
      if (args.join(' ').includes(' clone ')) {
        fs.mkdirSync(destPath, { recursive: true })
        fs.writeFileSync(path.join(destPath, 'partial.tmp'), 'x')
        return {
          code: 128,
          stdout: '',
          stderr: 'Receiving objects:  98% (77348/78926), 6.07 MiB | 2.95 MiB/s\n'
            + 'remote: Total 78926 (delta 364), reused 843 (delta 276), pack-reused 77922\n'
            + 'fetch-pack: unexpected disconnect while reading sideband packet\n'
            + 'fatal: early EOF\nfatal: fetch-pack: invalid index-pack output\n',
        }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport({
    action: 'clone', source: 'ssh://git@example.com:8014/team/repoX.git', dest: destName, partial: true,
  }, transportExec, config, {}, { runGit: fake.run })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'partial-clone-failed')
  assert.match(result.detail, /部分克隆传输中断/)
  assert.match(result.detail, /GitLab\/GitHub/)
  assert.match(result.detail, /去掉 partial/)
  assert.match(result.detail, /unexpected disconnect/)
  assert.equal(fs.existsSync(destPath), false)
})

test('runTransport clone: 白名单内目标标记受信；越界目标/非空目录/非法源拒绝', async () => {
  const whitelistedDest = path.join(realTmp, 'dsh-repo-push-trusted', 'cloneB')
  const workspace = { agent: { session: { header: { cwd: path.join(realTmp, 'dsh-repo-push-trusted') } } } }
  const config = transportConfig()
  const { run } = fakeGit({
    match(_repo, args) {
      if (args.join(' ').includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport({ action: 'clone', source: 'https://example.com/repoB.git', dest: 'cloneB' }, workspace, config, {}, { runGit: run })
  assert.equal(result.ok, true)
  assert.equal(result.trusted, true)
  assert.equal(result.repo, realOrResolved(whitelistedDest))
  await assert.rejects(
    () => runTransport({ action: 'clone', source: 'https://example.com/x.git', dest: '../outside' }, transportExec, config, {}, { runGit: run }),
    /会话工作区内/,
  )
  await assert.rejects(
    () => runTransport({ action: 'clone', source: 'ext::sh -c evil', dest: 'x' }, transportExec, config, {}, { runGit: run }),
    /ext::/,
  )
})

test('runTransport clone: ssh 管道/variant 失败只重试一次；mkstemp 告警且退出 0 算成功', async () => {
  let cloneCalls = 0
  let retryOptions
  const { run } = fakeGit({
    match(_repo, args, options) {
      const cmd = args.join(' ')
      if (cmd.includes('clone')) {
        cloneCalls += 1
        if (cloneCalls === 1) {
          return { code: 128, stdout: '', stderr: "ssh variant 'simple' does not support setting port" }
        }
        retryOptions = options
        return {
          code: 0,
          stdout: '',
          stderr: 'hostfile_replace_entries: mkstemp: Permission denied\nCloning into repoC...',
        }
      }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport(
    { action: 'clone', source: 'ssh://git@example.com:8014/team/repoC.git', dest: 'repoC' },
    transportExec,
    transportConfig(),
    {},
    { runGit: run },
  )
  assert.equal(result.ok, true)
  assert.equal(result.action, 'cloned')
  assert.equal(cloneCalls, 2)
  assert.equal(retryOptions.extraEnv.GIT_SSH_VARIANT, 'ssh')
  assert.equal(retryOptions.extraEnv.GIT_SSH_COMMAND, undefined)
  assert.match(result.output, /mkstemp: Permission denied/)

  let authCalls = 0
  const auth = fakeGit({
    match(_repo, args) {
      if (args.join(' ').includes('clone')) {
        authCalls += 1
        return { code: 128, stdout: '', stderr: 'Permission denied (publickey).' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const denied = await runTransport(
    { action: 'clone', source: 'ssh://git@example.com:8014/team/repoD.git', dest: 'repoD' },
    transportExec,
    transportConfig(),
    {},
    { runGit: auth.run },
  )
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'auth')
  assert.equal(authCalls, 1)
  assert.equal(isSshPipeFailure({ code: 1, stderr: 'fatal: unable to fork' }), true)
  assert.equal(isSshPipeFailure({ code: 0, stderr: 'fatal: unable to fork' }), false)
})

test('runTransport clone: 显式 sshKey + branch 传递到 clone 与重试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-key-'))
  try {
    const keyFile = path.join(dir, 'id key.pem')
    fs.writeFileSync(keyFile, 'dummy')
    const key = resolveSshKey(keyFile, transportExec)
    let cloneCalls = 0
    const { calls, run } = fakeGit({
      match(_repo, args) {
        const cmd = args.join(' ')
        if (cmd.includes('clone')) {
          cloneCalls += 1
          if (cloneCalls === 1) {
            return { code: 128, stdout: '', stderr: "ssh variant 'simple' does not support setting port" }
          }
          return { code: 0, stdout: '', stderr: 'Cloning into repoKey...' }
        }
        if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'ReleaseX\n', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    const result = await runTransport(
      { action: 'clone', source: 'ssh://git@example.com:8014/yq1_server/earth.git', dest: 'repoKey', branch: 'ReleaseX', sshKey: keyFile },
      transportExec,
      transportConfig(),
      {},
      { runGit: run },
    )
    assert.equal(result.ok, true)
    assert.equal(result.action, 'cloned')
    assert.equal(result.branch, 'ReleaseX')
    const clones = calls.filter((call) => call.args.includes('clone'))
    assert.equal(clones.length, 2)
    for (const call of clones) {
      assert.ok(call.args.includes('--branch'))
      assert.ok(call.args.includes('ReleaseX'))
      assert.equal(defaultSshIncludesKey(call.args, key), true)
      assert.deepEqual(call.args.slice(-3), ['--', 'ssh://git@example.com:8014/yq1_server/earth.git', path.join(transportWorkspace, 'repoKey')])
    }
    assert.deepEqual(clones[1].args, clones[0].args)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runTransport fetch: 显式 sshKey 覆盖受信与不可信仓库的 ssh 命令', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-key-'))
  try {
    const keyFile = path.join(dir, 'id key.pem')
    fs.writeFileSync(keyFile, 'dummy')
    const key = resolveSshKey(keyFile, transportExec)

    const untrusted = repoGit()
    const r1 = await runTransport(
      { action: 'fetch', repo: path.join(transportWorkspace, 'repoA'), remote: 'origin', sshKey: keyFile },
      transportExec,
      transportConfig(),
      {},
      { runGit: untrusted.run },
    )
    assert.equal(r1.ok, true)
    const fetch1 = untrusted.calls.find((call) => call.args.includes('fetch'))
    assert.equal(defaultSshIncludesKey(fetch1.args, key), true)
    assert.ok(fetch1.args.includes('--upload-pack=git-upload-pack'))

    const trustedExec = { agent: { session: { header: { cwd: path.join(realTmp, 'dsh-repo-push-trusted') } } } }
    const trustedRepo = path.join(realTmp, 'dsh-repo-push-trusted', 'repoT')
    const trusted = fakeGit({
      match(_repo, args) {
        if (args.join(' ').includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${trustedRepo}\n`, stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    const r2 = await runTransport(
      { action: 'fetch', repo: 'repoT', remote: 'origin', sshKey: keyFile },
      trustedExec,
      transportConfig(),
      {},
      { runGit: trusted.run },
    )
    assert.equal(r2.ok, true)
    const fetch2 = trusted.calls.find((call) => call.args.includes('fetch'))
    assert.equal(fetch2.args[0], '-c')
    assert.equal(defaultSshIncludesKey(fetch2.args, key), true)
    assert.equal(fetch2.args.includes('--upload-pack=git-upload-pack'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runTransport clone: 目标已是 git 仓库时跳过并报告 HEAD（clone 幂等）', async () => {
  const dest = path.join(transportWorkspace, 'existingRepo')
  fs.mkdirSync(path.join(dest, '.git'), { recursive: true })
  fs.writeFileSync(path.join(dest, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const { calls, run } = fakeGit({
    match(_repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('log -1 --oneline')) return { code: 0, stdout: 'abc1234 initial\n', stderr: '' }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result = await runTransport(
    { action: 'clone', source: 'https://example.com/team/existing.git', dest: 'existingRepo' },
    transportExec,
    transportConfig(),
    {},
    { runGit: run },
  )
  assert.equal(result.ok, true)
  assert.equal(result.action, 'exists')
  assert.equal(result.branch, 'main')
  assert.match(result.detail, /已存在，跳过 clone/)
  assert.match(result.detail, /abc1234 initial/)
  assert.equal(calls.some((call) => call.args.includes('clone')), false)
})

test('runTransport fetch: 不可信仓库带安全前缀与 upload-pack 覆盖；可信仓库保持原命令', async () => {
  const untrusted = repoGit()
  const r1 = await runTransport({ action: 'fetch', repo: path.join(transportWorkspace, 'repoA'), remote: 'origin' }, transportExec, transportConfig(), {}, { runGit: untrusted.run })
  assert.equal(r1.ok, true)
  assert.equal(r1.trusted, false)
  const fetch1 = untrusted.calls.find((call) => call.args.includes('fetch'))
  assert.ok(fetch1.args.some((arg) => arg.startsWith('core.hooksPath=')))
  assert.ok(fetch1.args.some((arg) => arg === 'protocol.ext.allow=never'))
  assert.ok(fetch1.args.includes('--upload-pack=git-upload-pack'))
  assert.equal(untrusted.calls.some((call) => call.args.join(' ').includes('rev-parse --absolute-git-dir')), true)

  const trustedExec = { agent: { session: { header: { cwd: path.join(realTmp, 'dsh-repo-push-trusted') } } } }
  const trustedRepo = path.join(realTmp, 'dsh-repo-push-trusted', 'repoT')
  const trusted = fakeGit({
    match(_repo, args) {
      if (args.join(' ').includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${trustedRepo}\n`, stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const r2 = await runTransport({ action: 'fetch', repo: 'repoT', remote: 'origin', prune: true }, trustedExec, transportConfig(), {}, { runGit: trusted.run })
  assert.equal(r2.ok, true)
  assert.equal(r2.trusted, true)
  assert.equal(trusted.calls.some((call) => call.args.includes('config')), false)
  const fetch2 = trusted.calls.find((call) => call.args.includes('fetch'))
  assert.deepEqual(fetch2.args, ['fetch', '--progress', '--no-tags', '--prune', 'origin'])
})

test('runTransport fetch: 不可信仓库本地配置含 hooksPath 时拒绝且不执行 fetch', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-untrusted-'))
  try {
    fs.mkdirSync(path.join(repoDir, '.git'))
    fs.writeFileSync(path.join(repoDir, '.git', 'config'), '')
    const config = transportConfig()
    const exec = { agent: { session: { header: { cwd: repoDir } } } }
    const { calls, run } = fakeGit({
      match(_repo, args) {
        const cmd = args.join(' ')
        if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoDir}\n`, stderr: '' }
        if (cmd.includes('rev-parse --absolute-git-dir')) return { code: 0, stdout: path.join(repoDir, '.git'), stderr: '' }
        if (cmd.includes('config --file')) return { code: 0, stdout: 'core.hookspath\nC:/evil\0', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })
    const result = await runTransport({ action: 'fetch', repo: '.', remote: 'origin' }, exec, config, {}, { runGit: run })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'untrusted-config')
    assert.match(result.detail, /core\.hookspath/i)
    assert.equal(calls.some((call) => call.args.includes('fetch')), false)
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})

test('runTransport pull: ff-only 分叉拒绝；rebase 冲突 abort；成功 rebase', async () => {
  const repoPath = path.join(transportWorkspace, 'repoA')
  const base = {
    match(_repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoPath}\n`, stderr: '' }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const ff = fakeGit({
    ...base,
    match(_repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoPath}\n`, stderr: '' }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      if (cmd.includes('rev-list --left-right --count HEAD...FETCH_HEAD')) return { code: 0, stdout: '1\t2\n', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const r1 = await runTransport({ action: 'pull', repo: 'repoA' }, transportExec, transportConfig({ sync: 'ff-only' }), {}, { runGit: ff.run })
  assert.equal(r1.code, 'non-fast-forward')
  assert.equal(ff.calls.some((call) => call.args.includes('merge')), false)

  const conflict = fakeGit({
    match(_repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoPath}\n`, stderr: '' }
      if (cmd.includes('rev-parse --abbrev-ref HEAD')) return { code: 0, stdout: 'main\n', stderr: '' }
      if (cmd.includes('rev-list --left-right --count HEAD...FETCH_HEAD')) return { code: 0, stdout: '1\t1\n', stderr: '' }
      if (cmd.includes('rebase FETCH_HEAD')) return { code: 1, stdout: '', stderr: 'CONFLICT' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const r2 = await runTransport({ action: 'pull', repo: 'repoA' }, transportExec, transportConfig({ sync: 'rebase' }), {}, { runGit: conflict.run })
  assert.equal(r2.code, 'rebase-conflict')
  assert.equal(conflict.calls.some((call) => call.args.includes('--abort')), true)
})

test('runTransport ls-remote / archive / submodule / lfs 命令与权限', async () => {
  const ls = fakeGit({ default: { code: 0, stdout: 'abc\trefs/heads/main\n', stderr: '' } })
  const r1 = await runTransport({ action: 'ls-remote', source: 'https://example.com/a.git', branch: 'refs/heads/main' }, transportExec, transportConfig(), {}, { runGit: ls.run })
  assert.equal(r1.ok, true)
  assert.equal(r1.action, 'ls-remote')
  const lsCall = ls.calls[0]
  assert.deepEqual(lsCall.args.slice(-4), ['ls-remote', '--', 'https://example.com/a.git', 'refs/heads/main'])

  const ar = fakeGit({ default: { code: 0, stdout: '', stderr: '' } })
  const r2 = await runTransport({ action: 'archive', source: 'https://example.com/a.git', dest: 'out/a.tar', branch: 'main' }, transportExec, transportConfig(), {}, { runGit: ar.run })
  assert.equal(r2.action, 'archived')
  const arCall = ar.calls[0]
  assert.ok(arCall.args.includes('--remote=https://example.com/a.git'))
  assert.ok(arCall.args.includes(`--output=${path.join(transportWorkspace, 'out', 'a.tar')}`))
  await assert.rejects(
    () => runTransport({ action: 'archive', source: 'https://example.com/a.git', dest: '../x.tar', branch: 'main' }, transportExec, transportConfig(), {}, { runGit: ar.run }),
    /会话工作区内/,
  )

  const conf = fakeGit({
    match(_repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${path.join(transportWorkspace, 'repoA')}\n`, stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const r3 = await runTransport({ action: 'submodule-update', repo: 'repoA' }, transportExec, transportConfig(), {}, { runGit: conf.run })
  assert.equal(r3.action, 'submodules-updated')
  const subCall = conf.calls.find((call) => call.args.includes('submodule'))
  assert.ok(subCall.args.includes('submodule') && subCall.args.includes('--init') && subCall.args.includes('--recursive'))

  const lfs = fakeGit({
    match(_repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${path.join(transportWorkspace, 'repoA')}\n`, stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const r4 = await runTransport({ action: 'lfs-fetch', repo: 'repoA' }, transportExec, transportConfig(), {}, { runGit: lfs.run })
  assert.equal(r4.action, 'lfs-fetched')
  await assert.rejects(
    () => runTransport({ action: 'lfs-push', repo: 'repoA' }, transportExec, transportConfig(), {}, { runGit: lfs.run }),
    /lfs-push 需要仓库在白名单内/,
  )
  const trustedLfs = transportConfig({ repos: [path.join(transportWorkspace, 'repoA')] })
  const r5 = await runTransport({ action: 'lfs-push', repo: 'repoA' }, transportExec, trustedLfs, {}, { runGit: lfs.run })
  assert.equal(r5.action, 'lfs-pushed')
})

test('runTransport hydrate: 只补齐 pathsFile 中缺失 blob，服务端不支持时给出可理解信息', async () => {
  fs.mkdirSync(transportWorkspace, { recursive: true })
  const pathsFile = path.join(transportWorkspace, 'hydrate-paths.txt')
  fs.writeFileSync(pathsFile, 'src/A.java\nassets/x.prefab\n', 'utf8')
  const repoPath = path.join(transportWorkspace, 'repoA')
  const commit = 'a'.repeat(40)
  const b1 = 'b'.repeat(40)
  const b2 = 'c'.repeat(40)
  const config = transportConfig()
  let batchCheck = 0
  const responses = {
    match(repo, args, options) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoPath}\n`, stderr: '' }
      if (cmd.includes('rev-parse --absolute-git-dir')) return { code: 0, stdout: path.join(repoPath, '.git'), stderr: '' }
      if (cmd.includes(`rev-parse --verify ${commit}^{commit}`)) return { code: 0, stdout: `${commit}\n`, stderr: '' }
      if (cmd.includes(`ls-tree -r -z --full-tree ${commit}`)) {
        return {
          code: 0,
          stdout: `100644 blob ${b1}\tsrc/A.java\0` + `100644 blob ${b2}\tassets/x.prefab\0` + `100644 blob ${'d'.repeat(40)}\tother.txt\0`,
          stderr: '',
        }
      }
      if (cmd.includes('cat-file --batch-check')) {
        batchCheck += 1
        if (options?.extraEnv?.GIT_NO_LAZY_FETCH === '1' && batchCheck === 1) {
          return { code: 0, stdout: `${b1} missing\n${b2} missing\n`, stderr: '' }
        }
        return { code: 0, stdout: `${b1} blob 12\n${b2} blob 5\n`, stderr: '' }
      }
      if (cmd.includes('config --get remote.origin.promisor')) return { code: 0, stdout: 'true\n', stderr: '' }
      if (cmd.includes('cat-file --batch')) return { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const fake = fakeGit(responses)
  const result = await runTransport({
    action: 'hydrate', repo: '.', branch: commit, pathsFile: 'hydrate-paths.txt',
  }, transportExec, config, {}, { runGit: fake.run })
  assert.equal(result.ok, true)
  assert.equal(result.action, 'hydrated')
  assert.match(result.detail, /已补齐 2 个缺失 blob/)
  const lsCall = fake.calls.find((call) => call.args.includes('ls-tree'))
  assert.equal(lsCall.options.outputLimit >= 16 * 1024 * 1024, true)
  const lazyCall = fake.calls.find((call) => call.args.includes('cat-file') && call.args.includes('--batch'))
  assert.equal(lazyCall.options.extraEnv.GIT_NO_LAZY_FETCH, undefined)
  assert.equal(lazyCall.options.input, `${b1}\n${b2}\n`)

  // 服务端不支持 promisor/按需补齐
  batchCheck = 0
  const unsupported = fakeGit({
    match(repo, args, options) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoPath}\n`, stderr: '' }
      if (cmd.includes('rev-parse --absolute-git-dir')) return { code: 0, stdout: path.join(repoPath, '.git'), stderr: '' }
      if (cmd.includes(`rev-parse --verify ${commit}^{commit}`)) return { code: 0, stdout: `${commit}\n`, stderr: '' }
      if (cmd.includes('ls-tree')) return { code: 0, stdout: `100644 blob ${b1}\tsrc/A.java\0`, stderr: '' }
      if (cmd.includes('cat-file --batch-check')) {
        batchCheck += 1
        return { code: 0, stdout: `${b1} missing\n`, stderr: '' }
      }
      if (cmd.includes('config --get remote.origin.promisor')) return { code: 0, stdout: 'true\n', stderr: '' }
      if (cmd.includes('cat-file --batch')) {
        return { code: 1, stdout: '', stderr: 'fatal: Server does not allow request for unadvertised object\n' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result2 = await runTransport({
    action: 'hydrate', repo: '.', branch: commit, pathsFile: 'hydrate-paths.txt',
  }, transportExec, config, {}, { runGit: unsupported.run })
  assert.equal(result2.ok, false)
  assert.equal(result2.code, 'filter-unsupported')
  assert.match(result2.detail, /远端服务器需支持 Git 部分克隆/)

  // 非部分克隆仓库无法 hydrate
  const noPromisor = fakeGit({
    match(repo, args) {
      const cmd = args.join(' ')
      if (cmd.includes('rev-parse --show-toplevel')) return { code: 0, stdout: `${repoPath}\n`, stderr: '' }
      if (cmd.includes('rev-parse --absolute-git-dir')) return { code: 0, stdout: path.join(repoPath, '.git'), stderr: '' }
      if (cmd.includes(`rev-parse --verify ${commit}^{commit}`)) return { code: 0, stdout: `${commit}\n`, stderr: '' }
      if (cmd.includes('ls-tree')) return { code: 0, stdout: `100644 blob ${b1}\tsrc/A.java\0`, stderr: '' }
      if (cmd.includes('cat-file --batch-check')) return { code: 0, stdout: `${b1} missing\n`, stderr: '' }
      if (cmd.includes('config --get remote.origin.promisor')) return { code: 1, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const result3 = await runTransport({
    action: 'hydrate', repo: '.', branch: commit, pathsFile: 'hydrate-paths.txt',
  }, transportExec, config, {}, { runGit: noPromisor.run })
  assert.equal(result3.ok, false)
  assert.equal(result3.code, 'hydrate-unsupported')
  fs.rmSync(pathsFile, { force: true })
})

test('repo_sync: 已注册且 schema 精简；配置错误不跑 git', async () => {
  const tools = captureTools({ remote: 'github' })
  const sync = tools.get('repo_sync')
  assert.ok(sync)
  assert.ok(sync.description.length < 100)
  assert.deepEqual(Object.keys(sync.parameters.properties), ['action', 'repo', 'source', 'dest', 'remote', 'branch', 'prune', 'sshKey', 'partial', 'singleBranch', 'pathsFile'])
  assert.ok(Array.isArray(sync.parameters.properties.action.enum))
  const result = await sync.execute({ action: 'ls-remote', source: 'https://example.com/a.git' }, transportExec)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'invalid-config')
})

test('repo_sync: 有 jobs 时超时提升为后台 job 并返回 jobId 与最新进度', async () => {
  const config = transportConfig({ timeoutMs: 5 })
  const appended = []
  let progressLine = ''
  let hooks
  let removed = false
  let startedSpec
  const fakeJobs = {
    start(spec) {
      startedSpec = spec
      hooks = spec.run({
        append(text) { appended.push(text) },
        updateProgress(line) { progressLine = line },
      })
      return 'git-job-1'
    },
    async wait(id, timeoutMs) {
      assert.equal(id, 'git-job-1')
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { id, status: 'running' }
    },
    kill() {},
    remove() { removed = true },
  }
  const fakeTransport = (_args, _exec, _config, options) => new Promise((resolve) => {
    options.onProgress('Receiving objects: 50%')
    setTimeout(() => resolve({ ok: true, action: 'cloned', code: 'ok', repo: 'x', branch: 'main', remote: '', trusted: false, detail: 'done', output: '' }), 80)
  })
  const tool = createSyncTool(config, [], fakeJobs, fakeTransport)
  const result = await tool.execute({ action: 'clone', source: 'https://example.com/a.git', dest: 'a' }, transportExec)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'running')
  assert.equal(result.jobId, 'git-job-1')
  assert.equal(result.output, 'Receiving objects: 50%')
  assert.equal(removed, false)
  assert.equal(startedSpec.owner, 'owner-1')
  await hooks.done
  assert.equal(removed, false)
  assert.ok(appended[0].includes('repo_sync clone'))
  assert.ok(appended.some((line) => line.includes('[done] ok')))
  assert.equal(typeof progressLine, 'string')
})

test('repo_sync: 有 jobs 时快速完成直接返回结构化结果并移除临时 job', async () => {
  const config = transportConfig()
  let removed = false
  let donePromise
  const fakeJobs = {
    start(spec) {
      const hooks = spec.run({
        append() {},
        updateProgress() {},
      })
      donePromise = hooks.done
      return 'git-job-2'
    },
    async wait() {
      const outcome = await donePromise
      return { id: 'git-job-2', status: outcome.status }
    },
    kill() {},
    remove() { removed = true },
  }
  const fakeTransport = async () => ({ ok: true, action: 'fetched', code: 'ok', repo: 'r', branch: '', remote: 'origin', trusted: true, detail: '已 fetch origin', output: '' })
  const tool = createSyncTool(config, [], fakeJobs, fakeTransport)
  const result = await tool.execute({ action: 'fetch', repo: 'r' }, transportExec)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'fetched')
  assert.equal(removed, true)
})

let failed = 0
for (const { name, fn } of cases) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}\n     ${error?.message ?? error}`)
  }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`)
process.exit(failed === 0 ? 0 : 1)
