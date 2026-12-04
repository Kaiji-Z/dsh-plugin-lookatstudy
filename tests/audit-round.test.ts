/**
 * Regression pins for the 2026-12-01 full-repo audit round. One test per fix,
 * each naming the failure it closes. Pure/state-level surfaces only — the
 * live-probe lane stays outside node:test by design.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { emptyState, importCourse, proposeMastery, completeLesson, recordReview, openReviewRound, reviewThreadOf, deleteCourse, restoreCourse, setCourseThreadScope, bindLessonThread, proposeProfilePatch, resolveProfileProposal, saveProfileEdit, type LearningState } from '../src/state.ts'
import { studyTools } from '../src/tools.ts'
import { sanitizeCompareTable, sanitizeCodeWalkthrough } from '../src/artifacts.ts'
import { coursePackOf, packToParsedCourse, parseCoursePack } from '../src/export-pack.ts'
import { registerDashboard, type RequestLike, type ResponseLike } from '../src/dashboard.ts'

/** Minimal request/response doubles for the dashboard route handlers (the
 *  same shape tests/upstream-v39-v41.test.ts pins; local to keep this file's
 *  route coverage self-contained). */
class FakeResponse implements ResponseLike {
  headersSent = false
  status = 0
  headers: Record<string, string> = {}
  body = ''
  writeHead(s: number, h?: Record<string, string>): ResponseLike { this.status = s; this.headers = h ?? {}; return this }
  end(c?: string): ResponseLike { if (c !== undefined) this.body += c; return this }
  on(): void {}
  json(): unknown { return JSON.parse(this.body) }
}
class FakeRequest implements RequestLike {
  method: string
  url: string
  headers: Record<string, string>
  private listeners = new Map<string, Array<(chunk?: Buffer) => void>>()
  constructor(method: string, url: string, body?: unknown) {
    this.method = method
    this.url = url
    this.headers = { host: '127.0.0.1:3080', 'x-lks-request': '1', origin: 'http://127.0.0.1:3080' }
    if (body !== undefined) {
      queueMicrotask(() => {
        const chunk = Buffer.from(JSON.stringify(body))
        this.listeners.get('data')?.forEach(l => l(chunk))
        this.listeners.get('end')?.forEach(l => l())
      })
    }
  }
  on(event: string, listener: (chunk?: Buffer) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }
}
async function handle(routes: Array<{ kind: string; path: string; handler: (req: RequestLike, res: ResponseLike) => unknown }>, req: FakeRequest): Promise<FakeResponse> {
  const res = new FakeResponse()
  for (const route of routes) {
    if (route.path === req.url || (route.kind === 'prefix' && req.url.startsWith(route.path))) {
      await route.handler(req, res)
      return res
    }
  }
  return res
}
import { isPrivateHostname } from '../src/vendor/net-guard.ts'
import { parseRmd } from '../src/vendor/rmd-parser.ts'
import { EXAM_MIN_QUESTIONS, EXAM_MAX_QUESTIONS } from '../src/vendor/exam-logic.ts'
import { ZH, EN } from '../src/client/locale.ts'
import { studyKickoffPrompt } from '../src/commands.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { runTool } from './helpers.ts'

const COURSE_MD = [
  '# 审计夹具课程',
  '',
  '## 第一章',
  '',
  '### Alpha',
  '',
  'alpha body with enough substance to teach from.',
  '',
  '### Beta',
  '',
  'beta body with enough substance to teach from.',
  '',
  '## 第二章',
  '',
  '### Gamma',
  '',
  'gamma body with enough substance to teach from.',
].join('\n')

function setup(): { byName: Map<string, ToolDefinition>; state: LearningState; run(name: string, args?: Record<string, unknown>): Promise<any> } {
  const state = emptyState()
  const tools = studyTools({ get: () => state, save: () => {} })
  const byName = new Map(tools.map(t => [t.name, t]))
  return {
    byName,
    state,
    run: (name, args = {}) => runTool(byName, name, args),
  }
}

function seedCourse(state: LearningState): { courseId: string; lessonId: string; examId: string } {
  const course = importCourse(state, { title: '审计夹具课程', sections: [
    { title: '第一章', anchor: '第一章', lessons: [
      { title: 'Alpha', anchor: 'Alpha', body: 'alpha body' },
      { title: 'Beta', anchor: 'Beta', body: 'beta body' },
    ] },
    { title: '第二章', anchor: '第二章', lessons: [
      { title: 'Gamma', anchor: 'Gamma', body: 'gamma body' },
    ] },
  ] }, 'markdown', 'audit-fixture', null)
  const lessonId = course.sections[0]!.lessons[0]!.id
  const examId = course.sections[0]!.lessons.find(l => l.kind === 'exam')!.id
  return { courseId: course.id, lessonId, examId }
}

