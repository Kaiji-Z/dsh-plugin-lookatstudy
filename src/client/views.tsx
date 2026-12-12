/**
 * Shared pure helpers for the study panel's pieces: chat-row shapes, tree
 * status copy, quiz-option extraction, and section default expansion. The
 * panel itself lives in `panel.tsx`; since 0.14.0 nothing here touches the
 * host composer or the conversation view.
 * @module dsh-plugin-lookatstudy/client/views
 */

import { createElement } from 'react'
import type { ReactNode } from 'react'
import { tr, type StudyT } from './locale.ts'

/** One pending ask_user_question option (the host tool's own shape). */
interface AskOption {
  readonly label: string
  readonly description: string
}

/** One question of a pending ask_user_question call. */
interface AskQuestion {
  readonly id: string
  readonly header: string
  readonly multiSelect: boolean
  readonly options: readonly AskOption[]
}

/** One rendered tutor chat row (fed by session-feed's fold). */
export interface ChatRow {
  readonly key: string
  readonly role: 'user' | 'assistant' | 'error' | 'streaming' | 'thinking' | 'reasoning' | 'tool' | 'artifact' | 'ask'
  readonly text: string
  /** reasoning rows only (0.24.0): true while the reasoning is still
   * streaming — the host-style disclosure's running variant (latest-line
   * follow-end summary + sweep); false/absent on the settled row. */
  readonly running?: boolean
  /** ask rows only (0.23.0): the host's pending clarifying question with its
   *  clickable options — the panel's answer UI for ask_user_question. */
  readonly ask?: { readonly callId: string, readonly questions: readonly AskQuestion[], readonly answered: boolean }
  /** tool rows only: the chip's state (loading → done/error). */
  readonly toolState?: 'loading' | 'done' | 'error'
  /** settled tool rows only: the rendered result text (D4 hydration input). */
  readonly resultText?: string
  /** artifact rows only (D4): the matched sediment artifact. */
  readonly artifactId?: string
  readonly artifactType?: string
}

/** Small inline error surface for failed write actions (shared with settings). */
export function ActionError({ error }: { error: string | null }): ReactNode {
  if (error === null) return null
  return createElement('div', { className: 'lks-propcard-err' }, error)
}

/**
 * The thinking disclosure's collapsed one-line summary (0.24.0, the host
 * ReasoningRow contract verbatim): while RUNNING the LAST line rides (the
 * summary visibly follows the stream's tail), settled the FIRST line leads;
 * double-asterisk markers are omitted either way. Pure.
 */
export function reasoningSummaryLine(text: string, running: boolean): string {
  const visible = running
    ? ((): string => { const v = text.trimEnd(); const nl = v.lastIndexOf('\n'); return nl === -1 ? v : v.slice(nl + 1) })()
    : ((): string => { const nl = text.indexOf('\n'); return nl === -1 ? text : text.slice(0, nl) })()
  // critique 2026-11-05: CSS ellipsis cut English summaries mid-word
  // ("…usi…") — pre-truncate at the last word boundary so the cut is clean
  const capped = visible.length > 90
    ? `${visible.slice(0, 90).replace(/\s+\S*$/, '')}…`
    : visible
  return capped.replaceAll('**', '')
}

/**
 * The dedicated import session's host-list title (0.24.1): imports mint a
 * course-less one-shot session that never rides a lesson thread — a uniform
 * label keeps the host session list legible instead of auto-title noise.
 * Label slugified to one line, whole title capped. Pure.
 */
export function importSessionTitle(label: string, now: Date, t: StudyT = tr): string {
  const flat = label.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24)
  const date = `${String(now.getFullYear()).slice(2)}.${String(now.getMonth() + 1).padStart(2, '0')}.${String(now.getDate()).padStart(2, '0')}`
  return `${flat === '' ? t('import.session.title') : flat} · ${date}`
}

/**
 * Tooltip text for one course-tree status glyph. Pure (the translator is an
 * optional parameter defaulting to the active one, evaluated per call).
 */
export function statusTitle(kind: string, status: string, t: StudyT = tr): string {
  if (kind === 'exam') return t('status.exam')
  switch (status) {
    case 'mastered': return t('status.mastered')
    case 'in_progress': return t('status.in_progress')
    case 'available': return t('status.available')
    default: return t('status.locked')
  }
}

/**
 * Extract the last quiz option block (2–4 consecutive `A. …` `B. …` lines,
 * letters strictly consecutive from A) from an assistant reply — the raw text
 * of the tutor's question becomes the clickable answer surface. Pure.
 */
