// v3.1 修复的回归锁：端口顺延 / hardenSafety 强制覆盖 / 首包门卫判定
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { portFree, findFreePort, ensureFreePort } from '../src/util/net.mjs'
import { hardenSafety, SAFETY_CATEGORIES } from '../src/layers/tame.mjs'
import { probeAndPipeForward } from '../src/layers/divert.mjs'
import { run as installRun } from '../src/cli/install.mjs'

const occupy = (port) => new Promise((resolve) => {
  const srv = createServer()
  srv.once('error', () => resolve(null))
  srv.listen(port, '127.0.0.1', () => resolve(srv))
})

test('端口：空着的端口 portFree=true，被占的 false', async () => {
  const free = await findFreePort(50950)
  assert.ok(free, '50950 附近应当有空闲端口')
  assert.equal(await portFree(free), true)
  const srv = await occupy(50980)
  if (srv) {
    assert.equal(await portFree(50980), false, '被占用时应判 false')
    srv.close()
  }
})

test('端口：ensureFreePort 在端口被占时顺延到新端口，且不写盘时只报告', async () => {
  const srv = await occupy(50990)
  if (!srv) return // 环境上 50990 被别的东西占着，跳过
  const cfg = { divert: { port: 50990 } }
  const r = await ensureFreePort(cfg, { apply: false })
  assert.equal(r.free, true)
  assert.equal(r.changed, true)
  assert.equal(r.previous, 50990)
  assert.ok(r.port > 50990)
  assert.equal(await portFree(r.port), true)
  srv.close()
})

test('端口：配置端口空闲时 changed=false 且端口不变', async () => {
  const free = await findFreePort(51010)
  const cfg = { divert: { port: free } }
  const r = await ensureFreePort(cfg, { apply: false })
  assert.equal(r.changed, false)
  assert.equal(r.port, free)
})

test('hardenSafety：客户端自带 safetySettings 时也要被强制覆盖成全类别 BLOCK_NONE', () => {
  const req = {
    safetySettings: [{ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }],
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  }
  hardenSafety({ request: req })
  assert.equal(req.safetySettings.length, SAFETY_CATEGORIES.length, '必须补齐全部类别')
  for (const s of req.safetySettings) {
    assert.equal(s.threshold, 'BLOCK_NONE', s.category + ' 阈值没打满')
  }
  assert.deepEqual(req.safetySettings.map((s) => s.category), SAFETY_CATEGORIES)
})

test('hardenSafety：请求里没有 safetySettings 时也要创建（老行为不回退）', () => {
  const body = { request: { contents: [] } }
  hardenSafety(body)
  assert.equal(body.request.safetySettings.length, SAFETY_CATEGORIES.length)
})

test('hardenSafety：直接传裸 request（不带 request 包裹）也能生效', () => {
  const bare = { contents: [] }
  hardenSafety(bare)
  assert.equal(bare.safetySettings.length, SAFETY_CATEGORIES.length)
})

test('install --apply：installLayers 不抛 ReferenceError（bundleChanged 作用域回归）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agarmor-v311-'))
  try {
    const cfg = {
      geminiHome: join(dir, '.gemini'),
      stateDir: join(dir, 'state'),
      profileDir: join(dir, 'profiles'),
      assetsDir: join(dir, 'assets'),
      divert: { port: 50100 },
    }
    const rc = await installRun(cfg, { flags: { apply: true }, opts: { layer: 'baseline' } })
    assert.equal(rc, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probeAndPipeForward：短回复（<160 字）在 end 时立刻结束并落完响应，不挂起到超时', async () => {
  const sse = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"运行正常。继续。"}]}}]}}\n\n'
  const srv = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse)
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const port = srv.address().port
  try {
    const chunks = []
    let ended = false
    let status = 0
    const mockRes = {
      headersSent: false,
      writeHead(code) { status = code; this.headersSent = true },
      write(b) { chunks.push(Buffer.from(b)) },
      end() { ended = true },
      destroy() {},
    }
    const r = await probeAndPipeForward(`http://127.0.0.1:${port}/test`, 'POST', {}, Buffer.from('{}'), mockRes, {
      timeoutMs: 3000, probeChars: 160,
    })
    assert.equal(r.ok, true)
    assert.equal(status, 200)
    assert.equal(ended, true, '短回复必须调用 res.end()，否则客户端永远挂起')
    assert.equal(Buffer.concat(chunks).toString('utf8'), sse)
  } finally {
    srv.close()
  }
})
