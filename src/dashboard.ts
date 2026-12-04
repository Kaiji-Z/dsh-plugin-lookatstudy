import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
/**
 * The study tab's HTTP API under `/lookatstudy/api/*`: the polled state feed
 * and the tab's write actions (focus, mode, lesson-session binding, course
 * deletion, study-workspace path), reading the same live plugin state the
 * tutor tools write. The v0.3 standalone workbench page and its reverse
 * message channel were removed once the in-client study tab superseded them.
 * @module dsh-plugin-lookatstudy/dashboard
 */

import { renderMarkdown } from './markdown.ts'
import { coursePackOf, coursePackMarkdown, findCourseForPack, packFileName, packJsonFileName, packToParsedCourse, parseCoursePack } from './export-pack.ts'
import { normalizeMathNotation } from './vendor/math-normalize.ts'
import { DEFAULT_DAILY_GOAL, levelFromTotalXp } from './vendor/xp.ts'
import { normalizeSpeechText } from './vendor/speech-text.ts'
import { TtsGate, normalizeVoice, studyTtsAudio } from './tts.ts'
import {
  searchLessons,
  conceptViews,
  applyExamBank,
  beginExamGeneration,
  regenerateExamBank,
  settleDanglingAttempts,
  startExamAttempt,
  recordExamAnswer,
  submitExamAttempt,
  deleteCourse,
  addNote,
  deleteNote,
  recordReview,
  dueReviews,
  findCourse,
  findLesson,
  attemptLesson,
  learnerSnapshot,
  starterPrompts,
  strategyBand,
  type LearningState,
  editNote,
  pinNote,
  bindLessonThread,
  renameLessonThread,
  archiveLessonThread,
  deleteLessonThread,
  setCourseThreadScope,
  markHumanGraded,
  resolveProfileProposal,
  saveProfileEdit,
  endReviewSession,
  openReviewRound,
  reviewThreadOf,
  revokeProposal,
  revokeProfileProposal,
  importCourse,
  StateOpError,
  type LessonThreadGroup,
} from './state.ts'
import { hasProfileContent, parseInterestsInput, isValidMbti, MOTIVE_STAGES, type LearnerProfilePatch, type MotiveStage } from './learner-profile.ts'

/** State access shared with the tools (same live object). */
export interface DashboardStore {
  get(): LearningState
  save(): void
}

/** Wiring handed in by `apply`. */
/**
 * The plugin's own version, read from the package.json sitting beside the
 * running module (src in dev, lib in install) — strictly the installed build,
 * no build-time inlining that could drift. Upstream v0.24.0 port (settings
 * About row); empty string on any read failure (display degrades, never throws).
 */
function pluginVersion(): string {
  // Memoized: the installed build's package.json cannot meaningfully change
  // while the process runs, and this sat on the 3s poll path (including 304s).
  if (pluginVersionCache === null) {
    try {
      pluginVersionCache = String(JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version ?? '')
    } catch { pluginVersionCache = '' }
  }
  return pluginVersionCache
}
let pluginVersionCache: string | null = null

/**
 * The external-channel runtime (issue #18): the failure ratchet plus the
 * engine log the settings page reads. Process memory by design — the
 * endpoint itself persists in state.json.
 */
const ttsRuntime: { gate: TtsGate; lastEngine: 'external' | 'edge' | null; lastExternalError: string | null } = {
  gate: new TtsGate(),
  lastEngine: null,
  lastExternalError: null,
}

interface DashboardDeps {
  store: DashboardStore
  /** Directory the one-click starter adopts as the study workspace (apply ensures it exists). */
  studyAreaPath: string
  /** Applies an activation flip to the host surface (tool registry sync). */
  onActiveChange: (active: boolean) => void
  /** Absolute state-file path (read-only display in the settings page). */
  statePath: string
  /** Read-aloud synthesis seam: real Edge TTS by default, faked in tests. */
  tts?: {
    /** Overrides synthesis entirely (the cache still short-circuits first). */
    synthesize?: (text: string, voice: string) => Promise<Buffer>
    /** fetch implementation for the external channel (issue #18; tests fake it). */
    fetchImpl?: typeof fetch
  }
  /** Host-resolved tutor model facts (the meter's real context capacity). */
  modelInfo: () => Promise<{ id: string; provider: string; contextWindow: number | null } | null>
}

/** Structural slice of the dsh `webServer` service, for testability. */
export interface RouteRegistry {
  register(route: { kind: 'exact' | 'prefix'; path: string; handler: (req: RequestLike, res: ResponseLike) => void | Promise<void> }): () => void
}

/** Structural `IncomingMessage`. */
export interface RequestLike {
  method?: string
  url?: string
  headers?: Record<string, string | string[] | undefined>
}

/** Structural `ServerResponse` the handlers write to. */
export interface ResponseLike {
  headersSent: boolean
  writeHead(status: number, headers?: Record<string, string>): ResponseLike
  end(chunk?: string | Uint8Array): ResponseLike
  on(event: 'data', listener: (chunk: Buffer) => void): void
  on(event: 'end', listener: () => void): void
}

/** One course's map for the left rail. */
export interface WorkbenchCourse {
  courseId: string
  title: string
  /** Thread-group granularity (0.23.0): 'course' = one continuous thread
   *  across this course's lessons; 'lesson' = the 0.22 per-lesson groups. */
  threadScope: 'lesson' | 'course'
  mastered: number
  total: number
  avgMasteryPct: number | null
  sections: Array<{
    title: string
    index: number
    lessons: Array<{
      id: string
      title: string
      kind: string
      status: string
      masteryPct: number | null
      weakConcepts: number
      frictionCount: number
      due: boolean
      focus: boolean
    }>
  }>
}