export function quizOptions(text: string): ReadonlyArray<{ letter: string; text: string }> {
  const runs: Array<Array<{ letter: string; text: string }>> = []
  let run: Array<{ letter: string; text: string }> = []
  const flush = (): void => {
    if (run.length >= 2) runs.push(run)
    run = []
  }
  for (const line of text.split('\n')) {
    // Two accepted shapes. The space after the letter punctuation is OPTIONAL
    // ("A.py 脚本"), and a markdown table row ("| **A** | `.py` 脚本 … |")
    // parses too — the tutor drifts into tables despite the persona's format
    // directive (live 0.14.0 catch: the quiz rendered as plain text and the
    // options stayed unclickable).
    const plain = /^([A-D])[.、:)]\s*(.+)$/.exec(line.trim())
    // critique 2026-11-05 (Jordan red flag): the tutor jams options on ONE
    // line (「A. 模型容量不够，欠拟合 B. 模型记住了训练集噪声」) — the old
    // line parser matched a run of 1 and rendered nothing tappable. Split the
    // inline B/C/D markers so the group parses like separate lines.
    let multi: ReadonlyArray<readonly [string, string]> | null = null
    if (plain !== null) {
      const segRe = /\s+([B-D])[.、:)]\s*/
      const letters: string[] = [plain[1]!]
      const parts: string[] = []
      let rest = plain[2]!
      for (;;) {
        const mm = segRe.exec(rest)
        if (mm === null || mm[1] !== String.fromCharCode(letters[letters.length - 1]!.charCodeAt(0) + 1)) break
        parts.push(rest.slice(0, mm.index))
        rest = rest.slice(mm.index + mm[0].length)
        letters.push(mm[1]!)
      }
      if (parts.length > 0) {
        parts.push(rest)
        multi = letters.map((letter, i) => [letter, parts[i]!.trim().replaceAll('**', '').replaceAll('`', '')] as const)
      }
    } else {
      // same jam, prose-prefixed (「为什么会过拟合？A. … B. … C. …」): find an
      // A marker (not preceded by a letter/digit, so USA. never fires) whose
      // B/C/D chain follows consecutively — the prefix prose is discarded and
      // the options start at their markers
      for (const am of line.matchAll(/(^|[^\p{L}\p{N}])A[.、:)]\s*/gu)) {
        const letters: string[] = ['A']
        const parts: string[] = []
        let rest = line.slice((am.index ?? 0) + am[0]!.length)
        for (let expect = 66; expect <= 68; expect++) {
          const nm = new RegExp(`(?:^|[^\\p{L}\\p{N}])${String.fromCharCode(expect)}[.、:)]`, 'u').exec(rest)
          if (nm === null) break
          parts.push(rest.slice(0, nm.index))
          rest = rest.slice(nm.index + nm[0]!.length)
          letters.push(String.fromCharCode(expect))
        }
        if (parts.length > 0) {
          parts.push(rest)
          multi = letters.map((letter, i) => [letter, parts[i]!.trim().replaceAll('**', '').replaceAll('`', '')] as const)
          break
        }
      }
    }
    const table = /^\|\s*\*{0,2}([A-D])\*{0,2}\s*\|\s*(.+?)\s*\|$/.exec(line.trim())
    const match: readonly [letter: string, text: string] | null = multi !== null
      ? null // the inline group is handled below as a unit
      : plain !== null
        ? [plain[1]!, plain[2]!]
        : table !== null
          ? [table[1]!, table[2]!.replaceAll('**', '').replaceAll('`', '')]
          : null
    if (multi !== null) {
      flush()
      runs.push(multi.map(([letter, t]) => ({ letter, text: t })))
      continue
    }
    if (match === null) {
      flush()
      continue
    }
    const nextLetter = run.length === 0 ? 'A' : String.fromCharCode(run[run.length - 1]!.letter.charCodeAt(0) + 1)
    if (match[0] === nextLetter) run.push({ letter: match[0], text: match[1] })
    else {
      flush()
      if (match[0] === 'A') run.push({ letter: match[0], text: match[1] })
    }
  }
  flush()
  return runs.at(-1) ?? []
}

/** One row of the rail search results panel. */
interface RailSearchRow {
  readonly lessonId: string
  readonly title: string
  readonly snippet: string
  readonly courseTitle: string
  readonly fromTitle: boolean
}

