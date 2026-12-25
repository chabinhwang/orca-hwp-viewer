import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assert, mountWorker, test } from 'orca/testing'
import * as bundle from '../dist/worker.mjs'
import { MAX_PASSWORD_LENGTH, PAGE_SLICE_CHARS, UPLOAD_CHUNK_CHARS } from '../src/protocol.ts'

// 배포되는 번들(dist/worker.mjs)을 시험한다. Orca는 .ts 소스의 npm import를 허용하지 않으므로
// kordoc을 묶은 번들이 곧 실제 워커다. `npm test`가 번들 최신 여부 확인과 테스트 문서 생성을 먼저 한다.
const ROOT = join(import.meta.dirname, '..')
const SAMPLE = join(ROOT, 'test', 'fixtures', 'generated', 'sample.hwpx')
// scripts/make-fixtures.mjs가 열기 암호로 잠근 HWPX. 비밀번호도 그 스크립트와 같아야 한다
const LOCKED = join(ROOT, 'test', 'fixtures', 'generated', 'locked.hwpx')
const LOCKED_PASSWORD = 'orca-test-1234'
// 실제 HWP 5.x 문서는 test/fixtures/local/(Git 제외)에 있을 때만 확인한다
const LOCAL_DIR = join(ROOT, 'test', 'fixtures', 'local')
const localDocs = existsSync(LOCAL_DIR) ? readdirSync(LOCAL_DIR).filter((name) => /\.hwpx?$/i.test(name)) : []

type WorkerModule = Parameters<typeof mountWorker>[0]
type Mounted = Awaited<ReturnType<typeof mountWorker>>

const loadWorker = async () => bundle as WorkerModule

async function render(bytes: Uint8Array, fileType: string, password?: string) {
  const mounted = await mountWorker(await loadWorker())
  const base64 = Buffer.from(bytes).toString('base64')
  const total = Math.ceil(base64.length / UPLOAD_CHUNK_CHARS)
  for (let index = 0; index < total; index++) {
    const data = base64.slice(index * UPLOAD_CHUNK_CHARS, (index + 1) * UPLOAD_CHUNK_CHARS)
    await mounted.request('hwp.chunk', { uploadId: 'u1', index, total, data })
  }
  return { mounted, result: await mounted.request('hwp.render', { uploadId: 'u1', fileType, password }) }
}

async function readPage(mounted: Mounted, docId: string, page: number, max?: number) {
  let svg = ''
  let calls = 0
  for (;;) {
    const slice = await mounted.request('hwp.page', { docId, page, offset: svg.length, max })
    assert.ok(slice.ok, slice.ok ? '' : slice.error)
    if (!slice.ok) return { svg, calls }
    assert.ok(slice.text.length <= PAGE_SLICE_CHARS)
    calls++
    svg += slice.text
    if (slice.done) return { svg, calls }
  }
}

const sample = () => new Uint8Array(readFileSync(SAMPLE))