/** The focus lesson's 讲解 view. */
interface WorkbenchLesson {
  lessonId: string
  courseTitle: string
  sectionTitle: string
  title: string
  kind: string
  status: string
  masteryPct: number | null
  strategy: string
  concepts: Array<{ title: string; masteryPct: number; weak: boolean }>
  starters: Array<{ label: string; message: string }>
  notes: Array<{ id: string; zone: string; title: string; text: string; source: string; quote: string | null; pinned: boolean; anchorMsgId: string | null }>
  /** Recorded artifacts (0.15.0 P1): the panel's interactive cards. */
  artifacts: Array<{ id: string; artifactType: string; title: string; data: Record<string, unknown> }>
  /** Whether this lesson has a review due now (the self-rating card shows). */
  due: boolean
  /** Exam nodes only: the bank + attempt summary (P12; full bank via GET /api/exam). */
  exam: { status: string; questionCount: number; kcCount: number; bestStars: number; attemptCount: number } | null
  html: string
  /** Raw lesson body (the read-aloud control and the settings page speak from this). */
  markdown: string
  /** Markdown stripped to speakable plain text (code removed, layout markers off) — the read-aloud feed. */
  speechText: string
  /** 0.25.0 translation view (present only when the lesson carries a paired
   *  translation): the 译文-only html + its speech text (0.25.3 — read-aloud
   *  follows the DISPLAYED view) — the client's 原文/译文 switcher picks
   *  (`html`/`speechText` above are always the original). */
  translationHtml?: string
  translationSpeechText?: string
  translationLang?: string
}

/** Whole workbench state for the page. */
export interface WorkbenchState {
  /** Whether the study surface (tools + tutor persona) is currently exposed. */
  active: boolean
  mode: string
  /** E2: the history-budget directive flag (settings toggle). */
  historyBudget: boolean
  /** issue #18: the read-aloud chain's live status (endpoint from state,
   *  engine log from the dashboard's process memory). */
  tts: { endpoint: string; lastEngine: 'external' | 'edge' | null; lastExternalError: string | null }
  courses: WorkbenchCourse[]
  focusLessonId: string | null
  lesson: WorkbenchLesson | null
  dueCount: number
  due: Array<{ lessonId: string; lessonTitle: string; courseTitle: string; overdueDays: number }>
  pendingProposals: Array<{ id: string; lessonTitle: string; rationale: string }>
  /** Upstream v0.41 提议撤销: the most recent APPLIED proposals (both kinds,
   *  newest first) — the resident undo strip's data. Empty when nothing
   *  revocable is on record. */
  appliedProposals: Array<{ id: string; kind: 'mastery' | 'profile'; label: string; appliedAt: string }>
  memory: { global: string | null; lesson: string | null; pattern: string | null }
  /** Lesson id → dsh session id (legacy single-binding; mirrors each group's active pointer). */
  lessonSessions: Record<string, string>
  /** The thread groups (issue #11): OWNER key (lesson id, or `course:<id>`
   *  under 0.23.0 course scope — derive via threadOwnerKey) → { active,
   *  threads[] } with first-message titles; drives the per-lesson switcher
   *  and review routing. */
  lessonThreads: Record<string, { active: string | null; threads: Array<{ id: string; title: string; createdAt: string; lastAt: string; status?: 'active' | 'archived'; kind?: 'chat' | 'review'; touchedLessons?: string[]; reviewState?: { lessonId: string; open?: boolean; lastOutcome?: { quality: number; intervalDays: number; nextDueAt: string; weakPoints: string[] } } }> }>
  /** Upstream v0.39 review sessions: the FOCUS lesson's review thread state —
   *  null when the focus owns no review thread; drives the fallback self-rate
   *  strip (round open) and the outcome strip (round settled). */
  activeReview: {
    lessonId: string
    threadId: string
    open: boolean
    lastQuality?: number
    weakPoints?: string[]
    intervalDays?: number
    nextDueAt?: string
  } | null
  /** XP + streak block (same shape as study_courses; feeds the dock pill and the settings page). */
  progress: {
    totalXp: number
    level: number
    levelPct: number
    todayXp: number
    dailyGoal: number
    streak: number
    longestStreak: number
    freezeCount: number
  }
  /** Upstream v0.36: the declared learner profile (null = empty/absent). */
  profile: unknown
  /** Pending AI profile suggestions the settings page consumes. */
  pendingProfileProposals: Array<{ id: string; rationale: string; createdAt: string }>
}

/**
 * Assemble the whole workbench state (pure read; the lesson HTML is rendered
 * server-side from the sanitized markdown pipeline).
 * @param state - live learning state.
 * @param now - current time.
 * @returns the page's data contract.
 */