// ── 1. artifact sanitizers carry their warnings in data (receipts) ─────────

test('audit: compare_table / code_walkthrough drop-warnings land in data (quiz parity)', () => {
  const table = sanitizeCompareTable({ title: 'T', headers: ['a', 'b'], rows: [['1', '2'], ['bad-row-only-one-cell'], ['3', '4']] })
  assert.ok(Array.isArray(table.warnings) && table.warnings.length > 0, 'a mismatched row was dropped')
  assert.deepEqual(table.data.warnings, table.warnings, 'warnings ride data — recordSanitized spreads data into the receipt, so a warnings field outside data was silently discarded')

  const walk = sanitizeCodeWalkthrough({ title: 'W', language: 'py', code: 'a\nb', annotations: [{ lineStart: 1, lineEnd: 1, note: 'ok' }, { lineStart: 9, lineEnd: 12, note: 'out of range' }] })
  assert.ok(Array.isArray(walk.warnings) && walk.warnings.length > 0)
  assert.deepEqual(walk.data.warnings, walk.warnings)
})

// ── 2. the pack round trip carries languageTarget structurally ─────────────

test('audit: packToParsedCourse carries languageTarget — the round trip needs no caller memory', () => {
  const state = emptyState()
  const course = importCourse(state, { title: 'Lang Course', sections: [
    { title: 'S1', anchor: 'S1', lessons: [{ title: 'L1', anchor: 'L1', body: 'hola body — más contenido para enseñar' }] },
  ] }, 'markdown', 'lang-fixture', 'es')
  const pack = coursePackOf(course, new Date('2026-12-01T00:00:00Z'))
  const parsed = packToParsedCourse(pack)
  assert.equal(parsed.languageTarget, 'es', 'the parsed course carries the axis — pass it as importCourse\u2019s 5th argument')
  const restored = importCourse(emptyState(), parsed, 'markdown', 'lang-restored', parsed.languageTarget)
  assert.equal(restored.languageTarget, 'es', 'restored course keeps the language axis')
})

test('audit: parseCoursePack validates the shape — half-packs never import half a course', () => {
  const state = emptyState()
  const course = importCourse(state, { title: 'Valid', sections: [
    { title: 'S', anchor: 's', lessons: [{ title: 'L', anchor: 'l', body: 'body' }] },
  ] }, 'markdown', 'valid', null)
  const pack = coursePackOf(course)
  assert.ok(parseCoursePack(pack) !== null, 'an exported pack re-parses')
  for (const broken of [
    null, 42, 'str',
    { ...pack, kind: 'other' },
    { ...pack, version: 2 },
    { ...pack, course: { ...pack.course, title: '' } },
    { ...pack, course: { ...pack.course, sections: 'no' } },
    { ...pack, course: { ...pack.course, sections: [{ title: 'S', lessons: [{ title: 'L' }] }] } },
    { ...pack, course: { ...pack.course, sections: [{ lessons: [] }] } },
  ]) {
    assert.equal(parseCoursePack(broken), null, `a broken shape (${JSON.stringify(broken).slice(0, 40)}…) is rejected`)
  }
})