test('개발 의존성 없이 배포 워커를 불러올 수 있다', async () => {
  // 저장소 안에서는 누락된 의존성을 node_modules에서 찾을 수 있다.
  const dir = mkdtempSync(join(tmpdir(), 'hwp-viewer-'))
  try {
    const file = join(dir, 'worker.mjs')
    copyFileSync(join(ROOT, 'dist', 'worker.mjs'), file)
    assert.throws(() => createRequire(file).resolve('cfb'), /Cannot find module 'cfb'/)
    const worker = await import(pathToFileURL(file).href)
    assert.equal(typeof worker.default, 'function')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HWPX를 쪽 SVG로 렌더하고 나눠 돌려준다', async () => {
  const { mounted, result } = await render(sample(), 'hwpx')
  assert.ok(result.ok, result.ok ? '' : result.error)
  if (!result.ok) return
  assert.ok(result.pages.length >= 2, `쪽 수 ${result.pages.length}`)
  const first = result.pages[0]
  const { svg } = await readPage(mounted, result.docId, first.page)
  assert.equal(svg.length, first.length)
  assert.ok(svg.startsWith('<svg'))
  assert.ok(svg.includes('뷰어'))
})

async function tablePositions() {
  const bytes = readFileSync(join(ROOT, 'test', 'fixtures', 'generated', 'table-layout.hwpx'))
  const { mounted, result } = await render(bytes, 'hwpx')
  if (!result.ok) throw new Error(result.error)
  const { svg } = await readPage(mounted, result.docId, result.pages[0].page)
  const positions = new Map<string, { x: number; y: number }>()
  for (const [, x, y, text] of svg.matchAll(/<text x="([^"]+)" y="([^"]+)"[^>]*>([^<]+)<\/text>/g)) {
    positions.set(text, { x: Number(x), y: Number(y) })
  }
  return (label: string | RegExp) => {
    const point = typeof label === 'string' ? positions.get(label) : [...positions].find(([text]) => label.test(text))?.[1]
    if (!point) throw new Error(`표 텍스트 누락: ${label}`)
    return point
  }
}

test('셀보다 넓은 줄은 셀 안에 다시 배치하고 정상적인 좁은 줄은 유지한다', async () => {
  const position = await tablePositions()
  const center = position('기준').x
  assert.equal(position('항목').x, center)
  assert.equal(position('첫줄').x, center)
  assert.equal(position('둘째').x, center)
  assert.ok(position('둘째').y > position('첫줄').y)
  assert.ok(position('보존').x < center)
})

test('셀 문단의 두 줄이 같은 위치에 겹치면 다시 배치하고 좌우·상하로 나뉜 줄은 유지한다', async () => {
  const position = await tablePositions()
  assert.ok(position(/바랍니다\.$/).y > position(/^함께 일하는/).y, '질문의 끝이 첫 줄과 겹침')
  assert.equal(position('좌').y, position('우').y)
  assert.ok(position('좌').x < position('우').x)
  assert.ok(position('위').y < position('아래').y)
})

test('작은 max로 요청하면 쪽 SVG를 여러 조각으로 나눠 준다', async () => {
  const { mounted, result } = await render(sample(), 'hwpx')
  assert.ok(result.ok)
  if (!result.ok) return
  const first = result.pages[0]
  const { svg, calls } = await readPage(mounted, result.docId, first.page, 2_000)
  assert.equal(svg.length, first.length)
  assert.equal(calls, Math.ceil(first.length / 2_000))
})

for (const name of localDocs) {
  test(`로컬 문서 ${name}의 모든 쪽을 렌더한다`, async () => {
    const { mounted, result } = await render(new Uint8Array(readFileSync(join(LOCAL_DIR, name))), name.split('.').pop() ?? '')
    assert.ok(result.ok, result.ok ? '' : result.error)
    if (!result.ok) return
    for (const info of result.pages) {
      const { svg } = await readPage(mounted, result.docId, info.page)
      assert.equal(svg.length, info.length)
    }
  })
}

const locked = () => new Uint8Array(readFileSync(LOCKED))

test('암호 문서를 비밀번호 없이 열면 비밀번호가 필요하다고 답한다', async () => {
  const { result } = await render(locked(), 'hwpx')
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.password, 'required')
})

test('암호 문서에 틀린 비밀번호를 주면 틀렸다고 답한다', async () => {
  const { result } = await render(locked(), 'hwpx', 'not-the-password')
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.password, 'wrong')
})

test('암호 문서를 맞는 비밀번호로 열어 렌더한다', async () => {
  const { mounted, result } = await render(locked(), 'hwpx', LOCKED_PASSWORD)
  assert.ok(result.ok, result.ok ? '' : result.error)
  if (!result.ok) return
  const { svg } = await readPage(mounted, result.docId, result.pages[0].page)
  assert.ok(svg.includes('암호'))
})

test('빈 비밀번호는 비밀번호 없음으로 다루고, 암호 없는 문서에 준 비밀번호는 무시한다', async () => {
  const empty = await render(locked(), 'hwpx', '')
  assert.ok(!empty.result.ok && empty.result.password === 'required')
  const plain = await render(sample(), 'hwpx', 'unused')
  assert.ok(plain.result.ok)
})

test('너무 긴 비밀번호는 거절한다', async () => {
  const { result } = await render(locked(), 'hwpx', 'x'.repeat(MAX_PASSWORD_LENGTH + 1))
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.equal(result.password, undefined)
})

test('깨진 파일은 오류 문구로 답한다', async () => {
  const mounted = await mountWorker(await loadWorker())
  await mounted.request('hwp.chunk', { uploadId: 'bad', index: 0, total: 1, data: Buffer.from('not a hwp').toString('base64') })
  const result = await mounted.request('hwp.render', { uploadId: 'bad', fileType: 'hwp' })
  assert.equal(result.ok, false)
})

test('모르는 문서 쪽은 만료 오류로 답한다', async () => {
  const mounted = await mountWorker(await loadWorker())
  const slice = await mounted.request('hwp.page', { docId: 'nope', page: 1, offset: 0 })
  assert.equal(slice.ok, false)
})