/**
 * Merge the rail's two search tracks into the results panel: title hits
 * (lessons whose name matches — they are also filtered into the tree) first,
 * then full-text hits not already covered, snippets carried for the body
 * matches. Pure; empty queries yield no panel.
 */
export function mergeRailSearch(
  query: string,
  lessons: ReadonlyArray<{ id: string; title: string; status: string; kind: string }>,
  textHits: ReadonlyArray<{ lessonId: string; lessonTitle: string; snippet: string; courseTitle: string }>,
): RailSearchRow[] {
  const keys = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (keys.length === 0) return []
  const rows: RailSearchRow[] = []
  const seen = new Set<string>()
  const matches = (title: string): boolean => keys.every(k => title.toLowerCase().includes(k))
  for (const lesson of lessons) {
    if (lesson.kind === 'exam' || lesson.status === 'locked' || !matches(lesson.title)) continue
    rows.push({ lessonId: lesson.id, title: lesson.title, snippet: '', courseTitle: '', fromTitle: true })
    seen.add(lesson.id)
  }
  for (const hit of textHits) {
    if (seen.has(hit.lessonId)) continue
    rows.push({ lessonId: hit.lessonId, title: hit.lessonTitle, snippet: hit.snippet, courseTitle: hit.courseTitle, fromTitle: false })
    seen.add(hit.lessonId)
  }
  return rows.slice(0, 12)
}

/**
 * A section's effective openness: the user's explicit toggle (persisted per
 * course) overrides the frontier-based default. Pure.
 */
export function effectiveOpen(
  sectionTitle: string,
  defaultOpen: boolean,
  overrides: Readonly<Record<string, boolean>>,
): boolean {
  return overrides[sectionTitle] ?? defaultOpen
}

/**
 * The narrow-mode pane picker: only valid ids, remembering the last choice
 * (upstream's narrow switcher semantics). Pure.
 */
export function pickNarrowPane(stored: string | null): 'rail' | 'chat' | 'note' {
  return stored === 'rail' || stored === 'chat' || stored === 'note' ? stored : 'chat'
}

/**
 * Issue #11 (upstream first-message auto-naming): a fresh thread's title is
 * the sending text, single-lined and length-capped — the switcher chip
 * truncates via CSS, storage keeps a sane whole title. Pure.
 */
export function threadAutoTitle(text: string, max = 80): string {
  // critique 2026-11-05: raw prompt text leaked machinery names into the
  // switcher menu (「导入课程：用 study_import_url 导…」) — mechanical tool
  // tokens collapse to a plain word before the length cap
  const oneLine = text.trim().replace(/\bstudy_[a-z0-9_]+\b/gi, '工具调用').replace(/\s+/g, ' ')
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

/**
 * critique 2026-11-05: the failed-tool retry resends the prompt that started
 * the failing turn — walk backwards to the NEAREST user row and stop there.
 * Assistant/tool rows in between belong to the same turn (the tutor's prose
 * and tool traffic precede the error), so they never terminate the walk.
 * Returns null when no such user row exists. Pure.
 */
export function retryPromptOf(rows: ReadonlyArray<{ role: string; text: string }>, fromIndex: number): string | null {
  for (let j = fromIndex - 1; j >= 0; j--) {
    const r = rows[j]
    if (r === undefined) break
    if (r.role === 'user') return r.text
  }
  return null
}

interface ThreadPillRow { id: string; title: string; current: boolean, touchedLessons?: string[], kind?: 'chat' | 'review' }

/**
 * Issue #11: the switcher's rows = the CURRENT lesson's thread group (upstream
 * v0.5 节点 = 会话组) — every thread, freshest first, the active one marked.
 * Pure.
 */
export function threadGroupPills(group: { active: string | null; threads: ReadonlyArray<{ id: string; title: string; lastAt: string; status?: string, touchedLessons?: string[], kind?: 'chat' | 'review' }> } | undefined): ThreadPillRow[] {
  if (group === undefined) return []
  // upstream: archived threads leave the switcher list entirely (their gear
  // menu has no unarchive entry; the state API keeps archived:false symmetric)
  return group.threads
    .filter(t => t.status !== 'archived')
    .slice()
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))
    .map(t => ({ id: t.id, title: t.title, current: t.id === group.active, touchedLessons: t.touchedLessons, kind: t.kind }))
}

/**
 * 0.23.0 course scope: the coverage label under a course-scoped thread — the
 * lessons it has been sent from, by section order, capped at three titles
 * with an 等 N 课时 tail. Empty/undefined coverage renders '' (lesson-scoped
 * threads show nothing). Pure.
 */