test('audit: the pack-import route round-trips export→import with zero LLM', async () => {
  const state = emptyState()
  const course = importCourse(state, { title: 'Round Trip', sections: [
    { title: 'S1', anchor: 's1', lessons: [{ title: 'L1', anchor: 'l1', body: 'cuerpo español — la axis rides the JSON' }] },
  ] }, 'markdown', 'rt', 'es')
  const routes: Array<{ kind: string; path: string; handler: (req: RequestLike, res: ResponseLike) => unknown }> = []
  registerDashboard({ register: (route) => { routes.push(route); return () => {} } }, { store: { get: () => state, save: () => {} }, studyAreaPath: '.', statePath: 'C:/state.json', onActiveChange: () => {}, modelInfo: async () => null })
  const fresh = emptyState()
  const importRoutes: Array<{ kind: string; path: string; handler: (req: RequestLike, res: ResponseLike) => unknown }> = []
  registerDashboard({ register: (route) => { importRoutes.push(route); return () => {} } }, { store: { get: () => fresh, save: () => {} }, studyAreaPath: '.', statePath: 'C:/state.json', onActiveChange: () => {}, modelInfo: async () => null })
  // GET the pack from the seeded state, POST it into the fresh one
  const res = await handle(routes, new FakeRequest('GET', `/lookatstudy/api/course-pack?courseId=${course.id}`))
  assert.equal(res.status, 200)
  const body = res.json() as { pack: unknown; jsonFileName: string }
  assert.match(body.jsonFileName, /\.json$/, 'the JSON download carries its own name')
  const imp = await handle(importRoutes, new FakeRequest('POST', '/lookatstudy/api/pack-import', body.pack))
  assert.equal(imp.status, 200)
  const r = imp.json() as { courseId: string; title: string; sections: number; lessons: number; firstLessonId: string | null }
  assert.equal(r.title, 'Round Trip')
  assert.equal(r.sections, 1)
  assert.equal(r.lessons, 1)
  const restored = fresh.courses.find(c => c.id === r.courseId)!
  assert.equal(restored.languageTarget, 'es', 'the language axis rides the JSON route')
  assert.equal(restored.sections[0]!.lessons[0]!.body, 'cuerpo español — la axis rides the JSON', 'bodies land verbatim')
  assert.equal(r.firstLessonId, restored.sections[0]!.lessons[0]!.id)
  // idempotent: the same pack again returns the SAME course
  const again = await handle(importRoutes, new FakeRequest('POST', '/lookatstudy/api/pack-import', body.pack))
  assert.equal((again.json() as { courseId: string }).courseId, r.courseId, 'same title = the same course (markdown identity)')
  // junk shapes answer 400, never half-import
  const bad = await handle(importRoutes, new FakeRequest('POST', '/lookatstudy/api/pack-import', { kind: 'other' }))
  assert.equal(bad.status, 400)
})

// ── 3. exam nodes never enter the study machine (proposal path was unguarded) ──

test('audit: exam nodes are refused by proposeMastery / completeLesson / recordReview', () => {
  const state = emptyState()
  const { examId, lessonId } = seedCourse(state)
  assert.throws(() => proposeMastery(state, examId, 'r', new Date()), /never enters the study state machine/)
  assert.throws(() => completeLesson(state, examId, new Date()), /never enters the study state machine/)
  assert.throws(() => recordReview(state, examId, 4, new Date()), /never enters the study state machine/)
  // study lessons are unaffected
  assert.doesNotThrow(() => proposeMastery(state, lessonId, 'r', new Date()))
})

test('audit: study_generate_quiz refuses exam nodes (the score screen had an unreachable mark-mastered exit)', async () => {
  const { state, run } = setup()
  const { examId, lessonId } = seedCourse(state)
  await assert.rejects(
    () => run('study_generate_quiz', { lessonId: examId, questions: [
      { prompt: 'q', options: ['a', 'b'], answer: 0, explanation: 'e' },
    ] }),
    /exam node/,
    'the exam node refuses the quiz tool (exams settle through their own attempt flow)',
  )
  // study lessons still generate
  const ok = await run('study_generate_quiz', { lessonId, questions: [
    { prompt: 'q', options: ['a', 'b'], answer: 0, explanation: 'e' },
  ] }) as { artifactType: string }
  assert.equal(ok.artifactType, 'quiz')
})

// ── 4. openReviewRound refuses to re-point another lesson's review thread ──

test('audit: a course-scope review thread is per-lesson — the state side refuses the hijack', () => {
  const state = emptyState()
  const { courseId, lessonId } = seedCourse(state)
  setCourseThreadScope(state, courseId, 'course')
  const second = state.courses[0]!.sections[0]!.lessons[1]!.id
  openReviewRound(state, lessonId, 'sess-review-a', new Date())
  const threadA = reviewThreadOf(state, lessonId)
  assert.ok(threadA !== null && threadA.reviewState?.lessonId === lessonId)
  // handing lesson A's review session to lesson B's kickoff must refuse —
  // previously it re-pointed silently (A's lastOutcome became B's continuity)
  assert.throws(() => openReviewRound(state, second, 'sess-review-a', new Date()), /already the review thread of another lesson/)
  // the same lesson re-opening its own thread stays legal (continuity rounds)
  assert.doesNotThrow(() => openReviewRound(state, lessonId, 'sess-review-a', new Date()))
})

// ── 5. restoreCourse remaps thread internals ────────────────────────────────