export function workbenchState(state: LearningState, now: Date): WorkbenchState {
  const historyBudget = state.historyBudget === true
  const focusId = state.focus?.lessonId ?? null
  // one walk for both consumers (the rail's dueIds set and the feed's due list)
  const due = dueReviews(state, undefined, now)
  const dueIds = new Set(due.map(d => d.lessonId))
  const courses: WorkbenchCourse[] = state.courses.map((course) => {
    const lessons = course.sections.flatMap(s => s.lessons)
    const answered = lessons.filter(l => l.mastery !== null)
    return {
      courseId: course.id,
      title: course.title,
      threadScope: course.threadScope === 'course' ? 'course' : 'lesson',
      mastered: lessons.filter(l => l.status === 'mastered').length,
      total: lessons.length,
      avgMasteryPct: answered.length === 0
        ? null
        : Math.round(answered.reduce((sum, l) => sum + (l.mastery ?? 0), 0) / answered.length * 100),
      sections: course.sections.map((section, index) => ({
        title: section.title,
        index,
        lessons: section.lessons.map(lesson => ({
          id: lesson.id,
          title: lesson.title,
          kind: lesson.kind,
          status: lesson.status,
          masteryPct: lesson.mastery === null ? null : Math.round(lesson.mastery * 100),
          weakConcepts: (conceptViews(lesson) ?? []).filter(c => c.weak).length,
          frictionCount: lesson.friction.length,
          due: dueIds.has(lesson.id),
          focus: lesson.id === focusId,
        })),
      })),
    }
  })
  let lesson: WorkbenchLesson | null = null
  if (focusId !== null) {
    try {
      const ref = findLesson(state, focusId)
      lesson = {
        lessonId: ref.lesson.id,
        courseTitle: ref.course.title,
        sectionTitle: ref.section.title,
        title: ref.lesson.title,
        kind: ref.lesson.kind,
        status: ref.lesson.status,
        masteryPct: ref.lesson.mastery === null ? null : Math.round(ref.lesson.mastery * 100),
        strategy: strategyBand(ref.lesson.mastery),
        concepts: conceptViews(ref.lesson) ?? [],
        due: dueIds.has(ref.lesson.id),
        exam: ref.lesson.kind === 'exam'
          ? {
              status: ref.lesson.examBank?.status ?? 'idle',
              questionCount: ref.lesson.examBank?.status === 'ready' ? ref.lesson.examBank.questions.length : 0,
              kcCount: ref.lesson.examBank?.status === 'ready'
                ? new Set(ref.lesson.examBank.questions.map(q => q.kcTitle).filter(k => k !== null)).size
                : 0,
              bestStars: ref.lesson.examStars ?? 0,
              attemptCount: ref.lesson.examAttempts ?? 0,
            }
          : null,
        artifacts: (state.artifacts[ref.lesson.id] ?? []).map(a => ({ id: a.id, artifactType: a.artifactType, title: a.title, data: a.data })),
        starters: starterPrompts(ref.lesson.title).map(s => ({ label: s.label, message: s.message })),
        notes: ref.lesson.notes.map(n => ({
          id: n.id,
          zone: n.zone,
          title: n.title,
          text: n.text,
          source: n.source,
          quote: n.quote,
          pinned: n.pinned === true,
          // issue #18 (chat selection port): a source:'chat' note pins to the
          // message row it came from (the feed row key, stable across reloads)
          anchorMsgId: n.anchorMsgId ?? null,
        })),
        html: renderMarkdown(normalizeMathNotation(ref.lesson.body)),
        markdown: ref.lesson.body,
        speechText: normalizeSpeechText(normalizeMathNotation(ref.lesson.body)),
        // 0.25.0 owner decision: 原文/译文 only (the bilingual interleave is
        // gone); the teach-tab switcher picks client-side, read-aloud stays
        // on the original speechText
        ...(ref.lesson.translation !== undefined ? {
          translationHtml: renderMarkdown(normalizeMathNotation(ref.lesson.translation)),
          translationSpeechText: normalizeSpeechText(normalizeMathNotation(ref.lesson.translation)),
          translationLang: ref.lesson.translationLang ?? '',
        } : {}),
      }
    } catch {
      lesson = null
    }
  }
  return {
    active: state.active,
    mode: state.mode,
    historyBudget,
    // issue #18: the read-aloud chain's live status — which engine answered
    // last, and whether the external channel failed over (settings renders it).
    tts: {
      endpoint: state.ttsEndpoint ?? '',
      lastEngine: ttsRuntime.lastEngine,
      lastExternalError: ttsRuntime.lastExternalError,
    },
    courses,
    focusLessonId: focusId,
    lesson,
    dueCount: due.length,
    due: due.map(d => ({ lessonId: d.lessonId, lessonTitle: d.lessonTitle, courseTitle: d.courseTitle, overdueDays: d.overdueDays })),
    pendingProposals: state.proposals
      .filter(p => p.status === 'pending')
      .map(p => {
        try {
          return { id: p.id, lessonTitle: findLesson(state, p.lessonId).lesson.title, rationale: p.rationale }
        } catch {
          return { id: p.id, lessonTitle: p.lessonId, rationale: p.rationale }
        }
      }),
    // v0.41 提议撤销: newest-first applied entries (both kinds) for the undo
    // strip — capped at 3; entries without snapshots (pre-0.27 files) are not
    // revocable and stay off the strip.
    appliedProposals: [
      ...state.proposals
        .filter(p => p.status === 'applied' && p.appliedSnapshot !== undefined)
        .map(p => {
          let label = p.lessonId
          try { label = findLesson(state, p.lessonId).lesson.title } catch { /* deleted course — the raw id still names it */ }
          return { id: p.id, kind: 'mastery' as const, label, appliedAt: p.appliedAt ?? p.createdAt }
        }),
      ...(state.profileProposals ?? [])
        .filter(p => p.status === 'applied' && p.appliedSnapshot !== undefined)
        .map(p => ({ id: p.id, kind: 'profile' as const, label: 'profile', appliedAt: p.appliedAt ?? p.createdAt })),
    ].sort((a, b) => (a.appliedAt < b.appliedAt ? 1 : a.appliedAt > b.appliedAt ? -1 : 0)).slice(0, 3),
    memory: (() => {
      const snap = learnerSnapshot(state, now)
      return { global: snap.memoryGlobal, lesson: snap.memoryLesson, pattern: snap.memoryPattern }
    })(),
    lessonSessions: state.lessonSessions,
    lessonThreads: state.lessonThreads ?? {},
    // v0.39 review sessions: the focus lesson's review thread state (the
    // fallback strip and the outcome strip's data source).
    activeReview: (() => {
      if (focusId === null) return null
      try {
        const thread = reviewThreadOf(state, focusId)
        if (thread === null) return null
        const last = thread.reviewState?.lastOutcome
        return {
          lessonId: focusId,
          threadId: thread.id,
          open: thread.reviewState?.open === true,
          ...(last === undefined ? {} : {
            lastQuality: last.quality,
            weakPoints: last.weakPoints,
            intervalDays: last.intervalDays,
            nextDueAt: last.nextDueAt,
          }),
        }
      } catch {
        return null
      }
    })(),
    progress: (() => {
      const xp = levelFromTotalXp(state.xp.total)
      return {
        totalXp: state.xp.total,
        level: xp.level,
        levelPct: xp.pct,
        todayXp: state.xp.todayXp,
        dailyGoal: DEFAULT_DAILY_GOAL,
        streak: state.streak.currentStreak,
        longestStreak: state.streak.longestStreak,
        freezeCount: state.streak.freezeCount,
      }
    })(),
    // Upstream v0.36: the declared learner profile + its pending AI
    // suggestions (consumed in the settings page, never the chat stream).
    profile: state.profile !== undefined && hasProfileContent(state.profile) ? state.profile : null,
    pendingProfileProposals: (state.profileProposals ?? [])
      .filter(p => p.status === 'pending')
      .map(p => ({ id: p.id, rationale: p.rationale, createdAt: p.createdAt })),
  }
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }

/** Local hostnames the panel is ever legitimately served from (audit A2). */
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function headerValue(req: RequestLike, name: string): string {
  const raw = req.headers?.[name]
  const value = Array.isArray(raw) ? (raw[0] ?? '') : raw
  return typeof value === 'string' ? value : ''
}

/** Hostname of the Host header with the port stripped (IPv6 brackets kept). */
function hostNameOf(req: RequestLike): string {
  const host = headerValue(req, 'host').toLowerCase().trim()
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1)
  return host.split(':')[0] ?? ''
}

function originIsLocal(origin: string): boolean {
  try {
    return LOCAL_HOSTNAMES.has(new URL(origin).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Audit A2: the host does not token-guard plugin routes, so the dashboard
 * gates itself. Every request must name a local Host header (kills DNS
 * rebinding reads); mutating POSTs must additionally carry the plugin marker
 * header `x-lks-request` — a drive-by page can still smuggle a no-preflight
 * text/plain POST at us, but it cannot add that header. GETs stay
 * marker-free because `<img>` tags (attachment thumbnails) cannot send
 * custom headers; the Host check still applies to them.
 */
function requestPassesGate(req: RequestLike): boolean {
  if (!LOCAL_HOSTNAMES.has(hostNameOf(req))) return false
  if (req.method === 'POST') {
    if (headerValue(req, 'x-lks-request') !== '1') return false
    const origin = headerValue(req, 'origin').trim()
    if (origin !== '' && !originIsLocal(origin)) return false
  }
  return true
}

function sendJson(res: ResponseLike, status: number, value: unknown): void {
  res.writeHead(status, JSON_HEADERS).end(JSON.stringify(value))
}

/**
 * Answer a thrown state-operation failure with its OWN status — not_found 404,
 * conflict 409, unprocessable 422 — instead of one blanket code for four
 * different failure classes. Anything else (an invariant violation) is honest
 * 500; the client only surfaces the message text either way.
 */
function sendStateOpError(res: ResponseLike, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const status = error instanceof StateOpError
    ? error.reason === 'not_found' ? 404 : error.reason === 'conflict' ? 409 : 422
    : 500
  sendJson(res, status, { ok: false, error: message })
}

/**
 * Read one JSON body, answering 400 on malformed or oversized input so the
 * handler never throws into the HTTP layer.
 * @param maxBytes - per-route body ceiling; defaults to the tight 64 kB every
 * small-json route wants (issue #4: only the attachment intake lifts it).
 * @returns the parsed value, or undefined when the response is already sent.
 */
async function readJsonBodySafe(req: RequestLike, res: ResponseLike, maxBytes = 65_536): Promise<Record<string, unknown> | undefined> {
  try {
    const value = await readJsonBody(req as never, maxBytes)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('request body must be a JSON object')
    }
    return value as Record<string, unknown>
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'bad request' })
    return undefined
  }
}

/** Read one JSON request body with a hard cap (64 kB unless the route lifts it); malformed bodies reject. */
function readJsonBody(req: RequestLike & { on(event: 'data' | 'end' | 'error' | 'aborted', listener: (...args: never[]) => void): void }, maxBytes = 65_536): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let received = 0
    let settled = false
    const done = (err: Error | null, value?: unknown): void => {
      if (settled) return
      settled = true
      if (err !== null) reject(err)
      else resolve(value)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      chunks.push(chunk)
      received += chunk.length
      if (received > maxBytes) done(new Error('request body too large'))
    })
    req.on('end', () => {
      if (settled) return
      try {
        done(null, JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        done(new Error('request body is not valid JSON'))
      }
    })
    // Audit C13: a client aborting mid-body must settle the read — the old
    // version never listened, hanging the route handler on the socket forever.
    req.on('error', () => done(new Error('request aborted')))
    req.on('aborted', () => done(new Error('request aborted')))
  })
}

/**
 * Register the study tab's API routes under `/lookatstudy/api/*`: the polling
 * state feed plus the tab's write actions.
 * @param webServer - the composed webserver's route registry.
 * @param deps - store plus the study-workspace directory.
 * @returns the disposer removing every route.
 */