export function threadCoverageLabel(touched: string[] | undefined, courses: ReadonlyArray<{
  courseId: string
  sections: ReadonlyArray<{ lessons: ReadonlyArray<{ id: string, title: string }> }>
}>): string {
  if (touched === undefined || touched.length === 0) return ''
  const titleOf = new Map<string, string>()
  for (const c of courses) for (const s of c.sections) for (const l of s.lessons) titleOf.set(l.id, l.title)
  const titles = touched.map(id => titleOf.get(id)).filter((t): t is string => t !== undefined)
  if (titles.length === 0) return ''
  const head = titles.slice(0, 3).join(' · ')
  return titles.length > 3 ? `${head} 等 ${String(titles.length)} 课时` : head
}

/**
 * Default expansion for one rail section: collapsed when every study lesson is
 * done (mastered) or not yet reachable (locked). The focus lesson's section
 * stays open; exam nodes never force a section open. Pure.
 */
export function sectionDefaultOpen(section: { lessons: ReadonlyArray<{ kind: string; status: string; focus: boolean }> }): boolean {
  return section.lessons.some(l => l.focus || (l.kind !== 'exam' && l.status !== 'mastered' && l.status !== 'locked'))
}

/**
 * C1 sticky-follow: the stream follows new rows only while the reader is
 * within `tolerance` of the bottom (upstream's 80px rule — scroll up and the
 * feed stops chasing you). Pure.
 */
export function isStuck(scrollTop: number, scrollHeight: number, clientHeight: number, tolerance = 80): boolean {
  return scrollHeight - scrollTop - clientHeight <= tolerance
}

/**
 * C12 touch pane swipe: a horizontal flick (>50px, dominance >2x) switches the
 * narrow pane neighbor; anything else is not a pane gesture. Pure
 * (upstream swipeTarget semantics).
 */
export function swipePane(pane: 'rail' | 'chat' | 'note', dx: number, dy: number): 'rail' | 'chat' | 'note' | null {
  if (Math.abs(dx) < 50 || Math.abs(dx) <= 2 * Math.abs(dy)) return null
  const order: ReadonlyArray<'rail' | 'chat' | 'note'> = ['rail', 'chat', 'note']
  const idx = order.indexOf(pane)
  if (idx < 0) return null
  const next = dx < 0 ? idx + 1 : idx - 1
  return next >= 0 && next < order.length ? order[next]! : null
}

/**
 * Phone-form guard for `swipePane`: a flick is only a pane gesture where a
 * finger drag is not ALREADY something else. `blocks` names the nodes a drag
 * must not be stolen from — text fields (the drag selects text) and boxes
 * that can scroll horizontally right now (code blocks, wide tables, the
 * starters strip — the drag scrolls them). The walk climbs from the touch
 * target through `parent` to the pane root (`boundary`), so nothing outside
 * the pane body is consulted. Live-caught on a phone viewport: one 120px
 * flick inside the chat stream flipped 对话 → 黑板, and the same handler sat
 * under every code block in the thread. Pure — the node type, the parent
 * step and the block test are all the caller's, so no DOM type leaks in.
 * @param target - the touch's target element.
 * @param boundary - the pane body the touch handlers ride (null = walk to the root).
 * @param parent - the next node up the chain (null ends it).
 * @param blocks - whether a drag starting at this node is text selection or a horizontal scroll.
 * @returns whether the gesture may switch panes.
 */
export function swipeEligible<N>(
  target: N | null,
  boundary: N | null | undefined,
  parent: (node: N) => N | null,
  blocks: (node: N) => boolean,
): boolean {
  for (let node = target; node !== null; node = parent(node)) {
    if (blocks(node)) return false
    if (node === boundary) return true
  }
  return true
}

/**
 * C12 selection-popover settle: coarse pointers need a longer quiet window
 * (upstream's 600/250 two-tier). Pure.
 */
export function settleMs(coarse: boolean): number {
  return coarse ? 600 : 250
}

/**
 * C9 interleaved review: pick one due lesson at random (Math.random; empty in,
 * null out). Pure.
 */
export function pickRandomDue<T>(items: readonly T[]): T | null {
  if (items.length === 0) return null
  return items[Math.floor(Math.random() * items.length)] ?? null
}

/**
 * Display-side section-title humanizer (0.19 critique round): import-design
 * section ids arrive as repo-folder slugs ("0-course-setup", "1-Intro") —
 * strip the leading episode number, hyphen/underscore runs become spaces.
 * Keys, anchors, and ids stay raw; this is presentation only. Never returns
 * an empty string (a title that humanizes to nothing keeps its raw form).
 */