test('audit: restore into a re-taken slug remaps touchedLessons AND reviewState.lessonId', () => {
  const state = emptyState()
  const { courseId, lessonId, examId } = seedCourse(state)
  const second = state.courses[0]!.sections[0]!.lessons[1]!.id
  const g = bindLessonThread(state, lessonId, 'sess-x')
  const meta = g.threads.find(t => t.id === 'sess-x')!
  meta.touchedLessons = [lessonId, examId]
  meta.kind = 'review'
  meta.reviewState = { lessonId, open: true }
  deleteCourse(state, courseId)
  // retake the slug with a different markdown course
  importCourse(state, { title: '审计夹具课程', sections: [
    { title: '别的章', anchor: '别的章', lessons: [{ title: '别的课', anchor: '别的课', body: 'other' }] },
  ] }, 'markdown', 'other-fixture', null)
  const restored = restoreCourse(state, courseId)
  assert.notEqual(restored.id, courseId, 'the slug was re-taken — restore re-ids')
  const key = Object.keys(state.lessonThreads).find(k => k.includes(restored.id))
  assert.ok(key !== undefined, 'the group followed the course')
  const restoredMeta = state.lessonThreads[key!]!.threads.find(t => t.id === 'sess-x')!
  assert.ok(restoredMeta.touchedLessons!.every(id => id.startsWith(`${restored.id}:`)), 'touchedLessons live in the new namespace')
  assert.equal(restoredMeta.reviewState!.lessonId.startsWith(`${restored.id}:`), true, 'reviewState.lessonId is addressable again')
  assert.ok(reviewThreadOf(state, restoredMeta.reviewState!.lessonId) !== null, 'reviewThreadOf resolves the restored round')
  void second
})

// ── 6. www.github.com routes github AND parses (router/executor agreed) ────

test('audit: www.github.com reaches the network layer, not the "not a GitHub URL" lie', async () => {
  const state = emptyState()
  let fetchCalled = false
  const tools = studyTools({ get: () => state, save: () => {} }, {
    fetch: (async () => {
      fetchCalled = true
      return new Response('offline test', { status: 503 })
    }) as unknown as typeof fetch,
  })
  const tool = tools.find(t => t.name === 'study_import_url')!
  await assert.rejects(
    () => tool.execute({ url: 'https://www.github.com/octocat/Hello-World' }, { signal: new AbortController().signal } as never),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      assert.ok(!msg.includes('not a GitHub repository URL'), `the old lie surfaced: ${msg}`)
      return true
    },
  )
  assert.equal(fetchCalled, true, 'the executor accepted what the router routed (parse before fetch)')
})

// ── 7. folder imports pair translations by the LEARNER\u2019S language ──────