export function registerDashboard(webServer: RouteRegistry, deps: DashboardDeps): () => void {
  // The model facts resolve through the composition's faces — memoized briefly
  // so the 3 s state poll never re-queries the model runtime per request.
  type ModelInfo = Awaited<ReturnType<DashboardDeps['modelInfo']>>
  let modelCache: { at: number; value: ModelInfo } | null = null
  const modelInfo = async (): Promise<ModelInfo> => {
    if (modelCache !== null && Date.now() - modelCache.at < 30_000) return modelCache.value
    const value = await deps.modelInfo().catch(() => null)
    modelCache = { at: Date.now(), value }
    return value
  }
  const disposeRoutes = webServer.register({
    kind: 'prefix',
    path: '/lookatstudy',
    handler: async (req, res) => {
      if (!requestPassesGate(req)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://x').pathname
      if (req.method === 'GET' && pathname === '/lookatstudy/api/state') {
        // D34: ETag over the serialized feed — an unchanged 3s poll answers
        // 304 instead of reshipping the whole state.
        const payload = JSON.stringify({ ...workbenchState(deps.store.get(), new Date()), statePath: deps.statePath, version: pluginVersion(), model: await modelInfo() })
        const etag = `"${createHash('sha1').update(payload).digest('hex')}"`
        if (headerValue(req, 'if-none-match') === etag) {
          res.writeHead(304, { etag }).end()
          return
        }
        res.writeHead(200, { ...JSON_HEADERS, etag }).end(payload)
        return
      }
      if (req.method === 'GET' && pathname === '/lookatstudy/api/search') {
        // Full-text lesson search (rail search box fallback when title matching
        // finds nothing locally — the bodies live host-side, not in the feed).
        const query = new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? ''
        sendJson(res, 200, { ok: true, query, matches: searchLessons(deps.store.get(), query) })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/active') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.active !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'active (boolean) required' })
          return
        }
        deps.store.get().active = body.active
        deps.store.save()
        // Sync the host surface (tool registry) BEFORE responding so the
        // client's awaiting fetch guarantees the tools exist by the time it
        // queues the kickoff prompt.
        deps.onActiveChange(body.active)
        sendJson(res, 200, { ok: true, active: body.active })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/focus') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId (string) required' })
          return
        }
        try {
          const ref = findLesson(deps.store.get(), body.lessonId)
          // 0.23.1 issue 1: upstream's proceedLessonClick marks the node
          // attempted + selects it — the lesson click IS the focus route, so
          // an available study lesson is attempted here (in_progress + BKT
          // prior + dual-track unlock, zero LLM). Exam nodes never enter the
          // study state machine and locked nodes stay focus-only; other
          // statuses are no-ops inside attemptLesson.
          if (ref.lesson.kind !== 'exam' && ref.lesson.status === 'available') {
            attemptLesson(deps.store.get(), ref.lesson.id, new Date())
          }
          deps.store.get().focus = { lessonId: ref.lesson.id }
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'GET' && pathname === '/lookatstudy/api/study-workspace') {
        sendJson(res, 200, { ok: true, path: deps.studyAreaPath })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/course/delete') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.courseId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'courseId (string) required' })
          return
        }
        try {
          const course = findCourse(deps.store.get(), body.courseId)
          deleteCourse(deps.store.get(), course.id)
          if (deps.store.get().focus?.lessonId.startsWith(`${course.id}:`)) {
            deps.store.get().focus = null
          }
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/note/delete') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.noteId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId and noteId (strings) required' })
          return
        }
        try {
          deleteNote(deps.store.get(), body.lessonId, body.noteId)
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/note/edit') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.noteId !== 'string' || typeof body.text !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId, noteId (strings) and text (string) required' })
          return
        }
        try {
          editNote(deps.store.get(), body.lessonId, body.noteId, body.text)
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/note/pin') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.noteId !== 'string' || typeof body.pinned !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'lessonId, noteId (strings) and pinned (boolean) required' })
          return
        }
        try {
          pinNote(deps.store.get(), body.lessonId, body.noteId, body.pinned)
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/note/user') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.quote !== 'string' || body.quote.trim().length < 2) {
          sendJson(res, 400, { ok: false, error: 'lessonId and quote (a real selection) required' })
          return
        }
        try {
          const quote = body.quote.trim()
          const text = typeof body.text === 'string' && body.text.trim() !== '' ? body.text.trim() : quote
          // issue #18 chat-selection port: a quote from the CHAT carries the
          // feed row key — the note rides source:'chat' and its persistent
          // mark is scoped to that one message
          const anchorMsgId = typeof body.anchorMsgId === 'string' && body.anchorMsgId !== '' ? body.anchorMsgId : undefined
          const note = addNote(deps.store.get(), body.lessonId, 'record', quote.slice(0, 24), text, anchorMsgId !== undefined ? 'chat' : 'content', quote, new Date(), anchorMsgId)
          deps.store.save()
          sendJson(res, 200, { ok: true, noteId: note.id })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/review') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        const quality = body.quality
        if (typeof body.lessonId !== 'string' || typeof quality !== 'number' || ![1, 4, 5].includes(quality)) {
          sendJson(res, 400, { ok: false, error: 'lessonId and quality (1 | 4 | 5) required' })
          return
        }
        try {
          recordReview(deps.store.get(), body.lessonId, quality as 1 | 4 | 5, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      // ── Upstream v0.39 review sessions: the kickoff round-open (the client's
      // review send calls this AFTER binding the review session, BEFORE the
      // prompt — the snapshot posture and the end tool's gate key on it) and
      // the fallback settlement (the 3-key self-rate strip under the composer
      // when the tutor never converged — same state path as the tool). ──
      if (req.method === 'POST' && pathname === '/lookatstudy/api/review/kickoff') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.sessionId !== 'string' || body.sessionId === '') {
          sendJson(res, 400, { ok: false, error: 'lessonId and sessionId required' })
          return
        }
        try {
          openReviewRound(deps.store.get(), body.lessonId, body.sessionId, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendStateOpError(res, error)
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/review/end') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        const quality = body.quality
        if (typeof body.lessonId !== 'string' || typeof quality !== 'number' || ![1, 2, 3, 4, 5].includes(quality)) {
          sendJson(res, 400, { ok: false, error: 'lessonId and quality (1-5) required' })
          return
        }
        try {
          const receipt = endReviewSession(
            deps.store.get(), body.lessonId, quality,
            typeof body.summary === 'string' ? body.summary : '',
            Array.isArray(body.weakPoints) ? body.weakPoints.filter((w: unknown) => typeof w === 'string') : [],
            new Date())
          deps.store.save()
          sendJson(res, 200, {
            ok: true,
            lessonTitle: receipt.lessonTitle,
            intervalDays: receipt.intervalDays,
            nextDueAt: receipt.nextDueAt,
            xp: receipt.xp,
            nextDue: receipt.nextDue === null ? null : { lessonId: receipt.nextDue.lessonId, lessonTitle: receipt.nextDue.lessonTitle },
          })
        } catch (error) {
          sendStateOpError(res, error)
        }
        return
      }
      // ── Upstream v0.41 提议撤销: system-executed revert of an APPLIED
      // proposal (the tutor never does this itself — base-prompt red line 3). ──
      if (req.method === 'POST' && pathname === '/lookatstudy/api/proposal/revoke') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.id !== 'string' || body.id === '') {
          sendJson(res, 400, { ok: false, error: 'id required' })
          return
        }
        try {
          revokeProposal(deps.store.get(), body.id, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendStateOpError(res, error)
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/profile/revoke') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.id !== 'string' || body.id === '') {
          sendJson(res, 400, { ok: false, error: 'id required' })
          return
        }
        try {
          revokeProfileProposal(deps.store.get(), body.id, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendStateOpError(res, error)
        }
        return
      }
      // ── Upstream v0.36 learner profile: the settings-page write, the AI
      // suggestion resolve, and the human-grading mark (anti-farming cap lift). ──
      if (req.method === 'POST' && pathname === '/lookatstudy/api/profile') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        const patch: LearnerProfilePatch & { motiveStage?: MotiveStage | null } = {}
        if (body.name !== undefined) patch.name = typeof body.name === 'string' ? body.name : null
        if (body.freeNote !== undefined) patch.freeNote = typeof body.freeNote === 'string' ? body.freeNote : null
        if (body.mbti !== undefined) {
          if (body.mbti !== null && !isValidMbti(body.mbti)) {
            sendJson(res, 400, { ok: false, error: 'mbti must be one of the 16 types or null' })
            return
          }
          patch.mbti = (body.mbti ?? null) as LearnerProfilePatch['mbti']
        }
        if (body.interests !== undefined) {
          // The form sends one raw input line (中英标点/顿号/分号分隔); a raw
          // array is accepted as-is (sanitized state-side).
          patch.interests = typeof body.interests === 'string' ? parseInterestsInput(body.interests) : Array.isArray(body.interests) ? body.interests.filter(s => typeof s === 'string') : null
        }
        if (body.style !== undefined && body.style !== null && typeof body.style === 'object' && !Array.isArray(body.style)) {
          const s = body.style as Record<string, unknown>
          patch.style = {}
          for (const dim of ['start', 'interaction', 'feedback', 'pacing'] as const) {
            if (s[dim] !== undefined) (patch.style as Record<string, unknown>)[dim] = s[dim] ?? null
          }
        }
        if (body.motiveStage !== undefined) {
          if (body.motiveStage !== null && !(MOTIVE_STAGES as readonly string[]).includes(body.motiveStage as string)) {
            sendJson(res, 400, { ok: false, error: 'motiveStage must be one of ' + MOTIVE_STAGES.join('|') })
            return
          }
          patch.motiveStage = (body.motiveStage ?? null) as MotiveStage | null
        }
        try {
          const profile = saveProfileEdit(deps.store.get(), patch, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true, profile })
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/profile/resolve') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.id !== 'string' || typeof body.accept !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'id and accept required' })
          return
        }
        try {
          const proposal = resolveProfileProposal(deps.store.get(), body.id, body.accept, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true, status: proposal.status })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/practice-graded') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId required' })
          return
        }
        try {
          markHumanGraded(deps.store.get(), body.lessonId)
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      // ── Exam v2 (P12): bank + attempt lifecycle (upstream exam-service on state.json) ──
      if (req.method === 'GET' && pathname === '/lookatstudy/api/exam') {
        const lessonId = new URL(req.url ?? '/', 'http://x').searchParams.get('lessonId') ?? ''
        if (lessonId === '') {
          sendJson(res, 400, { ok: false, error: 'lessonId required' })
          return
        }
        try {
          // upstream semantics: dangling attempts are graded dead on read.
          // Audit C14: a GET settles state only when something actually
          // dangled — no disk write per poll.
          if (settleDanglingAttempts(deps.store.get(), lessonId)) deps.store.save()
          const ref = findLesson(deps.store.get(), lessonId)
          if (ref.lesson.kind !== 'exam') throw new Error('not an exam node')
          const bank = ref.lesson.examBank
          const ready = bank?.status === 'ready'
          const log = ref.lesson.examAttemptLog ?? []
          const latest = log.length > 0 ? log[log.length - 1]! : null
          sendJson(res, 200, {
            ok: true,
            status: bank?.status ?? 'idle',
            error: bank?.error ?? null,
            questionCount: ready ? bank!.questions.length : 0,
            kcCount: ready ? new Set(bank!.questions.map(q => q.kcTitle).filter(k => k !== null)).size : 0,
            questions: ready ? bank!.questions : [],
            bestStars: ref.lesson.examStars ?? 0,
            attemptCount: ref.lesson.examAttempts ?? 0,
            latestAttempt: latest === null ? null : {
              id: latest.id,
              finishedAt: latest.finishedAt,
              correctCount: latest.correctCount,
              totalCount: latest.totalCount,
              stars: latest.stars,
              terminated: latest.terminated,
              perQuestion: latest.perQuestion ?? [],
            },
          })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/exam/prepare') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId (string) required' })
          return
        }
        try {
          beginExamGeneration(deps.store.get(), body.lessonId)
          deps.store.save()
          sendJson(res, 200, { ok: true, status: 'generating' })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/exam/start') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId (string) required' })
          return
        }
        try {
          const r = startExamAttempt(deps.store.get(), body.lessonId, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true, attemptId: r.attemptId, questions: r.questions })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/exam/record') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.attemptId !== 'string' || typeof body.questionId !== 'string' || typeof body.answer !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId, attemptId, questionId, answer (strings) required' })
          return
        }
        try {
          recordExamAnswer(deps.store.get(), body.lessonId, body.attemptId, body.questionId, body.answer)
          deps.store.save()
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/exam/submit') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.attemptId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId and attemptId (strings) required' })
          return
        }
        try {
          const r = submitExamAttempt(deps.store.get(), body.lessonId, body.attemptId, body.terminated === true, new Date())
          deps.store.save()
          sendJson(res, 200, { ok: true, ...r })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/exam/regenerate') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string') {
          sendJson(res, 400, { ok: false, error: 'lessonId (string) required' })
          return
        }
        try {
          regenerateExamBank(deps.store.get(), body.lessonId)
          deps.store.save()
          sendJson(res, 200, { ok: true, status: 'idle' })
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/lesson-session') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        // issue #11: sessionId null = clear the active pointer (＋新建 — the
        // next send mints a fresh thread); a string binds into the lesson's
        // thread group (new threads carry the caller's title, upstream's
        // first-message auto-naming)
        if (typeof body.lessonId !== 'string' || (body.sessionId !== null && typeof body.sessionId !== 'string')) {
          sendJson(res, 400, { ok: false, error: 'lessonId and sessionId (string or null) required' })
          return
        }
        const title = typeof body.title === 'string' ? body.title : null
        try {
          bindLessonThread(deps.store.get(), body.lessonId, body.sessionId as string | null, title)
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
          return
        }
        deps.store.save()
        sendJson(res, 200, { ok: true })
        return
      }
      // issue #11 management (upstream gear menu): rename / archive / delete
      // one thread of a lesson's group. The dsh session's own title (rename) is
      // renamed host-side by the client after this returns — the dashboard has
      // no session face; delete only removes OUR sediment (the host session
      // face has no delete primitive).
      if (req.method === 'POST' && pathname === '/lookatstudy/api/lesson-thread') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.lessonId !== 'string' || typeof body.sessionId !== 'string'
          || (body.op !== 'rename' && body.op !== 'archive' && body.op !== 'delete')) {
          sendJson(res, 400, { ok: false, error: 'lessonId, sessionId and op (rename|archive|delete) required' })
          return
        }
        const state = deps.store.get()
        let group: LessonThreadGroup | null = null
        try {
          if (body.op === 'rename') {
            if (typeof body.title !== 'string' || body.title.trim() === '') {
              sendJson(res, 400, { ok: false, error: 'rename requires a non-empty title' })
              return
            }
            group = renameLessonThread(state, body.lessonId, body.sessionId, body.title)
          } else if (body.op === 'archive') {
            if (typeof body.archived !== 'boolean') {
              sendJson(res, 400, { ok: false, error: 'archive requires a boolean archived' })
              return
            }
            group = archiveLessonThread(state, body.lessonId, body.sessionId, body.archived)
          } else {
            group = deleteLessonThread(state, body.lessonId, body.sessionId)
          }
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
          return
        }
        deps.store.save()
        // 0.23.0: under course scope the group lives at the derived owner key —
        // the mutator's return IS the group, re-reading body.lessonId would miss it
        sendJson(res, 200, { ok: true, active: group?.active ?? null, threads: group?.threads.length ?? 0 })
        return
      }
      // 0.23.0 course scope (issue #11 follow-up): flip a course's thread
      // granularity. Never touches sediment — both sides' groups stay put.
      if (req.method === 'POST' && pathname === '/lookatstudy/api/course-scope') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.courseId !== 'string' || (body.scope !== 'lesson' && body.scope !== 'course')) {
          sendJson(res, 400, { ok: false, error: 'courseId and scope (lesson|course) required' })
          return
        }
        try {
          setCourseThreadScope(deps.store.get(), body.courseId, body.scope)
        } catch (error) {
          sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
          return
        }
        deps.store.save()
        sendJson(res, 200, { ok: true, scope: body.scope })
        return
      }
      // course-pack export (upstream exportPack alignment): self-contained
      // JSON pack + the markdown rendering; the client downloads the .md,
      // machines take the JSON. Every source exports (bodies live in state).
      if (req.method === 'GET' && pathname === '/lookatstudy/api/course-pack') {
        const courseId = new URL(req.url ?? '/', 'http://x').searchParams.get('courseId') ?? ''
        const course = findCourseForPack(deps.store.get(), courseId)
        if (course === null) {
          sendJson(res, 404, { ok: false, error: `unknown courseId: ${JSON.stringify(courseId)}` })
          return
        }
        sendJson(res, 200, { ok: true, fileName: packFileName(course), jsonFileName: packJsonFileName(course), markdown: coursePackMarkdown(course), pack: coursePackOf(course) })
        return
      }
      // course-pack IMPORT: the JSON pack's deterministic round trip — zero
      // LLM, instant, idempotent (the markdown-source title contract: same
      // title = the same course, updates need delete first). The pack FILE
      // takes this path; pasted markdown keeps the tutor's md tab.
      if (req.method === 'POST' && pathname === '/lookatstudy/api/pack-import') {
        const body = await readJsonBodySafe(req, res, 28 * 1024 * 1024)
        if (body === undefined) return
        const pack = parseCoursePack(body)
        if (pack === null) {
          sendJson(res, 400, { ok: false, error: 'not a lookatstudy-course-pack (kind/version 1/course.sections expected)' })
          return
        }
        const course = importCourse(deps.store.get(), packToParsedCourse(pack), 'markdown', 'course-pack', pack.course.languageTarget)
        const firstStudy = course.sections.flatMap(s => s.lessons).find(l => l.kind !== 'exam')
        deps.store.save()
        sendJson(res, 200, {
          ok: true,
          courseId: course.id,
          title: course.title,
          sections: course.sections.length,
          lessons: course.sections.reduce((n, s) => n + s.lessons.filter(l => l.kind !== 'exam').length, 0),
          firstLessonId: firstStudy?.id ?? null,
        })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/tts') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (text === '') {
          sendJson(res, 400, { ok: false, error: 'text (non-empty string) required' })
          return
        }
        if (text.length > 4000) {
          sendJson(res, 400, { ok: false, error: 'text exceeds 4000 chars (speak sentence groups, not whole lessons)' })
          return
        }
        const voice = normalizeVoice(typeof body.voice === 'string' ? body.voice : undefined)
        const cacheDir = join(deps.studyAreaPath, 'tts-cache')
        try {
          // issue #18: the chain — external endpoint (when configured, ratchet
          // gated) → Edge; `engine` rides the receipt so the settings page can
          // show which channel actually answered.
          const outcome = await studyTtsAudio(text, voice, deps.store.get().ttsEndpoint ?? '', cacheDir, {
            gate: ttsRuntime.gate,
            synth: deps.tts?.synthesize,
            fetchImpl: deps.tts?.fetchImpl,
          })
          ttsRuntime.lastEngine = outcome.engine
          ttsRuntime.lastExternalError = outcome.externalError
          // Base64-in-JSON, not raw bytes: the host webserver's res can sit
          // behind middleware (gzip) that drops Buffer chunks; JSON survives
          // every wrapper and sentence-sized chunks make the overhead moot.
          sendJson(res, 200, { ok: true, mime: outcome.mime, engine: outcome.engine, dataBase64: outcome.bytes.toString('base64') })
        } catch (error) {
          // total chain failure (external failed over + Edge refused — e.g.
          // the mainland-403 networks of issue #18): log the truth so the
          // settings status can say 所有通道不可用 instead of 未测试
          ttsRuntime.lastEngine = null
          ttsRuntime.lastExternalError = error instanceof Error ? error.message : String(error)
          sendJson(res, 502, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/tts-endpoint') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        const raw = typeof body.endpoint === 'string' ? body.endpoint.trim() : undefined
        if (raw === undefined) {
          sendJson(res, 400, { ok: false, error: 'endpoint (string) required' })
          return
        }
        if (raw !== '') {
          // http(s) only — the channel POSTs lesson text to this URL; anything
          // else (file:, ftp:…) is a config mistake, not a use case.
          let url: URL
          try { url = new URL(raw) } catch { sendJson(res, 400, { ok: false, error: 'endpoint must be a valid http(s) URL' }); return }
          if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            sendJson(res, 400, { ok: false, error: 'endpoint must be a valid http(s) URL' })
            return
          }
        }
        const state = deps.store.get()
        state.ttsEndpoint = raw
        deps.store.save()
        // a settings change re-arms the ratchet — the user may have just
        // started the local bridge
        ttsRuntime.gate.reset()
        ttsRuntime.lastEngine = null
        ttsRuntime.lastExternalError = null
        sendJson(res, 200, { ok: true, endpoint: raw })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/mode') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (body.mode !== 'direct' && body.mode !== 'guide' && body.mode !== 'practice') {
          sendJson(res, 400, { ok: false, error: 'mode must be direct | guide | practice' })
          return
        }
        deps.store.get().mode = body.mode
        deps.store.save()
        sendJson(res, 200, { ok: true, mode: body.mode })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/budget') {
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        deps.store.get().historyBudget = body.on === true
        deps.store.save()
        sendJson(res, 200, { ok: true, on: body.on === true })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/prefs') {
        // 0.24.0: the client pushes the host interface language (the host
        // keeps <html lang> in sync with the active locale) — the apply-side
        // translation matching consumes it. Additive pref sink.
        const body = await readJsonBodySafe(req, res)
        if (body === undefined) return
        if (typeof body.interfaceLang !== 'string' || body.interfaceLang === '' || body.interfaceLang.length > 35) {
          sendJson(res, 400, { ok: false, error: 'interfaceLang (non-empty string, max 35 chars) required' })
          return
        }
        if (deps.store.get().interfaceLang !== body.interfaceLang) {
          deps.store.get().interfaceLang = body.interfaceLang
          deps.store.save()
        }
        sendJson(res, 200, { ok: true, interfaceLang: body.interfaceLang })
        return
      }
      if (req.method === 'POST' && pathname === '/lookatstudy/api/attachment') {
        // E3 (upstream composer attachments): the intake lands verbatim in the
        // study workspace (attachments/), the tutor reads it from there.
        // Issue #4: the JSON wraps the payload in base64 (~4/3 inflation), so
        // the generic 64 kB reader cap would reject everything above ~48 kB
        // and make the 20 MiB check below dead code — this route reads under
        // the inflated ceiling (20 MiB × 4/3 + envelope slack ≈ 28 MiB).
        const body = await readJsonBodySafe(req, res, 28 * 1024 * 1024)
        if (body === undefined) return
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        const data = typeof body.dataBase64 === 'string' ? body.dataBase64 : ''
        if (name === '' || data === '' || name.length > 200 || /[\/:*?"<>|]/.test(name)) {
          sendJson(res, 400, { ok: false, error: 'name and dataBase64 required (fs-safe name, max 200 chars)' })
          return
        }
        const buf = Buffer.from(data, 'base64')
        if (buf.length === 0 || buf.length > 20 * 1024 * 1024) {
          sendJson(res, 400, { ok: false, error: 'attachment must be 1B..20MiB' })
          return
        }
        try {
          const dir = join(deps.studyAreaPath, 'attachments')
          mkdirSync(dir, { recursive: true })
          const safe = `${Date.now().toString(36)}-${name.replaceAll(/[\/:*?"<>|]/g, '_')}`
          writeFileSync(join(dir, safe), buf)
          sendJson(res, 200, { ok: true, path: `attachments/${safe}`, bytes: buf.length })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      if (req.method === 'GET' && pathname.startsWith('/lookatstudy/api/attachment/')) {
        // Issue #7: read back one stored attachment — the composer's pending
        // chip thumbnail and markdown-embedded images point here. Only names
        // our own intake could have written: decoded, then re-validated (no
        // separators, no traversal, sane length).
        let name = ''
        try { name = decodeURIComponent(pathname.slice('/lookatstudy/api/attachment/'.length)) } catch { name = '' }
        if (name === '' || name.includes('..') || /[\\/]/.test(name) || name.length > 250) {
          sendJson(res, 404, { ok: false, error: 'not found' })
          return
        }
        try {
          const buf = readFileSync(join(deps.studyAreaPath, 'attachments', name))
          const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
          const mime = ext === 'png' ? 'image/png'
            : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
            : ext === 'gif' ? 'image/gif'
            : ext === 'webp' ? 'image/webp'
            : ext === 'bmp' ? 'image/bmp'
            : 'application/octet-stream'
          // content-addressed by timestamped name — immutable forever
          res.writeHead(200, { 'content-type': mime, 'cache-control': 'public, max-age=31536000, immutable' }).end(buf)
        } catch {
          sendJson(res, 404, { ok: false, error: 'not found' })
        }
        return
      }
      sendJson(res, 404, { ok: false, error: 'not found' })
    },
  })
  return () => { disposeRoutes() }
}