export function humanizeSectionTitle(raw: string): string {
  const t = raw
    .trim()
    .replace(/^\d+[.\-_ ]+/, '')
    .replace(/[\-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return t === '' ? raw.trim() : t
}

/** Bar-segment plan for the context figures panel (breakdown-proportioned). */
interface CtxSegment { key: string; cls: string; width: number }

/**
 * Proportion the panel's bar through the host's heuristic composition, in the
 * segment order system → tools → messages; without a breakdown a single
 * brand segment carries the whole reading. A zero-width part is dropped.
 */
export function ctxSegments(pct: number, breakdown: { systemTokens: number; toolsTokens: number; messageTokens: number } | null): CtxSegment[] {
  if (pct <= 0) return []
  if (breakdown === null) return [{ key: 'total', cls: '', width: pct }]
  const bd = breakdown
  const total = bd.systemTokens + bd.toolsTokens + bd.messageTokens
  if (total <= 0) return [{ key: 'total', cls: '', width: pct }]
  return ([
    ['sys', bd.systemTokens],
    ['tools', bd.toolsTokens],
    ['msgs', bd.messageTokens],
  ] as const)
    .map(([key, tokens]) => ({ key, cls: key, width: pct * tokens / total }))
    .filter(s => s.width > 0)
}

/** Compact token figure for the context panel (host formatTokens arrangement). */
export function fmtTokens(value: number): string {
  if (value < 1000) return String(value)
  if (value < 1_000_000) return `${String(Math.round(value / 100) / 10)}K`
  return `${String(Math.round(value / 100_000) / 10)}M`
}

/**
 * Panel-facing error text (0.19 critique round): raw err.message (host RPC
 * internals like "prompt rejected: …") never renders in the DOM — the user
 * gets one honest locale line, the raw error goes to the console.
 */
export function friendlyError(err: unknown, kind: 'send' | 'action' = 'action', t = tr): string {
  console.error('[lookatstudy]', err)
  return t(kind === 'send' ? 'error.send' : 'error.action')
}


/**
 * Unwrap a Remote-channel response (issue #15, dsh 0.2.1-rc.3): remote calls
 * may resolve with the RPC envelope `{ ok: true, value }` / `{ ok: false,
 * error: { code, message } }` instead of the bare value older hosts returned.
 * Enveloped failures THROW (code + message) so they land in the caller's
 * rejection path; bare and envelope-free responses pass through untouched —
 * one code path serves every host generation. Pure.
 */
export function unwrapRemoteValue(res: unknown): unknown {
  if (res !== null && typeof res === 'object' && 'ok' in res) {
    const r = res as { ok?: unknown; value?: unknown; error?: { code?: unknown; message?: unknown } }
    if (r.ok === true) return r.value
    if (r.ok === false) {
      const code = typeof r.error?.code === 'string' && r.error.code !== '' ? r.error.code : 'unknown'
      const message = typeof r.error?.message === 'string' ? r.error.message : 'remote call failed'
      throw new Error(`${code}: ${message}`)
    }
  }
  return res
}

interface ModelFaceGroup { id: string; name: string; models: Array<{ id: string; name: string; effort?: string }> }

/**
 * The model chip's catalog fold (ModelFaceChip load()): unwrap the remote
 * envelope, then project providers → models → default effort with '?'
 * fallbacks for missing ids/names. Accepts BOTH the bare `{ groups }` shape
 * and the rc.3 `{ ok, value: { groups } }` envelope; an `ok: false` envelope
 * throws. Pure.
 */
export function modelCatalogGroups(res: unknown): ModelFaceGroup[] {
  const cat = unwrapRemoteValue(res) as { groups?: Array<{ id?: string; name?: string; models?: Array<{ id?: string; name?: string; reasoning?: { efforts?: Array<{ id?: string }>, defaultEffort?: string } }> }> } | null | undefined
  return ((cat ?? {}).groups ?? []).map(g => ({
    id: g.id ?? '?', name: g.name ?? g.id ?? '?',
    models: (g.models ?? []).map(m => ({ id: m.id ?? '?', name: m.name ?? m.id ?? '?', effort: m.reasoning?.defaultEffort ?? m.reasoning?.efforts?.[0]?.id })),
  }))
}

/** The two host faces behind the model chip: read the catalog, switch the model. */
export interface ModelCatalogFace {
  /** Read the deployment catalog (providers → models → efforts). */
  readonly catalog: () => Promise<unknown>
  /** Switch one thread's model (and reasoning effort) on the host. */
  readonly selectModel: (req: Record<string, unknown>) => Promise<unknown>
}

/**
 * The chip's faces across host generations. dsh 0.2.3-alpha.3 moved the
 * deployment model catalog off the Session Remote namespace: `remote.session
 * .modelCatalog()` no longer exists there, the read is `remote.models
 * .catalog()` (the settings controller's namespace), while `selectModel`
 * stayed on `remote.session`. `modelsCatalog` is that newer read, armed by
 * apply()'s RUNTIME inject of `'remote.models'` (index.ts) — it can never be
 * read off the injected `remote` object here: cordis reflect rewrites
 * `remote.models` to the nested context key and refuses it unless injected
 * (`cannot get property "remote.models" without inject`), and the key is
 * absent on every earlier host, so listing it statically would gate the
 * plugin's activation there. With no armed reader the session-namespace read
 * serves every earlier host. Both faces are called ON their namespace — a
 * host service method extracted from its receiver throws inside the service
 * (the alpha retain lesson). Pure.
 * @param remote - the client `remote` service, any shape (its `session` namespace is injected).
 * @param modelsCatalog - the armed `remote.models.catalog()` reader, or undefined where the host has no such namespace.
 * @returns both faces, or undefined when either is missing (the chip stays read-only).
 */
export function resolveModelCatalogFace(
  remote: unknown,
  modelsCatalog: (() => Promise<unknown>) | undefined = undefined,
): ModelCatalogFace | undefined {
  type Ns = Record<string, unknown>
  const session = (remote as { session?: Ns } | null | undefined)?.session
  const select = session?.selectModel
  if (typeof select !== 'function') return undefined
  let catalog = modelsCatalog
  if (catalog === undefined) {
    if (session === undefined || typeof session.modelCatalog !== 'function') return undefined
    catalog = () => (session.modelCatalog as () => Promise<unknown>)()
  }
  return {
    catalog,
    selectModel: req => (select as (req: Record<string, unknown>) => Promise<unknown>).call(session, req),
  }
}

/**
 * critique 2026-11-05 (P1): the tutor's closing ask rendered TWICE per turn —
 * emoji bullets inside the message body AND the identical starter chips below
 * the stream. The in-body copy is dead text (the chips are the tappable ones),
 * so when a recognizable ask block sits in the message's back third, strip it
 * AND its short parenthetical tail (live-caught: the tutor appends one line
 * like 「（课文正在右侧黑板栏，随时可对照。）」 after the bullets).
 * Conservative: the block needs ≥2 label lines, may carry blank lines inside,
 * at most 2 content lines may follow it, and the message can never be emptied.
 * Pure. Emoji/leading-symbol differences normalize away before comparing.
 */
export function stripDuplicateAsk(text: string, starterLabels: readonly string[]): string {
  const normalize = (s: string): string => s.replace(/^[\p{P}\p{S}\p{Zs}\s]+/gu, '').replace(/[\p{P}\p{S}\s]+$/gu, '')
  const labels = starterLabels.map(l => normalize(l)).filter(l => l.length >= 2)
  if (labels.length === 0 || text.length === 0) return text
  const lines = text.split('\n')
  const isLabel = (i: number): boolean => labels.includes(normalize(lines[i] ?? ''))
  // find the LAST run of label lines (blank lines allowed inside a run)
  let best: { start: number; end: number } | null = null
  let i = 0
  while (i < lines.length) {
    if (!isLabel(i)) { i += 1; continue }
    const start = i
    let end = i
    let blanks = 0
    let j = i + 1
    while (j < lines.length) {
      if (isLabel(j)) { end = j; blanks = 0; j += 1 }
      else if ((lines[j] ?? '').trim() === '' && j + 1 < lines.length && isLabel(j + 1)) { blanks += 1; j += 1 }
      else break
    }
    best = { start, end }
    i = Math.max(j, start + 1)
  }
  if (best === null) return text
  const matched = best.end - best.start + 1
  if (matched < 2) return text
  const tail = lines.slice(best.end + 1).filter(l => (l ?? '').trim() !== '')
  if (tail.length > 2) return text // real content follows — not an ask block
  if (best.start === 0 && best.end === lines.length - 1) return text // never empty
  if (best.start < lines.length / 3) return text // only strip from the back third
  return lines.slice(0, best.start).join('\n').trimEnd()
}