test('audit: a two-language folder pairs the interface language, deterministically', async () => {
  const state = emptyState()
  state.interfaceLang = 'zh-CN'
  const tools = studyTools({ get: () => state, save: () => {} })
  const byName = new Map(tools.map(t => [t.name, t]))
  const dir = mkdtempSync(join(tmpdir(), 'lks-folderlang-'))
  try {
    writeFileSync(join(dir, 'a.md'), '# File A\n\n## Core\n\noriginal body\n')
    mkdirSync(join(dir, 'translations', 'en'), { recursive: true })
    mkdirSync(join(dir, 'translations', 'zh-cn'), { recursive: true })
    writeFileSync(join(dir, 'translations', 'en', 'a.md'), '# File A\n\n## Core\n\nenglish mirror body\n')
    writeFileSync(join(dir, 'translations', 'zh-cn', 'a.md'), '# File A\n\n## Core\n\nchinese mirror body\n')

    const brief = await byName.get('study_import_folder')!.execute({ path: dir }, { signal: new AbortController().signal } as never) as { availableLangs?: Array<{ code: string }> }
    assert.deepEqual(brief.availableLangs?.map(l => l.code), ['en', 'zh-cn'], 'the brief lists the folder\u2019s translation languages (sorted, deterministic)')

    await byName.get('study_apply_design')!.execute({ sections: [{ title: 'S', lessons: [{ title: 'A', file: 'a.md', anchor: '## Core' }] }] }, { signal: new AbortController().signal } as never)
    const lesson = state.courses[0]!.sections[0]!.lessons[0]!
    assert.equal(lesson.translationLang, 'zh-cn', `interface zh-CN paired zh-cn (was readdir accident): got ${String(lesson.translationLang)}`)
    assert.ok(lesson.translation!.includes('chinese mirror body'))

    // an explicit translationLang overrides the interface language
    const state2 = emptyState()
    state2.interfaceLang = 'zh-CN'
    const tools2 = studyTools({ get: () => state2, save: () => {} })
    const byName2 = new Map(tools2.map(t => [t.name, t]))
    await byName2.get('study_import_folder')!.execute({ path: dir }, { signal: new AbortController().signal } as never)
    await byName2.get('study_apply_design')!.execute({ translationLang: 'en', sections: [{ title: 'S', lessons: [{ title: 'A', file: 'a.md', anchor: '## Core' }] }] }, { signal: new AbortController().signal } as never)
    const lesson2 = state2.courses[0]!.sections[0]!.lessons[0]!
    assert.equal(lesson2.translationLang, 'en', 'explicit translationLang wins over the interface default')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 8. folder identity is the canonical forward-slash form ─────────────────

test('audit: backslash vs forward-slash folder paths hit the same course identity', async () => {
  const state = emptyState()
  const dir = mkdtempSync(join(tmpdir(), 'lks-foldkey-'))
  try {
    writeFileSync(join(dir, 'a.md'), '# A\n\n## H\n\nbody\n')
    const tools = studyTools({ get: () => state, save: () => {} })
    const byName = new Map(tools.map(t => [t.name, t]))
    const exec = { signal: new AbortController().signal } as never
    const slashForm = dir.replaceAll('\\', '/')
    await byName.get('study_import_folder')!.execute({ path: slashForm }, exec)
    // import only STAGES a design — apply to mint the course the identity
    // check matches against
    await byName.get('study_apply_design')!.execute({ sections: [{ title: 'S', lessons: [{ title: 'A', file: 'a.md', anchor: '## H' }] }] }, exec)
    const again = await byName.get('study_import_folder')!.execute({ path: dir }, exec) as { status: string }
    assert.equal(again.status, 'imported', 'the backslash spelling short-circuits onto the forward-slash course')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 9. net-guard refuses non-dotted IPv4 literal forms ─────────────────────

test('audit: numeric-only hostnames (decimal/hex/short-dotted IPv4) are refused', () => {
  assert.equal(isPrivateHostname('2130706433'), true, 'decimal 127.0.0.1')
  assert.equal(isPrivateHostname('0x7f000001'), true, 'hex 127.0.0.1')
  assert.equal(isPrivateHostname('127.1'), true, 'short dotted loopback')
  assert.equal(isPrivateHostname('169.254.169.254'), true, 'dotted metadata IP still refused')
  assert.equal(isPrivateHostname('example.com'), false, 'real domains pass')
  assert.equal(isPrivateHostname('8.8.8.8'), false, 'public dotted IPs pass')
})

test('audit: per-part hex/octal IPv4 spellings are refused by the exported helper', () => {
  // Four dotted parts, so none of the whole-integer rules above see them —
  // yet the URL parser folds every one of these into a private address
  for (const spelled of ['0x7f.0.0.1', '0177.0.0.1', '0251.0376.1.1', '0x7f.1', '0x7f000001.']) {
    assert.equal(isPrivateHostname(spelled), true, `${spelled} is a private IPv4 in another notation`)
  }
})

test('audit: an IPv6 literal embedding a private IPv4 is private (mapped / compatible / NAT64 / 6to4)', () => {
  for (const literal of [
    '[::ffff:7f00:1]', '::ffff:127.0.0.1', '[0:0:0:0:0:ffff:7f00:1]', // IPv4-mapped loopback
    '[::ffff:a9fe:a9fe]', '[::ffff:c0a8:101]', '::127.0.0.1', // metadata, RFC1918, IPv4-compatible
    '[64:ff9b::7f00:1]', '[2002:7f00:0001::]', // NAT64 well-known prefix, 6to4
  ]) {
    assert.equal(isPrivateHostname(literal), true, `${literal} embeds a private IPv4`)
  }
  for (const literal of ['[::ffff:808:808]', '[2002:0808:0808::]', '[2606:4700:4700::1111]', '[2001:db8::1]']) {
    assert.equal(isPrivateHostname(literal), false, `${literal} is public — only the EMBEDDED address decides`)
  }
  assert.equal(isPrivateHostname('fe80::1'), true, 'link-local stays refused')
  assert.equal(isPrivateHostname('fd00::1'), true, 'unique-local stays refused')
})

test('audit: an IPv4-mapped loopback URL never reaches a loopback-only server (the real fetch path)', async () => {
  // The URL parser serializes [::ffff:127.0.0.1] as [::ffff:7f00:1]; the guard's
  // dotted-tail regex never matched that, so since Audit B6 the mapped spelling
  // walked straight through guardedFetchText to any IPv4 service (the local
  // dashboard, LAN hosts, cloud metadata). Proven red before the fix: the
  // server answered three spellings.
  const { guardedFetchText, assertPublicHttpUrl } = await import('../src/vendor/net-guard.ts')
  let hits = 0
  const server = createServer((_req, res) => { hits += 1; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('LOCAL-SECRET') })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  try {
    const { port } = server.address() as AddressInfo
    for (const spelled of ['[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[0:0:0:0:0:ffff:7f00:1]']) {
      await assert.rejects(
        () => guardedFetchText(`http://${spelled}:${String(port)}/`),
        /SSRF guard/,
        `${spelled} is the dual-stack spelling of 127.0.0.1 — refused before any socket opens`,
      )
    }
    assert.equal(hits, 0, 'the loopback-only server was never reached')
    assert.throws(() => assertPublicHttpUrl('http://[::ffff:169.254.169.254]/latest/meta-data/'), /SSRF guard/, 'the metadata address in mapped form is refused too')
  } finally {
    await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  }
})

// ── 10. rmd front matter strips under CRLF ─────────────────────────────────

test('audit: a Windows-authored .Rmd strips its YAML front matter', () => {
  const r = parseRmd('---\r\ntitle: x\r\n---\r\n\r\n# H\r\n\r\nbody\r\n')
  assert.ok(r.markdown.startsWith('# H'), `front matter leaked: ${JSON.stringify(r.markdown.slice(0, 20))}`)
})

// ── 11. the exam question range reads 3-15 everywhere (v0.38 patch drift) ──

test('audit: exam bank range strings match EXAM_MIN/MAX (3-15) in tools + both dictionaries', () => {
  const state = emptyState()
  const tools = studyTools({ get: () => state, save: () => {} })
  const bankTool = tools.find(t => t.name === 'study_exam_bank_apply')!
  const desc = JSON.stringify(bankTool)
  assert.equal(EXAM_MIN_QUESTIONS, 3)
  assert.equal(EXAM_MAX_QUESTIONS, 15)
  assert.ok(desc.includes('3-15'), 'the tool description states the enforced range')
  assert.ok(!desc.includes('5-15'))
  for (const [name, dict] of [['zh', ZH], ['en', EN]] as const) {
    const joined = Object.values(dict).join(' | ')
    assert.ok(joined.includes('3-15'), `${name} prompt.exam.bank states 3-15`)
    assert.ok(!joined.includes('5-15'), `${name} dictionary carries no stale 5-15`)
  }
})

// ── 12. the focus-ring token is defined (10 rules referenced a dangling var) ─

test('audit: no skinned focus rule references the undefined --business-primary; no --surface0-rgb typo', () => {
  const css = readFileSync(new URL('../src/client/upstream-theme.ts', import.meta.url), 'utf8')
  assert.ok(!css.includes('var(--business-primary)'), 'bare var(--business-primary) computes to invalid → outline:none without any ring (WCAG 2.4.7)')
  assert.ok(!css.includes('--surface0-rgb'), 'the defined token is --surface-0-rgb; the typo pinned dark glass onto light theme')
  assert.ok(css.includes('var(--dsw-alias-state-business-primary,var(--brand-ring))'), 'the established focus-ring pattern')
})

// ── 13. the /study kickoff follows the persisted interface language ────────

test('audit: studyKickoffPrompt resolves EN copy for an en interface (was hardcoded zh)', () => {
  assert.equal(studyKickoffPrompt('en-US'), EN['prompt.kickoff'])
  assert.equal(studyKickoffPrompt('zh-cn'), ZH['prompt.kickoff'])
  assert.equal(studyKickoffPrompt(undefined), ZH['prompt.kickoff'], 'no stored language keeps the zh default')
})

// ── 14. profile arbitration stays deterministic under explicit timestamps ──

test('audit: hand-edit after proposal arbitrates stale with constructed Dates (no wall-clock pacing)', () => {
  const state = emptyState()
  const at = (s: number): Date => new Date(Date.UTC(2026, 0, 1, 12, 0, s))
  const p = proposeProfilePatch(state, 'evidence', { mbti: 'INTP' }, at(0))
  saveProfileEdit(state, { name: '本人改的' }, at(1))
  assert.equal(resolveProfileProposal(state, p.id, true, at(2)).status, 'stale')
})
