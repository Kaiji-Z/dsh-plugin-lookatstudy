/**
 * The study panel — the sidebar-entry surface that takes over the center
 * column, arranged like upstream LookatStudy's app (App.tsx): 左 course rail
 * (tree/import/review) | 中 the tutor chat stream with its OWN composer (the
 * host composer is never involved) | 右 the notebook (讲解/概念图/笔记).
 *
 * Interaction model aligned with upstream: opening a lesson only FOCUSES it
 * (state-side attempt: in_progress + BKT seed + unlocks — zero LLM); the
 * tutor engages when the learner sends a message or taps a starter, which
 * lazily mints and stages the lesson's thread and prompts through the host's
 * session face. The host is exactly the conversation-model + agent-turn
 * engine; the thread's event window streams the reply back into the chat.
 * @module dsh-plugin-lookatstudy/client/panel
 */

import { createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, TouchEvent as ReactTouchEvent } from 'react'
import {
  IconBoltFill16, IconBookFill16, IconCrownFill16, IconDownloadOutline16, IconFlameFill16, IconArrowUpFill16, IconCloseFill16, IconPinFill16,
  IconGoalOutline16, IconGlobeOutline14,
  IconMaximizeOutline16, IconRefreshOutline16, IconStarFill16, IconTrashOutline16, IconWarningOutline16, IconWrenchOutline16,
  IconPlusOutline16, IconLinkOutline16, IconDocOutline16, IconFolderOutline16, IconBoxOutline16, IconSoundOutline16, IconThinkOutline16, IconBookOutline16, IconPenOutline16, IconPauseOutline16, IconStopFill16, IconPaperclipOutline16 } from './icons.tsx'
import type { ClientContext, SessionPromptFace } from './faces.ts'
import { acquireStageReference, stageSession, stagingMode } from './stage-session.ts'
import { useStudy, storedTtsVoice } from './data.ts'
import { renderMarkdown } from '../markdown.ts'
import { threadOwnerKey } from '../thread-key.ts'
import { enhanceRendered } from './enhance.ts'
import { normalizeMathNotation } from '../vendor/math-normalize.ts'
import { PaneResizeHandle } from './paneresize.tsx'
import {
  CHAT_HARD_FLOOR, CHAT_MAX, HANDLE_W, HANDLES_W, NOTE_MIN, RAIL_DEFAULT, RAIL_MAX, RAIL_MIN,
  clampChatCandidate, clampRailCandidate, defaultChatWidth, panelZoomOf, parseStoredWidth, solvePaneWidths,
} from './pane-resize.ts'
import { ctxSegments, fmtTokens } from './views.tsx'
import { renderLessonConceptMap } from './diagrams.ts'
import { speechSentencesOf } from '../vendor/speech-text.ts'
import { markReadingSentence, clearReadingMark, clearReadingHighlightRegistry, resetReadingCursor, centerReadingRangeInView } from './reading-mark.ts'
import { speakMathInSentence } from '../vendor/math-speech.ts'
import { feedRows, feedLastSeq, feedTurnActive, feedWindowTruncated, pageBackFeedWindow, hydrateArtifactRows, sedimentBacklog, importProgressOf, importJobDead, TURN_STALL_MS, turnStalled, type FeedWindow } from './session-feed.ts'
import { ErrorBoundary, ContentBoundary } from './error-boundary.tsx'
import { wireCodeBlockCopy } from './codeblock.ts'
import { panelTheme, subscribePanelTheme, followHostTheme, subscribeFollowHostTheme, readingWidthPref, setReadingWidthPref, subscribeReadingWidth } from './theme.ts'
import { ReadAloudController, type ReadAloudStatus, type SpeechEngine } from './readaloud.ts'
import { toastStore, type ToastItem, type ToastSeverity } from './toast.ts'
import { ArtifactCard, FoldableArtifactCard, FoldableQuizCard, markArtifactsSeen, unseenArtifacts, type ArtifactRow } from './artifact-cards.tsx'
import { showStudyToast } from './toast.ts'
import { applyHighlights, getTextModel, locateInModel, planSegments } from './highlights.ts'
import { statusTitle, quizOptions, sectionDefaultOpen, mergeRailSearch, effectiveOpen, pickNarrowPane, isStuck, swipePane, swipeEligible, settleMs, pickRandomDue, friendlyError, threadAutoTitle, threadGroupPills, threadCoverageLabel, reasoningSummaryLine, importSessionTitle, unwrapRemoteValue, modelCatalogGroups, resolveModelCatalogFace, retryPromptOf, stripDuplicateAsk, type ChatRow, type ModelCatalogFace } from './views.tsx'
import { ListSectionView, nextStudyAfterView, sectionWorldOf } from './maprail.tsx'
import { GlobalTooltip } from './tooltip.tsx'
import { ConfirmCard } from './confirmcard.tsx'
import { ExamView, type ExamSession } from './examview.tsx'
import { CelebrationLayer } from './celebration-layer.tsx'
import { CanvasStage } from './canvasstage.tsx'
import { celebrate, celebrationDiff, type CelebrationSnapshot } from './celebration.ts'
import { tr } from './locale.ts'

/** The three souls in pill order (same shape as the study tab's pills). */
const MODES: ReadonlyArray<{ id: 'direct' | 'guide' | 'practice'; labelKey: string; hintKey: string }> = [
  { id: 'direct', labelKey: 'soul.direct', hintKey: 'soul.direct.hint' },
  { id: 'guide', labelKey: 'soul.guide', hintKey: 'soul.guide.hint' },
  { id: 'practice', labelKey: 'soul.practice', hintKey: 'soul.practice.hint' },
]

const ZONES: ReadonlyArray<readonly [string, string]> = [
  ['understand', 'zone.understand'],
  ['record', 'zone.record'],
  ['practice', 'zone.practice'],
]

/** Toast severity glyph (P6): the state color rides the icon, text stays ink. */
function toastIcon(severity: ToastSeverity): ReactNode {
  if (severity === 'success') return createElement(IconStarFill16, { size: 14, className: 'lks-toast-glyph ok' })
  if (severity === 'warning') return createElement(IconWarningOutline16, { size: 14, className: 'lks-toast-glyph warn' })
  if (severity === 'error') return createElement(IconWarningOutline16, { size: 14, className: 'lks-toast-glyph err' })
  if (severity === 'info') return createElement(IconGlobeOutline14, { size: 13, className: 'lks-toast-glyph info' })
  return null
}

/** The two read-aloud controllers (chat rows' and the notebook's) live in
 *  separate component subtrees and stopped only themselves — a chat-row play
 *  and a lesson read could run concurrently (overlapping Edge fetches, two
 *  audio streams). One registry: each side registers its stopper, stops the
 *  others before starting, and a focus-lesson change stops every surface. */
const readStopRegistry = new Map<string, () => void>()
function registerReadStop(id: string, stop: () => void): () => void {
  readStopRegistry.set(id, stop)
  return () => { if (readStopRegistry.get(id) === stop) readStopRegistry.delete(id) }
}
function stopOtherReads(self: string): void {
  for (const [id, stop] of readStopRegistry) if (id !== self) stop()
}

/** C6: locate a note's quote in the prose — wrap, flash, scroll into view. */
function locateNoteQuote(quote: string, prose: HTMLElement | null): void {
  if (prose === null || quote.trim() === '') return
  const model = getTextModel(prose, { includeMarks: true })
  const hit = locateInModel(model, quote, undefined)
  if (hit === null) return
  prose.querySelectorAll('mark.lks-flash').forEach(m => { m.replaceWith(...m.childNodes) })
  for (const seg of planSegments(model.nodes, hit.start, hit.end)) {
    const entry = model.nodes[seg.index]!
    const mid = seg.localStart > 0 ? entry.node.splitText(seg.localStart) : entry.node
    const localEnd = seg.localEnd - seg.localStart
    if (mid.textContent !== null && mid.textContent.length > localEnd) mid.splitText(localEnd)
    const mark = document.createElement('mark')
    mark.className = 'lks-flash'
    mid.parentElement?.insertBefore(mark, mid)
    mark.appendChild(mid)
    mark.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
}

/** Upstream v0.37 boundary card: lessons whose card the learner dismissed
 *  (persisted so a remount does not re-nag about an already-mastered lesson). */
const BOUNDARY_DISMISS_KEY = 'lks-boundary-dismissed'
function boundaryDismissedLessons(): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(BOUNDARY_DISMISS_KEY) ?? '[]')
    return new Set(Array.isArray(raw) ? raw.filter(s => typeof s === 'string') : [])
  } catch { return new Set() }
}

function decidedBadgeOf(decided: Record<string, { kind: 'accepted' | 'declined'; title: string }>): { kind: 'accepted' | 'declined'; title: string } | null {
  const entries = Object.values(decided)
  return entries.length > 0 ? entries[entries.length - 1]! : null
}

function examOpen(lessons: ReadonlyArray<{ kind: string; masteryPct: number | null }>): boolean {
  return lessons.every(l => l.kind !== 'study' || (l.masteryPct ?? 0) >= 50)
}

function titleMatches(title: string, query: string): boolean {
  const keys = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return keys.every(k => title.toLowerCase().includes(k))
}

/** The panel's send: text plus (issue #11) an optional thread title and a
 * optional target lesson (review routing into another lesson's group). */
type PanelSend = (text: string, threadTitle?: string, targetLessonId?: string) => void

/**
 * Whether the host session list actually knows a bound thread id. A restart
 * can drop young sessions from persistence; an empty byId means the list has
 * not hydrated yet (assume known — the send's own open surfaces a real error).
 * Pure over the injected list snapshot.
 */
export function sessionKnown(ctx: ClientContext, id: string): boolean {
  const byId = (ctx.sessions.list?.getSnapshot() as { byId?: Readonly<Record<string, unknown>> } | undefined)?.byId
  if (byId === undefined) return true
  return Object.keys(byId).length === 0 ? true : id in byId
}

/** One rendered chat row (shared shape with the read-aloud era's renderer). */
/** One assistant row's audio controls (C11): speak/stop + n/total + karaoke.
 *  `tail` marks the turn's last assistant row — its action stays always
 *  visible; earlier rows reveal on hover, the host IconActions way. */
interface RowAudio {
  playing: boolean
  index: number
  total: number
  tail?: boolean
  onPlay: (key: string) => void
  onStop: () => void
}

/**
 * The quote-popover gesture lifecycle (C12 + the 2026-08-22 upstream
 * user-decided behavior): selectionchange WITH text is a change stream
 * (desktop drag in progress / mobile handle drag) — hide immediately; only a
 * stable selection (pointer released, no gesture) evaluates and lands the
 * popover. Shared by the teach-prose and the chat-stream selection engines
 * (issue #18 ported the chat one from upstream ChatStream).
 */
function useQuotePopover(evaluate: () => void, hide: () => void): void {
  useEffect(() => {
    // C12: coarse pointers need a longer quiet window before the popover lands.
    const SETTLE = settleMs(typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    let hideTimer: ReturnType<typeof setTimeout> | null = null
    let gesture = false
    const selectionHasText = (): boolean => (window.getSelection()?.toString().trim().length ?? 0) >= 2
    const onChange = (): void => {
      if (selectionHasText()) {
        if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null }
        hide()
        if (settleTimer !== null) clearTimeout(settleTimer)
        settleTimer = setTimeout(() => {
          settleTimer = null
          if (!gesture && selectionHasText()) evaluate()
        }, SETTLE)
      } else if (hideTimer === null) {
        hideTimer = setTimeout(hide, 250)
      }
    }
    const onDown = (e: PointerEvent): void => {
      const el = e.target as Element | null
      if (el?.closest?.('[data-lks-quote-btn]') !== null) return
      gesture = true
    }
    const onUp = (): void => {
      gesture = false
      if (settleTimer !== null) { clearTimeout(settleTimer); settleTimer = null }
      if (hideTimer === null && selectionHasText()) evaluate()
    }
    document.addEventListener('selectionchange', onChange)
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onUp, true)
    return () => {
      document.removeEventListener('selectionchange', onChange)
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onUp, true)
      if (settleTimer !== null) clearTimeout(settleTimer)
      if (hideTimer !== null) clearTimeout(hideTimer)
    }
  }, [evaluate, hide])
}

function chatRow(row: ChatRow, interactive?: { send: PanelSend, answerAsk?: (label: string) => void, retry?: () => void }, audio?: RowAudio): ReactNode {
  if (row.role === 'user') {
    // issue #16: the _markdown_lks suffix opts the message containers into
    // the ecosystem markdown convention ([class*="_markdown_"]) — theme
    // plugins (dsh-markdown-xyy &c.) scope their typography layer to that
    // substring; inert wherever no such plugin is installed.
    return createElement('div', { key: row.key, className: 'lks14-msg lks14-msg-user _markdown_lks', 'data-msg-id': row.key }, row.text)
  }
  if (row.role === 'reasoning') {
    // 0.24.0: the host-style thinking disclosure (ReasoningRow port) — live
    // rows stream the LATEST line follow-end with the sweep, settled rows
    // lead with the FIRST line; expanding reveals the full text.
    const running = row.running === true
    return createElement('details', {
      key: row.key,
      className: 'lks14-reasoning',
      'data-state': running ? 'running' : 'ok',
      'data-testid': 'reasoning-row',
    },
      createElement('summary', { className: 'lks14-reasoning-row' },
        createElement(IconThinkOutline16, { size: 14 }),
        createElement('span', { className: 'lks14-reasoning-title' }, tr('chat.think')),
        createElement('span', { className: 'lks14-reasoning-sep', 'aria-hidden': true }),
        createElement('span', { className: 'lks14-reasoning-summary', 'data-follow-end': running || undefined },
          createElement('span', { className: 'lks14-reasoning-sumtext' }, reasoningSummaryLine(row.text, running)))),
      createElement('div', { className: 'lks14-reasoning-body' }, row.text))
  }
  if (row.role === 'tool') {
    // C14: the three-state chip (loading dots / done check / error cross).
    // critique 2026-11-05: a failed row was a dead end — a one-click retry
    // re-sends the turn's user message (the retry resubmits the whole turn;
    // the rate limiter and idempotent tools make that safe).
    return createElement('div', { key: row.key, className: 'lks14-toolchip' + ' ' + String(row.toolState ?? 'loading') },
      row.toolState === 'done' ? '✓' : row.toolState === 'error' ? '×' : createElement('i', null),
      createElement('span', null, row.text),
      row.toolState === 'error' && interactive?.retry !== undefined
        ? createElement('button', { className: 'lks14-toolretry', onClick: interactive.retry }, tr('chat.retry'))
        : null)
  }
  if (row.role === 'ask' && row.ask !== undefined) {
    // 0.23.0: the host's ask_user_question answers IN THE PANEL. The tool
    // parks the turn until a human picks an option — before this row the
    // options only lived in the hidden host column and a pending ask read as
    // the panel freezing (owner-visible gap, live-caught 2026-09-14). The
    // answer rides cancel+send: a parked turn never drains a queued message
    // on its own, so the bridge cancels the parked turn first (the abort is
    // clean — ASK_ABORTED) and sends the option label as the reply; the
    // tutor just asked, so the label is a fully coherent answer.
    const answered = row.ask.answered
    return createElement('div', { key: row.key, className: `lks14-askrow${answered ? ' answered' : ''}`, 'data-testid': 'ask-row' },
      createElement('div', { className: 'lks14-askhead' }, tr('ask.title')),
      ...row.ask.questions.map(q => createElement('div', { key: q.id, className: 'lks14-askq' },
        q.header !== '' ? createElement('div', { className: 'lks14-askq-h' }, q.header) : null,
        ...q.options.map(opt => createElement('button', {
          key: opt.label,
          className: 'lks14-askopt',
          disabled: answered || interactive?.answerAsk === undefined,
          'data-testid': 'ask-option',
          onClick: () => { interactive?.answerAsk?.(opt.label) },
        },
          createElement('span', { className: 'lks14-askopt-label' }, opt.label),
          opt.description !== '' ? createElement('span', { className: 'lks14-askopt-desc' }, opt.description) : null)),
        q.options.length === 0 ? createElement('div', { className: 'lks14-askfree' }, tr('ask.free')) : null)),
      answered ? createElement('div', { className: 'lks14-askdone' }, tr('ask.answered')) : null)
  }
  const cls = row.role === 'streaming' ? 'lks14-msg lks14-msg-assistant streaming _markdown_lks' : 'lks14-msg lks14-msg-assistant _markdown_lks'
  // D8: every markdown surface renders through a boundary — a poisoned row
  // degrades to the inline warning + retry, never unmounts the pane.
  // Math folds to $..$ before render (upstream ChatStream's normalizeMathNotation
  // wrap) so the feed-enhance pass below can KaTeX it.
  const body = createElement(ErrorBoundary, { key: `b-${row.key}` },
    createElement('div', {
      className: cls,
      'data-row-key': row.key,
      // issue #18 (chat-selection port): the stable feed row key (journal
      // seq) anchors selection notes; the transient streaming row never
      // carries one (its key is replaced when the message settles)
      ...(row.role === 'streaming' ? {} : { 'data-msg-id': row.key }),
      dangerouslySetInnerHTML: { __html: renderMarkdown(normalizeMathNotation(row.text)) },
    }))
  if (audio !== undefined && row.role === 'assistant') {
    // 2026-11-06 redesign (owner): the chat read-aloud rides the HOST's
    // message IconActions anatomy — the same small icon-only action row the
    // host puts under every answer (复制 / 好的回答 / 分支): 28px transparent
    // glyph button, hover glow, reveal-on-hover for earlier rows while the
    // turn tail stays put. Playing rows never hide (the n/total is live).
    return createElement('div', {
      key: row.key,
      className: `lks14-msgwrap${audio.tail === true ? ' lks14-msgtail' : ''}${audio.playing ? ' lks14-playing' : ''}`,
    },
      body,
      createElement('div', { className: 'lks14-msgactions' },
        createElement('button', {
          className: 'lks14-msgaction',
          'data-testid': 'msg-speak-toggle',
          title: audio.playing ? tr('read.stop') : tr('msg.speak'),
          'aria-label': audio.playing ? tr('read.stop') : tr('msg.speak'),
          onClick: () => { if (audio.playing) audio.onStop(); else audio.onPlay(row.key) },
        },
          audio.playing
            ? createElement(IconPauseOutline16, { size: 15 })
            : createElement(IconSoundOutline16, { size: 15 })),
        audio.playing ? createElement('span', { className: 'lks14-msgaction-n' }, `${String(audio.index + 1)}/${String(audio.total)}`) : null))
  }
  const options = interactive === undefined || row.role === 'streaming' ? [] : quizOptions(row.text)
  if (options.length < 2) return body
  return createElement('div', { key: row.key, className: 'lks14-turn' },
    body,
    createElement('div', { className: 'lks14-quiz', 'data-tooltip': tr('quiz.title') },
      ...options.map(opt => createElement('button', {
        key: opt.letter,
        className: 'lks14-opt',
        onClick: () => { interactive?.send(tr('quiz.answer', { letter: opt.letter, text: opt.text })) },
      },
        createElement('span', { className: 'lks14-optletter' }, opt.letter),
        createElement('span', null, opt.text))),
    ))
}

/** Build the panel component bound to the client services. */
export function studyPanelView(ctx: ClientContext): () => ReactNode {
  return function StudyPanel(): ReactNode {
    return createElement(StudyPanelBody, { ctx, key: 'panel' })
  }
}

type StudyData = ReturnType<typeof useStudy>['data']

function StudyPanelBody({ ctx }: { ctx: ClientContext }): ReactNode {
  const { data, activate, setMode, setFocus, searchLessons, deleteCourse, importCoursePack, deleteNote, bindLessonSession, lessonThreadOp, setCourseScope, uploadAttachment, setInterfaceLang, reviewKickoff, endReview, revokeProposal, revokeProfileProposal, addUserNote } = useStudy()

  // 0.24.0/0.24.1: push the host interface language to the plugin state (the
  // host keeps <html lang> in sync with the active locale) — study_apply_design
  // matches it against a repo's translation mirrors. Desktop hosts may set
  // html lang LATER than the plugin mounts (or never), so: re-read on locale
  // flips, settle re-reads (the theme.ts P16 precedent), and the navigator
  // language as the last resort.
  useEffect(() => {
    const read = (): void => {
      let lang = document.documentElement.lang
      if (!/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(lang)) lang = navigator.language
      if (/^[a-z]{2,3}(-[A-Za-z0-9]+)*$/.test(lang)) void setInterfaceLang(lang).catch(() => { /* the next read retries */ })
    }
    read()
    const t1 = setTimeout(read, 600)
    const t2 = setTimeout(read, 2400)
    const off = ctx.locale?.subscribe(read)
    return () => { clearTimeout(t1); clearTimeout(t2); off?.() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // D8: the shared CodeBlock's delegated copy wire — one listener for every
  // zone the markdown pipeline feeds (chat, prose, notes).
  useEffect(() => { wireCodeBlockCopy() }, [])
  // P16: the skin follows the host theme store (wirePanelTheme drives it).
  const [theme, setTheme] = useState(panelTheme)
  // sync-on-mount: if the theme transitioned between this component's state
  // initialization and its subscription, the live value pulls it back.
  useEffect(() => {
    const sync = (): void => { setTheme(panelTheme()) }
    sync()
    return subscribePanelTheme(sync)
  }, [])
  // issue #16: the opt-in ecosystem-theme bridge (settings toggle) — the
  // panel root carries data-lks-follow-host and the skin's neutral ladder
  // resolves through the host --dsw-alias-* tokens (theme.ts).
  const [followHost, setFollowHost] = useState(followHostTheme)
  useEffect(() => {
    const sync = (): void => { setFollowHost(followHostTheme()) }
    sync()
    return subscribeFollowHostTheme(sync)
  }, [])
  // critique C13: the reading-column width preference (tiers | free)
  const [readWidth, setReadWidth] = useState(readingWidthPref)
  useEffect(() => {
    const sync = (): void => { setReadWidth(readingWidthPref()) }
    sync()
    return subscribeReadingWidth(sync)
  }, [])
  // E7: the panel font scale — three tiers persisted locally (zoom scales the
  // px-fixed panel layout in Chromium without rewriting every font rule).
  const [zoomTier, setZoomTier] = useState<number>(() => {
    // Render-path read: the ACCESS itself throws under "block all cookies"
    // (before any guarded body could run), and no boundary sits above this —
    // so the initializer carries its own guard.
    try {
      const raw = localStorage.getItem('dsh-plugin-lookatstudy:zoom')
      const n = raw === null ? NaN : Number(raw)
      return Number.isFinite(n) ? Math.min(1.1, Math.max(0.9, n)) : 1
    } catch { return 1 }
  })
  const setZoom = (next: number): void => {
    const clamped = Math.min(1.1, Math.max(0.9, Math.round(next * 10) / 10))
    setZoomTier(clamped)
    try { localStorage.setItem('dsh-plugin-lookatstudy:zoom', String(clamped)) } catch { /* storage denied — session-only */ }
  }
  // v0.29 pane-resize port (upstream issue #14): rail/chat widths are the only
  // persisted numbers (null = responsive CSS defaults); the notebook column
  // always eats the remainder. Drags write imperatively through the handles;
  // commits land here and a layout effect republishes the container-level CSS
  // vars (--lks-rail-w / --lks-chat-w) before paint, then clears the drag's
  // inline widths — same value, no flash, no stale inline overriding later
  // re-solves when the host column narrows.
  const [railW, setRailW] = useState<number | null>(() => {
    try { return parseStoredWidth(localStorage.getItem('dsh-plugin-lookatstudy:pane-rail'), RAIL_MIN, RAIL_MAX) } catch { return null }
  })
  const [chatW, setChatW] = useState<number | null>(() => {
    try { return parseStoredWidth(localStorage.getItem('dsh-plugin-lookatstudy:pane-chat'), CHAT_HARD_FLOOR, CHAT_MAX) } catch { return null }
  })
  const [paneBoxW, setPaneBoxW] = useState(0)
  const bodyEl = useRef<HTMLDivElement | null>(null)
  const rowEl = useRef<HTMLDivElement | null>(null)
  const panesCustom = railW !== null || chatW !== null
  // Track the panel container only while a custom width exists (upstream's
  // discipline: an in-band container resize must not re-render the whole app).
  useEffect(() => {
    const el = bodyEl.current
    if (el === null || !panesCustom) return
    const ro = new ResizeObserver(entries => { for (const entry of entries) setPaneBoxW(Math.round(entry.contentRect.width)) })
    ro.observe(el)
    return () => { ro.disconnect() }
  }, [panesCustom])
  const paneContainerW = paneBoxW > 0 ? paneBoxW : (bodyEl.current?.clientWidth ?? 0)
  const solvedPanes = solvePaneWidths(railW, chatW, paneContainerW)
  useLayoutEffect(() => {
    const el = bodyEl.current
    if (el === null) return
    if (solvedPanes.rail !== null) el.style.setProperty('--lks-rail-w', `${String(solvedPanes.rail)}px`)
    else el.style.removeProperty('--lks-rail-w')
    if (solvedPanes.chat !== null) el.style.setProperty('--lks-chat-w', `${String(solvedPanes.chat)}px`)
    else el.style.removeProperty('--lks-chat-w')
    for (const col of el.querySelectorAll<HTMLElement>('.lks14-rail, .lks14-chat')) {
      col.style.flexBasis = ''
      col.style.width = ''
    }
  }, [solvedPanes.rail, solvedPanes.chat])
  const commitPaneWidth = (which: 'rail' | 'chat', px: number | null): void => {
    const key = which === 'rail' ? 'dsh-plugin-lookatstudy:pane-rail' : 'dsh-plugin-lookatstudy:pane-chat'
    const value = px === null ? null : Math.round(px) // rects carry sub-pixel fractions
    if (which === 'rail') setRailW(value)
    else setChatW(value)
    try {
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, String(value))
    } catch { /* storage denied — session-only */ }
  }
  // Drag-time live clamps — budgets measured from the live DOM (the same
  // formulas solvePaneWidths uses, read at pointer time so mid-drag reflow
  // holds; rects normalized through the panel zoom — widths apply in layout px).
  const railClampLive = (px: number): number => {
    const el = bodyEl.current
    const containerW = (el?.getBoundingClientRect().width ?? 1280) / panelZoomOf(el)
    // the row's width in the solve's terms: container − rail − the RAIL's
    // handle (the chat's own handle sits inside the row — pane-resize.ts)
    const rowW = Math.max(0, containerW - RAIL_DEFAULT - HANDLE_W)
    return clampRailCandidate(px, containerW, (solvedPanes.chat ?? defaultChatWidth(rowW)) + NOTE_MIN + HANDLES_W)
  }
  const chatClampLive = (px: number): number => {
    const el = rowEl.current
    const rowW = (el?.getBoundingClientRect().width ?? 900) / panelZoomOf(el)
    return clampChatCandidate(px, rowW)
  }
  // E4: the command palette bus — CourseRail registers its map/review/course
  // actions here so the palette (mounted at the panel root) can drive them.
  const paletteBus = useRef<{ courseSelect?: (id: string) => void; reviewOpen?: () => void }>({})
  const [paletteOpen, setPaletteOpen] = useState(false)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k'
        && document.documentElement.hasAttribute('data-dsh-lookatstudy-active')) {
        e.preventDefault()
        setPaletteOpen(o => !o)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey) }
  }, [])
  const [sendError, setSendError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // C2: the host prompt resolves at queue time, so the real generation signal
  // is the event window's turn lifecycle (turn/start..turn/end).
  const [feedGen, setFeedGen] = useState(false)
  const lastSeqRef = useRef(0)
  const stopWatermarkRef = useRef<number | null>(null)
  // issue #9: wall clock of the last event-window advance — the stall guard's
  // time source (events carry no timestamps; the poll window is the clock)
  const lastAdvanceAtRef = useRef(0)
  // P12 exam leave guard: ExamView reports its session here; every focus
  // navigation routes through guardedSetFocus while answering is active.
  const examSessionRef = useRef<ExamSession>({ active: false, terminate: null })
  const [examLeave, setExamLeave] = useState<{ pending: (() => void) | null } | null>(null)
  // returns Promise<void> to honor CourseRail's prop contract — the rail's
  // search/review rows call .catch on the result, and a void return made every
  // jump throw `undefined .catch` after the navigation side effect fired.
  const guardedSetFocus = useCallback((id: string): Promise<void> => {
    if (examSessionRef.current.active) {
      setExamLeave({ pending: () => { void setFocus(id) } })
      return Promise.resolve()
    }
    return setFocus(id)
  }, [setFocus])
  const onExamSession = useCallback((session: ExamSession): void => { examSessionRef.current = session }, [])
  const [rows, setRows] = useState<ReturnType<typeof feedRows>>([])
  // A focus-lesson change swaps BOTH read-aloud surfaces' content (the chat
  // rows rebind to the lesson's thread, the notebook loads the new prose) —
  // a queue still playing speaks stale text against new content. Stop every
  // registered surface on the switch.
  const focusLessonId = data?.focusLessonId ?? null
  useEffect(() => { for (const stop of readStopRegistry.values()) stop() }, [focusLessonId])
  // E1: the bound session's context pressure (projection face; the meter memo
  // below reads it — declared here, above its consumer, the TDZ trap again).
  const [pressure, setPressure] = useState<{ projectedTokens?: number; contextWindow?: number } | null>(null)
  // the host's heuristic composition (system/tools/messages) for the ring panel
  const [breakdown, setBreakdown] = useState<{ systemTokens: number; toolsTokens: number; messageTokens: number } | null>(null)
  // D7: the import tool chips folded for the rail's import watchers/progress.
  const importProgress = useMemo(() => importProgressOf(rows), [rows])
  // E1: the context meter value — the host projection when the session reports
  // it, otherwise the labeled char estimate over the folded rows, capped by the
  // host-RESOLVED real model capacity (data.model, wired through the state
  // feed from the composition's model faces — never a plugin constant).
  const contextMeter = useMemo<{ pct: number | null; estimated: boolean; used: number | null; window: number | null }>(() => {
    if (pressure !== null && pressure.contextWindow !== undefined && pressure.contextWindow > 0 && pressure.projectedTokens !== undefined) {
      const pct = Math.min(100, Math.round((pressure.projectedTokens / pressure.contextWindow) * 100))
      return { pct, estimated: false, used: pressure.projectedTokens, window: pressure.contextWindow }
    }
    const est = Math.round(rows.reduce((n, r) => n + r.text.length, 0) / 2.2)
    const window = data?.model?.contextWindow ?? null
    if (window !== null && window > 0) {
      return { pct: Math.min(100, Math.round((est / window) * 100)), estimated: true, used: est, window }
    }
    return { pct: null, estimated: true, used: est, window: null }
  }, [pressure, rows, data?.model])
  const [feedAttached, setFeedAttached] = useState(false)
  const [draft, setDraft] = useState('')
  const [narrowPane, setNarrowPane] = useState<'rail' | 'chat' | 'note'>(pickNarrowPane(null))
  const lesson = data?.lesson ?? null
  // P12 upstream arrangement (0.19 owner note): the exam runs in the CENTER
  // column, not the notebook — an exam-focused lesson swaps the whole chat
  // surface for the ExamView (the leave guard still routes every focus jump).
  // Upstream v0.37 progression-boundary card: when the FOCUSED study lesson
  // transitions to mastered, the chat column shows the completion card. The
  // 「指出下一课」 action only POINTS at the next row in the rail (pulse ring
  // until clicked) — bot points, user drives; nothing auto-switches.
  const [boundary, setBoundary] = useState<{ lessonId: string; nextId: string | null; nextTitle: string | null; last: boolean } | null>(null)
  const [nextHint, setNextHint] = useState<string | null>(null)
  const prevStatusRef = useRef<string | null>(null)
  useEffect(() => {
    const status = lesson?.status ?? null
    const prev = prevStatusRef.current
    prevStatusRef.current = status
    if (lesson === null || lesson.kind !== 'study' || status !== 'mastered') { setBoundary(null); return }
    if (prev === 'mastered') return
    if (boundaryDismissedLessons().has(lesson.lessonId)) return
    const next = data !== null ? nextStudyAfterView(data.courses, lesson.lessonId) : null
    setBoundary({ lessonId: lesson.lessonId, nextId: next?.id ?? null, nextTitle: next?.title ?? null, last: next === null })
  }, [lesson, data])
  const dismissBoundary = useCallback(() => {
    if (boundary !== null) {
      try {
        const set = boundaryDismissedLessons()
        set.add(boundary.lessonId)
        localStorage.setItem(BOUNDARY_DISMISS_KEY, JSON.stringify([...set]))
      } catch { /* private mode — dismissal is session-only */ }
    }
    setBoundary(null)
  }, [boundary])
  const pointAtNext = useCallback((nextId: string) => {
    setNextHint(nextId)
    setNarrowPane('rail')
  }, [])
  const examLessonActive = lesson !== null && lesson.kind === 'exam'
    && examOpen((data?.courses.flatMap(c => c.sections).find(s => s.lessons.some(l => l.id === lesson.lessonId))?.lessons ?? []))
  // issue #11: the local binding is LESSON-SCOPED — a pair, not a bare id, so
  // a rail focus change can never leak the previous lesson's session into the
  // next send (when the ids disagree the group map re-derives the binding)
  const localBound = useRef<{ lessonId: string; sessionId: string } | null>(null)
  const boundSessionOf = (lessonId: string | null): string | null =>
    lessonId !== null && localBound.current?.lessonId === lessonId ? localBound.current.sessionId : null
  // 0.23.0 course scope (issue #11 follow-up): the thread-group key a send
  // from this lesson belongs to — the lesson id under lesson scope,
  // course:<id> under course scope. Every group lookup funnels through here
  // (the client twin of the state machine's ownerKeyFor; the legacy
  // lessonSessions fallback stays keyed by lesson id — mirrors are per-lesson).
  const threadKeyOf = (lessonId: string | null): string | null => {
    if (lessonId === null || data === null) return null
    for (const c of data.courses) {
      if (c.sections.some(s => s.lessons.some(l => l.id === lessonId))) {
        return threadOwnerKey(c.threadScope, c.courseId, lessonId)
      }
    }
    return null
  }
  const threadGroupOf = (lessonId: string | null): { active: string | null; threads: ReadonlyArray<{ id: string; title: string; createdAt: string; lastAt: string; status?: 'active' | 'archived'; kind?: 'review' | 'chat'; touchedLessons?: string[]; reviewState?: { lessonId: string; open?: boolean } }> } | null => {
    const key = threadKeyOf(lessonId)
    return key !== null ? (data?.lessonThreads[key] ?? null) : null
  }
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  // C2: the live session face (kept by send) so the stop button can cancel the
  // running host turn; a fresh load has nothing to stop.
  const activeFace = useRef<SessionPromptFace | null>(null)
  const stop = (): void => {
    void (async () => {
      try {
        // C2: the face ref only exists after THIS panel sent; a page opened
        // mid-generation must resolve the bound session's face on demand.
        let face: SessionPromptFace | null | undefined = activeFace.current
        if (face === null) {
          const sessionId = boundSessionOf(lesson !== null ? lesson.lessonId : null) ?? (threadGroupOf(lesson !== null ? lesson.lessonId : null)?.active ?? (lesson !== null ? data?.lessonSessions[lesson.lessonId] ?? null : null))
          if (sessionId !== null && sessionKnown(ctx, sessionId)) {
            const actx = ctx.sessions.scope(sessionId)
            face = actx === undefined ? undefined : ctx.sessions.sessionOf(actx) ?? null
          }
        }
        await face?.cancel?.()
      } catch { /* already settled */ }
      // the host's cancel never journals turn/end (live 2026-09-06 catch) —
      // watermark the current seq so the wedge-open turn stops reading busy;
      // a fresh turn/start past the watermark re-arms naturally.
      stopWatermarkRef.current = lastSeqRef.current
      setFeedGen(false)
    })().finally(() => { setBusy(false) })
  }

  // P13: the celebration poll-diff — unlock/mastery/streak/energy-full ride the
  // state-feed transitions (the plugin's equivalent of upstream's
  // state:changed IPC). The DIFF is pure (celebrationDiff); this side only
  // anchors unlocks at their on-screen bubbles.
  const prevCelebrationRef = useRef<CelebrationSnapshot | null>(null)
  useEffect(() => {
    if (data === null) return
    const snapshot: CelebrationSnapshot = {
      lessons: data.courses.flatMap(c => c.sections.flatMap(s => s.lessons.map(l => ({ id: l.id, status: l.status })))),
      streak: data.progress?.streak ?? 0,
      todayXp: data.progress?.todayXp ?? 0,
      dailyGoal: data.progress?.dailyGoal ?? 0,
    }
    for (const ev of celebrationDiff(prevCelebrationRef.current, snapshot)) {
      if (ev.kind === 'unlock' && ev.lessonId !== undefined) {
        const el = document.querySelector(`[data-node-id="${CSS.escape(ev.lessonId)}"]`)
        const r = el !== null ? el.getBoundingClientRect() : null
        celebrate('unlock', r !== null && r.width > 0 ? { origin: { x: r.left + r.width / 2, y: r.top + 4 } } : undefined)
      } else {
        celebrate(ev.kind)
      }
    }
    prevCelebrationRef.current = snapshot
  }, [data])

  // 0.24.1 (owner decision): imports mint a DEDICATED course-less session —
  // never a ride on any lesson thread. The chat column pins to it for the
  // import's life (the event window only opens for the staged session, so
  // pinning IS the observation channel for the funnel + progress chips), and
  // completion/failure/cancel forgets it: no lessonThreads entry, no
  // lessonSessions mirror, nothing. The dsh session itself stays in the host
  // list (no delete primitive on the session face) under a uniform title.
  const [importSessionId, setImportSessionId] = useState<string | null>(null)
  const sendImport = async (prompt: string, label: string): Promise<void> => {
    if (data?.active !== true) await activate(true)
    let sessionId = importSessionId
    if (sessionId === null || !sessionKnown(ctx, sessionId)) {
      const area = await fetch('/lookatstudy/api/study-workspace')
      if (!area.ok) throw new Error(`study area unavailable (HTTP ${String(area.status)})`)
      const { path } = await area.json() as { path: string }
      const workspace = await ctx.workspaces.create({ path })
      sessionId = await ctx.sessions.create({ workspaceId: workspace.workspaceId })
      setImportSessionId(sessionId)
    }
    // stage under suppression — an internal staging must never hand the column back
    const shell = PANEL_SHELL.current
    if (shell !== null) shell.suppressHandBack(() => { stageSession(ctx.sessions, sessionId!) })
    else stageSession(ctx.sessions, sessionId)
    const actx = ctx.sessions.scope(sessionId)
    const face: SessionPromptFace | undefined = actx === undefined ? undefined : ctx.sessions.sessionOf(actx)
    if (face === undefined) throw new Error('import session is not addressable yet')
    activeFace.current = face
    try { await face.rename?.(importSessionTitle(label, new Date())) } catch { /* best-effort title */ }
    const result = await face.prompt([{ type: 'text', text: prompt }], 'queue')
    if (!result.ok) throw new Error(`prompt rejected: ${result.error.code}: ${result.error.message}`)
  }
  /** Forget the import session — called from every funnel exit. Unpinning
   * re-runs the binding effect, which restages the focused lesson's thread. */
  const endImportSession = useCallback((): void => {
    setImportSessionId(null)
    activeFace.current = null
  }, [])
  const boundId = importSessionId ?? (boundSessionOf(lesson !== null ? lesson.lessonId : null) ?? (threadGroupOf(lesson !== null ? lesson.lessonId : null)?.active ?? (lesson !== null ? data?.lessonSessions[lesson.lessonId] ?? null : null)))

  // The review nudge (upstream review.nudge): due reviews pull the learner
  // back — one toast per panel open, never repeated while it stays open.
  const nudged = useRef(false)
  useEffect(() => {
    if (nudged.current || (data?.dueCount ?? 0) === 0) return
    nudged.current = true
    showStudyToast(tr('review.nudge', { n: data!.dueCount }), { severity: 'warning', action: { label: tr('review.nudge.go'), onClick: () => {
      const first = data?.due[0]
      if (first !== undefined) guardedSetFocus(first.lessonId)
    } } })
  }, [data?.dueCount, data?.due, setFocus])

  // E1: the context meter source — the bound session's contextPressure
  // projection (getSnapshot/subscribe off the session face). When the
  // projection or the window size is absent, the meter falls back to the
  // labeled char estimate.
  // `feedAttached` is in the deps: on a fresh page the thread is NOT staged
  // when the binding changes — the feed effect below is what stages it, one
  // commit later — so a read keyed on boundId alone finds no scope and never
  // runs again (the meter sat on its estimate until a thread switch).
  useEffect(() => {
    setPressure(null)
    setBreakdown(null) // bound-session switch: the old thread's composition must not outlive it
    if (boundId === null) return
    // alpha: scope resolves only for retained generations — hold a transient
    // reference for the effect's lifetime (rc: the closer is a no-op)
    const closeStage = acquireStageReference(ctx.sessions, boundId)
    let disposed = false
    let off: (() => void) | undefined
    try {
      const actx = ctx.sessions.scope(boundId)
      const face = actx === undefined ? undefined : (ctx.sessions as { sessionOf(a: unknown): { projections?: { faceOf(key: string): { getSnapshot(): unknown; subscribe(l: () => void): () => void } } | undefined } | undefined }).sessionOf(actx)
      const proj = face?.projections?.faceOf('contextPressure')
      const bproj = face?.projections?.faceOf('contextBreakdown')
      if (proj !== undefined) {
        const read = (): void => {
          if (disposed) return
          const snap = proj.getSnapshot() as { projectedTokens?: number; contextWindow?: number } | undefined
          if (snap !== undefined && typeof snap === 'object') setPressure({ projectedTokens: snap.projectedTokens, contextWindow: snap.contextWindow })
          if (bproj !== undefined) {
            const bsnap = bproj.getSnapshot() as { systemTokens?: number; toolsTokens?: number; messageTokens?: number } | undefined
            if (bsnap !== undefined && typeof bsnap === 'object') setBreakdown({ systemTokens: bsnap.systemTokens ?? 0, toolsTokens: bsnap.toolsTokens ?? 0, messageTokens: bsnap.messageTokens ?? 0 })
          }
        }
        read()
        // deferred notification reads (alpha fiber re-entrancy — see the feed)
        off = proj.subscribe(() => { queueMicrotask(read) })
        return () => { disposed = true; off?.(); closeStage?.() }
      }
    } catch { /* projections absent — the estimate path covers it */ }
    return () => { disposed = true; off?.(); closeStage?.() }
  }, [boundId, feedAttached, ctx.sessions])
  // E6: the model/effort switcher state — catalog + current selection off the
  // bound session (modelSelection projection); switching rides the host's
  // selectModel remote. Feature-degrades to a read-only chip when absent.
  // `feedAttached` for the same reason as E1 — without it a lesson opened on
  // a fresh page kept the placeholder label until the learner switched threads.
  const [modelFace, setModelFace] = useState<{ provider: string; model: string; reasoningEffort?: string } | null>(null)
  useEffect(() => {
    setModelFace(null)
    if (boundId === null) return
    // alpha: as E1 — a transient reference keeps scope resolvable (rc no-op)
    const closeStage = acquireStageReference(ctx.sessions, boundId)
    let disposed = false
    let off: (() => void) | undefined
    try {
      const actx = ctx.sessions.scope(boundId)
      const face = actx === undefined ? undefined : (ctx.sessions as { sessionOf(a: unknown): { projections?: { faceOf(key: string): { getSnapshot(): unknown; subscribe(l: () => void): () => void } } | undefined } | undefined }).sessionOf(actx)
      const proj = face?.projections?.faceOf('modelSelection')
      if (proj !== undefined) {
        const read = (): void => {
          const snap = proj.getSnapshot() as { next?: { provider: string; model: string; reasoningEffort?: string } | null } | undefined
          if (!disposed && snap !== undefined && typeof snap === 'object' && snap.next !== undefined && snap.next !== null) setModelFace(snap.next)
        }
        read()
        // deferred notification reads (alpha fiber re-entrancy — see the feed)
        off = proj.subscribe(() => { queueMicrotask(read) })
        return () => { disposed = true; off?.(); closeStage?.() }
      }
    } catch { /* modelSelection absent — read-only mode */ }
    return () => { disposed = true; off?.(); closeStage?.() }
  }, [boundId, feedAttached, ctx.sessions])

  // The tutor chat stream: subscribe to the bound lesson thread's event window.
  // The host only opens a window for the STAGED session — rc: current via
  // open(); alpha: our retention (stage-session.ts) — so when the binding is
  // absent (fresh page load / panel reopen), stage the thread first (an
  // internal navigation, suppressed so it never hands the column back) and
  // attach once staged. A binding the
  // host no longer knows (dropped by a restart) renders an empty stream; the
  // next send re-mints and re-binds. Nothing in here may throw into React.
  useEffect(() => {
    if (boundId === null) {
      setRows([])
      setFeedGen(false)
      setFeedAttached(false)
      return
    }
    setFeedAttached(false)
    let disposed = false
    let offSource: (() => void) | undefined
    let offList: (() => void) | undefined
    const attach = (): boolean => {
      const binding = (ctx.sessions as { binding(id: string): { eventSource?: { getSnapshot(): unknown; subscribe(l: () => void): () => void } } | undefined }).binding(boundId)
      const source = binding?.eventSource
      if (source === undefined) return false
      // dsh 0.2.3-a4: the host may cut this window to its tail page (the
      // conversation facet's release — feedWindowTruncated); page it back to
      // the panel's bound. The pager is the session face's own `loadOlder`,
      // feature-detected like every other face — a composition without it
      // keeps the window it has.
      const actx = ctx.sessions.scope(boundId)
      const face = actx === undefined ? undefined : ctx.sessions.sessionOf(actx) as { loadOlder?: unknown } | undefined
      const loadOlder = typeof face?.loadOlder === 'function' ? () => (face as { loadOlder(): Promise<void> }).loadOlder() : undefined
      let paging = false
      const pageBack = (): void => {
        if (disposed || paging || loadOlder === undefined) return
        if (!feedWindowTruncated(source.getSnapshot() as FeedWindow | undefined)) return
        paging = true
        void pageBackFeedWindow(() => source.getSnapshot() as FeedWindow | undefined, loadOlder).finally(() => { paging = false })
      }
      const update = (): void => {
        const snap = source.getSnapshot() as never
        setRows(feedRows(snap))
        const lastSeq = feedLastSeq(snap)
        const prevSeq = lastSeqRef.current
        if (lastSeq !== prevSeq || lastAdvanceAtRef.current === 0) lastAdvanceAtRef.current = Date.now()
        lastSeqRef.current = lastSeq
        // issue #9: a turn whose window stopped advancing reads as over after
        // TURN_STALL_MS — cancel paths never journal turn/end, so the fold's
        // depth flags would otherwise lock the composer forever
        const active = feedTurnActive(snap, stopWatermarkRef.current)
        setFeedGen(active && !turnStalled(active, lastSeq, prevSeq, lastAdvanceAtRef.current, Date.now()))
        pageBack()
      }
      update()
      setFeedAttached(true)
      // deferred notification reads: reading host services synchronously inside
      // a subscriber callback re-enters the alpha fiber's attach machinery
      // until the stack blows (live alpha-probe catch) — a microtask breaks
      // the cycle and is imperceptible on rc
      offSource = source.subscribe(() => { queueMicrotask(update) })
      return true
    }
    const stage = (): void => {
      if (!sessionKnown(ctx, boundId)) return
      try {
        const shell = PANEL_SHELL.current
        if (shell !== null) shell.suppressHandBack(() => { stageSession(ctx.sessions, boundId) })
        else stageSession(ctx.sessions, boundId)
      } catch { /* staging raced a shutdown; the next send re-mints */ }
    }
    // binding() is PURE resolution — it can succeed while the session is
    // still off-stage, leaving the window unopened and the stream empty
    // (live 0.14.0 catch: 'attached-empty' forever). The window opens ⟺
    // staged — rc: the session is the list's CURRENT; alpha: our retention
    // (stage-session.ts) — so reconcile stage-first, then attach.
    const reconcile = (): boolean => {
      if (disposed || offSource !== undefined) return true
      if (stagingMode(ctx.sessions) === 'retain') {
        // alpha: retention IS the open signal; attach to the binding at once
        stage()
        return attach()
      }
      const current = ctx.sessions.list?.getSnapshot().current
      if (current !== boundId) {
        stage()
        return false
      }
      return attach()
    }
    if (!reconcile()) {
      // Staging and the history pull are async, and a thread that already IS
      // current fires no list notification at all — retry briefly instead of
      // waiting for an event that may never come; the list subscription
      // covers later flips (staging completes, current moves elsewhere…).
      let tries = 0
      const timer = setInterval(() => {
        if (disposed || offSource !== undefined || reconcile() || ++tries >= 40) clearInterval(timer)
      }, 150)
      const list = ctx.sessions.list
      if (list !== undefined) {
        offList = list.subscribe(() => {
          // deferred for the same fiber-reentrancy reason as the feed source
          queueMicrotask(() => {
            if (disposed || reconcile()) {
              offList?.()
              offList = undefined
            }
          })
        })
      }
      return () => {
        disposed = true
        clearInterval(timer)
        offSource?.()
        offList?.()
      }
    }
    return () => {
      disposed = true
      offSource?.()
      offList?.()
    }
  }, [boundId, ctx])

  // issue #9: the stall guard's alarm — the window only pushes updates while
  // events arrive, so a frozen window needs a timer to ever read as stalled
  useEffect(() => {
    if (!feedGen) return
    const iv = setInterval(() => {
      if (Date.now() - lastAdvanceAtRef.current > TURN_STALL_MS) setFeedGen(false)
    }, 5000)
    return () => { clearInterval(iv) }
  }, [feedGen])

  /** The one send path: lazily stage the lesson thread, then prompt.
   * `targetLessonId` (issue #11 review routing) sends into ANOTHER lesson's
   * group: focus moves there first (the tutor's snapshot follows), then the
   * target's active thread — or a fresh titled one — carries the prompt.
   * `review` (upstream v0.39): route into the lesson's REVIEW thread (found
   * or minted), open the review round state-side, and prompt with the review
   * kickoff — the snapshot flips to the 复习导师姿态 on the same condition. */
  const send = (text: string, threadTitle?: string, targetLessonId?: string, review?: boolean): void => {
    void (async () => {
      if (busy || lesson === null || text.trim() === '') return
      setBusy(true)
      setSendError(null)
      stopWatermarkRef.current = null
      // a fresh prompt is activity — the stall clock restarts with the turn
      lastAdvanceAtRef.current = Date.now()
      try {
        if (data?.active !== true) await activate(true)
        // issue #11: review routing — move the focus BEFORE the prompt so the
        // tutor's snapshot names the reviewed lesson, then bind into ITS group
        if (targetLessonId !== undefined && targetLessonId !== lesson.lessonId) {
          await setFocus(targetLessonId).catch(() => { /* the prompt still goes out; the snapshot catches up */ })
        }
        const bindId = targetLessonId ?? lesson.lessonId
        // issue #11: the lesson's THREAD GROUP owns the binding — the group's
        // active pointer first, the legacy single-binding map as fallback
        // (localBound is lesson-scoped: another lesson's group resolves from
        // the feed alone, and a stale rail focus never leaks in)
        // v0.39 review sessions: the REVIEW thread (kind=review) is the
        // target — an existing one continues, absence mints a fresh session.
        const ownerKey = threadKeyOf(bindId)
        const group = ownerKey !== null ? data?.lessonThreads[ownerKey] : undefined
        // the find mirrors reviewThreadOf's discriminator: review threads are
        // per-lesson even in the shared course-scope group — without the
        // lessonId check a kickoff under course scope could pick ANOTHER
        // lesson's review thread (state.ts openReviewRound now refuses the
        // hijack; minting fresh is the correct outcome here)
        const reviewThreadId = review === true
          ? group?.threads.find(t => t.kind === 'review' && t.status !== 'archived' && t.reviewState?.lessonId === bindId)?.id ?? null
          : null
        let sessionId = review === true ? reviewThreadId : null
        if (sessionId !== null && !sessionKnown(ctx, sessionId)) sessionId = null
        if (sessionId === null) {
          const fromLocal = review === true ? null : boundSessionOf(bindId)
          // the mirror fallback only counts when a group still exists AT THIS
          // lesson's key: after a course→lesson scope flip the old mirror can
          // name a thread that now lives under another lesson's group —
          // adopting it minted a duplicate thread-meta row for one host session
          const mirrored = threadGroupOf(bindId) !== null ? (data?.lessonSessions[bindId] ?? null) : null
          sessionId = fromLocal ?? (threadGroupOf(bindId)?.active ?? mirrored)
          if (sessionId !== null && !sessionKnown(ctx, sessionId)) sessionId = null
        }
        if (sessionId === null) {
          const area = await fetch('/lookatstudy/api/study-workspace')
          if (!area.ok) throw new Error(`study area unavailable (HTTP ${String(area.status)})`)
          const { path } = await area.json() as { path: string }
          const workspace = await ctx.workspaces.create({ path })
          sessionId = await ctx.sessions.create({ workspaceId: workspace.workspaceId })
          localBound.current = { lessonId: bindId, sessionId }
          // upstream first-message auto-naming: the thread's title = this
          // send's text (single-lined, the UI chip truncates via CSS) or the
          // caller's short action label
          await bindLessonSession(bindId, sessionId, threadTitle ?? threadAutoTitle(text))
        } else {
          localBound.current = { lessonId: bindId, sessionId }
          // 0.23.0 course scope: re-binding an EXISTING thread must still run
          // the bind — it grows touchedLessons (the coverage label) and syncs
          // this lesson's legacy mirror; minting-only binds left cross-lesson
          // reuses invisible to the group (probe 2c/3 catch)
          await bindLessonSession(bindId, sessionId)
        }
        // v0.39: open the review round BEFORE the prompt — the snapshot's
        // review posture and the end tool's gate read the open round.
        if (review === true) await reviewKickoff(bindId, sessionId)
        // Stage the thread (its event window only opens while staged); the
        // internal navigation must not hand the panel back.
        const shell = PANEL_SHELL.current
        if (shell !== null) {
          shell.suppressHandBack(() => { stageSession(ctx.sessions, sessionId!) })
        } else {
          stageSession(ctx.sessions, sessionId)
        }
        const actx = ctx.sessions.scope(sessionId)
        const face: SessionPromptFace | undefined = actx === undefined ? undefined : ctx.sessions.sessionOf(actx)
        if (face === undefined) throw new Error('lesson session is not addressable yet')
        activeFace.current = face
        const result = await face.prompt([{ type: 'text', text }], 'queue')
        if (!result.ok) throw new Error(`prompt rejected: ${result.error.code}: ${result.error.message}`) // raw stays console-only (friendlyError maps the DOM text)
        setDraft('')
      } catch (err) {
        setSendError(friendlyError(err, 'send'))
      } finally {
        setBusy(false)
      }
    })()
  }

  /** v0.39: the review kickoff message (first round + continuity rounds).
   * Weak-point continuity rides the HOST snapshot (it reads state directly);
   * the kickoff text only carries them for the focus lesson, where the wire
   * exposes them via activeReview. */
  const sendReviewKickoff = (targetLessonId: string, lessonTitle: string): void => {
    const weakOf = data?.activeReview?.lessonId === targetLessonId ? data.activeReview.weakPoints : undefined
    const text = tr('review.session.kickoff', {
      lesson: lessonTitle,
      weak: weakOf !== undefined && weakOf.length > 0 ? tr('review.session.kickoff.weak', { weak: weakOf.join('、') }) : '',
    })
    send(text, tr('review.threadTitle', { lesson: lessonTitle }), targetLessonId, true)
  }

  // P12 exam-v2: ExamView decouples itself from this panel's send() — when a
  // bank is wanted it fires the DOM event and THIS side speaks to the tutor.
  // 2026-11-11 audit: subscribe ONCE through latest-refs — send/sendReviewKickoff
  // are fresh closures on every render, so keying the effect on them removed
  // and re-added both listeners on every streaming text delta.
  const sendRef = useRef(send)
  const sendReviewKickoffRef = useRef(sendReviewKickoff)
  useEffect(() => { sendRef.current = send; sendReviewKickoffRef.current = sendReviewKickoff })
  useEffect(() => {
    const onGenerate = (e: Event): void => {
      const detail = (e as CustomEvent<{ lessonId: string; sectionTitle: string }>).detail
      if (detail === undefined || typeof detail.sectionTitle !== 'string') return
      sendRef.current(tr('prompt.exam.bank', { section: detail.sectionTitle }))
    }
    window.addEventListener('lookatstudy-exam-generate', onGenerate)
    return () => { window.removeEventListener('lookatstudy-exam-generate', onGenerate) }
  }, [])

  // v0.39: the blackboard's 复习对话 entry (the due ratecard) rides the same
  // DOM-event decoupling as the exam generator — the panel owns the send path.
  useEffect(() => {
    const onReviewKickoff = (e: Event): void => {
      const detail = (e as CustomEvent<{ lessonId: string; lessonTitle: string }>).detail
      if (detail === undefined || typeof detail.lessonId !== 'string' || typeof detail.lessonTitle !== 'string') return
      sendReviewKickoffRef.current(detail.lessonId, detail.lessonTitle)
    }
    window.addEventListener('lookatstudy-review-kickoff', onReviewKickoff)
    return () => { window.removeEventListener('lookatstudy-review-kickoff', onReviewKickoff) }
  }, [])

  // issue #11: switch to another thread in the CURRENT lesson's group — the
  // local binding moves, the group's active pointer follows (lastAt bumps),
  // and the staged session window changes (the feed rebinds via boundId).
  const switchLessonThread = (sessionId: string): void => {
    if (lesson === null) return
    if (importSessionId !== null) return // staging another session would close the import window
    if (localBound.current?.lessonId === lesson.lessonId && localBound.current.sessionId === sessionId) return
    localBound.current = { lessonId: lesson.lessonId, sessionId }
    void bindLessonSession(lesson.lessonId, sessionId)
    const shell = PANEL_SHELL.current
    if (shell !== null) {
      shell.suppressHandBack(() => { stageSession(ctx.sessions, sessionId) })
    } else {
      stageSession(ctx.sessions, sessionId)
    }
  }
  // issue #11: ＋新建 — clear the active pointer; the group's threads stay
  // (sedimentation intact) and the next send mints a fresh thread.
  const startNewThread = (): void => {
    if (lesson === null) return
    if (importSessionId !== null) return // staging another session would close the import window
    localBound.current = null
    void bindLessonSession(lesson.lessonId, null)
    setRows([])
    setFeedGen(false)
  }

  // issue #11 management (upstream gear menu). rename: the durable state title
  // first, then the host-side dsh session title (best effort — the session list
  // shows it; failure leaves the state title already changed).
  const renameLessonThreadUi = (sessionId: string, title: string): void => {
    if (lesson === null) return
    void lessonThreadOp(lesson.lessonId, sessionId, 'rename', { title }).then(() => {
      // alpha: scope resolves only for retained generations — hold a transient
      // reference for the rename's flight (rc: the closer is a no-op)
      const closeRef = acquireStageReference(ctx.sessions, sessionId)
      if (closeRef === undefined) return
      const actx = ctx.sessions.scope(sessionId)
      const face = actx === undefined ? undefined : ctx.sessions.sessionOf(actx)
      void face?.rename?.(title)
        .catch(() => { /* state title already renamed */ })
        .finally(() => { closeRef() })
    }, err => { setSendError(friendlyError(err, 'action')) })
  }
  // archive: the pill leaves the list; if it was current, the state layer rolls
  // the active pointer and the feed rebinds through the poll
  const archiveLessonThreadUi = (sessionId: string): void => {
    if (lesson === null) return
    if (localBound.current?.lessonId === lesson.lessonId && localBound.current.sessionId === sessionId) localBound.current = null
    void lessonThreadOp(lesson.lessonId, sessionId, 'archive', { archived: true }).catch(err => { setSendError(friendlyError(err, 'action')) })
  }
  // delete: our sediment only — the host session face has no delete primitive,
  // the ConfirmCard message discloses that the host session stays
  const deleteLessonThreadUi = (sessionId: string): void => {
    if (lesson === null) return
    if (localBound.current?.lessonId === lesson.lessonId && localBound.current.sessionId === sessionId) localBound.current = null
    void lessonThreadOp(lesson.lessonId, sessionId, 'delete').catch(err => { setSendError(friendlyError(err, 'action')) })
  }

  const progress = data?.progress ?? null
  // The upstream v0.6 ladder: rail full-height on surface-rail; the right half
  // = floating app-header + the chat/notebook row (chat surface-1, notebook
  // surface-2) — depth by color step, no borders.
  const body: ReactNode = createElement('div', {
    className: 'lks14-body',
    ref: bodyEl,
    'data-pane': narrowPane,
    // C12: horizontal flick switches the narrow pane (upstream T3 swipe).
    // Phone-form guard (2026-11-26): the flick only counts for ONE finger
    // starting where a drag is not already text selection or a sideways
    // scroll (see swipeEligible) — and a cancelled touch (some engines take
    // the gesture over for scrolling) must not leave a start behind.
    onTouchStart: (e: ReactTouchEvent<HTMLDivElement>) => {
      const t = e.touches[0]
      const target = e.target
      touchStart.current = t === undefined || e.touches.length > 1
        ? null
        : target instanceof Element && swipeEligible(target, bodyEl.current, el => el.parentElement, paneSwipeBlocked)
          ? { x: t.clientX, y: t.clientY }
          : null
    },
    onTouchCancel: () => { touchStart.current = null },
    onTouchEnd: (e: ReactTouchEvent<HTMLDivElement>) => {
      const s = touchStart.current
      touchStart.current = null
      const t = e.changedTouches[0]
      // another finger is still down: not a single-finger flick
      if (s === null || t === undefined || e.touches.length > 0) return
      const next = swipePane(narrowPane, t.clientX - s.x, t.clientY - s.y)
      if (next !== null) setNarrowPane(next)
    },
  },
    createElement(CourseRail, { data, activate, setFocus: (id: string) => { setNextHint(null); return guardedSetFocus(id) }, searchLessons, deleteCourse, importCoursePack, send, onReviewKickoff: sendReviewKickoff,
      // C7: a bubble jump on narrow layout lands the learner on the chat pane.
      onJumped: () => { setNarrowPane('chat') },
      // D6: the bound thread's turn is live → its ball spins on the map.
      streamingLessonId: feedGen && lesson !== null ? lesson.lessonId : null,
      // D7: the import watchers ride the turn state + the import tool chips.
      turnActive: feedGen,
      importProgress,
      stop,
      // 0.24.1: the dedicated course-less import session's lifecycle.
      sendImport,
      endImportSession,
      // E4: the command palette's rail-side actions register here.
      paletteBus, nextHintLessonId: nextHint }),
    // v0.29 pane-resize: the rail|right-half boundary handle (its drag target
    // is its previousElementSibling — the rail column; hidden in narrow mode
    // by the same container query that collapses the columns).
    createElement(PaneResizeHandle, { side: 'rail', clampLive: railClampLive, onCommit: px => commitPaneWidth('rail', px) }),
    createElement('div', { className: 'lks14-righthalf' },
      createElement('div', { className: 'lks14-appheader' },
        createElement('span', { className: 'lks-hdr-title' }, lesson?.courseTitle ?? tr('tab.label')),
        createElement('span', { className: 'lks-hdr-xp', 'data-tooltip': tr('header.xp', { xp: progress?.totalXp ?? 0 }) },
          createElement('span', { className: 'lks-hdr-stat lks-hdr-glyph' }, createElement(IconBoltFill16, { size: 14 })),
          createElement('span', { className: 'lks-hdr-xpbar' }, createElement('i', { style: { transform: `scaleX(${String(Math.min(100, progress?.levelPct ?? 0) / 100)})` } }))),
        createElement('span', { className: 'lks-hdr-stat lks-hdr-streak', 'data-tooltip': tr('header.streak') },
          createElement('span', { className: 'lks-hdr-glyph' }, createElement(IconFlameFill16, { size: 14 })),
          String(progress?.streak ?? 0)),
        createElement('span', { className: 'lks-hdr-stat', 'data-tooltip': tr('header.level') }, `Lv${String(progress?.level ?? 1)}`),
        // E6: the model/effort face — chip shows the bound thread's model;
        // click opens the catalog picker (host selectModel under the hood).
        // The catalog read lives on a Remote namespace that moved in dsh
        // 0.2.3-a3 — resolveModelCatalogFace picks the one this host has.
        createElement(ModelFaceChip, {
          sessionId: boundId,
          current: modelFace,
          faces: resolveModelCatalogFace((ctx as { remote?: unknown }).remote, MODEL_CATALOG.current),
        }),
        // E7: the font scale pair — three tiers (0.9 / 1 / 1.1), persisted.
        createElement('span', { className: 'lks-hdr-zoom' },
          createElement('button', {
            className: 'lks-hdr-zoom-btn', 'aria-label': tr('zoom.out'),
            'data-tooltip': tr('zoom.out'),
            disabled: zoomTier <= 0.9,
            onClick: () => { setZoom(zoomTier - 0.1) },
          }, 'A−'),
          createElement('span', { className: 'lks-hdr-zoom-val' }, `${String(Math.round(zoomTier * 100))}%`),
          createElement('button', {
            className: 'lks-hdr-zoom-btn', 'aria-label': tr('zoom.in'),
            'data-tooltip': tr('zoom.in'),
            disabled: zoomTier >= 1.1,
            onClick: () => { setZoom(zoomTier + 0.1) },
          }, 'A+')),
      ),
      createElement('div', { className: 'lks14-row', ref: rowEl },
        examLessonActive
          ? createElement('div', { className: 'lks14-col lks14-chat' },
            // the wrapper carries the chat column's width/flex identity — the
            // exam stages are flex children that fill it (unwrapped they
            // shrink to content and the center column narrows)
            createElement(ExamView, { lessonId: lesson!.lessonId, sectionTitle: lesson!.sectionTitle, paused: examLeave !== null, onSessionChange: onExamSession }))
          : createElement(ChatPane, { data, lesson, rows, feedAttached, bound: boundId !== null, busy: busy || feedGen, sendError, draft, setDraft, send, stop, setMode, narrowPane, onThreadSwitch: (sessionId: string) => { setNarrowPane('chat'); switchLessonThread(sessionId) },
            onThreadNew: () => { setNarrowPane('chat'); startNewThread() },
            onThreadRename: renameLessonThreadUi, onThreadArchive: archiveLessonThreadUi, onThreadDelete: deleteLessonThreadUi,
            courseScope: (data !== null && lesson !== null ? (data.courses.find(c => c.sections.some(sec => sec.lessons.some(l => l.id === lesson.lessonId)))?.threadScope ?? 'lesson') : 'lesson'),
            onScopeToggle: (next) => {
              const cid = data !== null && lesson !== null ? data.courses.find(c => c.sections.some(sec => sec.lessons.some(l => l.id === lesson.lessonId)))?.courseId : undefined
              if (cid !== undefined) void setCourseScope(cid, next)
            }, contextMeter, contextBreakdown: breakdown, uploadAttachment,
            boundary,
            onPointNext: pointAtNext,
            onDismissBoundary: dismissBoundary,
            review: data?.activeReview ?? null,
            onEndReview: (quality) => {
              if (lesson === null) return
              void endReview(lesson.lessonId, quality)
                .then(receipt => {
                  if (receipt !== null) showStudyToast(tr('review.outcome.done', { days: String(receipt.intervalDays) }), { severity: 'success' })
                })
                .catch((err: unknown) => { showStudyToast(friendlyError(err, 'send'), { severity: 'error' }) })
            },
            onReviewNext: (nextId, nextTitle) => { sendReviewKickoff(nextId, nextTitle) },
            onRevoke: (id, kind) => {
              void (kind === 'profile' ? revokeProfileProposal(id) : revokeProposal(id))
                .then(() => { showStudyToast(tr('proposal.undo.done'), { severity: 'info' }) })
                .catch((err: unknown) => { showStudyToast(friendlyError(err, 'send'), { severity: 'error' }) })
            },
            // issue #18: the chat quote popover's 加笔记 — same write path as
            // the prose engine, plus the row anchor
            onQuoteNote: (quote, msgId) => {
              if (lesson === null) return
              void addUserNote(lesson.lessonId, quote, msgId)
                .then(() => { showStudyToast(tr('note.saved'), { severity: 'success' }) })
                .catch((err: unknown) => { showStudyToast(friendlyError(err, 'send'), { severity: 'error' }) })
            } }),
        // v0.29 pane-resize: the chat|notebook boundary handle (target = the
        // chat column; the exam wrapper carries the same lks14-chat identity).
        createElement(PaneResizeHandle, { side: 'chat', clampLive: chatClampLive, onCommit: px => commitPaneWidth('chat', px) }),
        createElement(NotebookPane, { data, deleteNote, send }),
      ),
    ),
  )
  return createElement('div', { className: 'lks14 lks-ui', 'data-lks-panel': '', 'data-lks-theme': theme, ...(followHost ? { 'data-lks-follow-host': 'on' } : {}), ...(readWidth === 'free' ? { 'data-lks-readwidth': 'free' } : {}), style: { zoom: String(zoomTier) } },
    createElement(GlobalTooltip),
    paletteOpen
      ? createElement(CommandPalette, {
        searchLessons,
        courses: data?.courses.map(c => ({ id: c.courseId, title: c.title })) ?? [],
        onClose: () => { setPaletteOpen(false) },
        onLesson: (id: string) => { setPaletteOpen(false); setNarrowPane('chat'); void guardedSetFocus(id) },
        onCourse: (id: string) => { setPaletteOpen(false); paletteBus.current.courseSelect?.(id) },
        onReview: () => { setPaletteOpen(false); paletteBus.current.reviewOpen?.() },
        onStudy: () => { setPaletteOpen(false); setNarrowPane('chat'); void send(tr('prompt.start')) },
      })
      : null,
    createElement('div', { className: 'lks14-switch' },
      ...(['rail', 'chat', 'note'] as const).map(pane => createElement('button', {
        key: pane,
        className: `lks14-switch-btn${narrowPane === pane ? ' on' : ''}`,
        'aria-pressed': String(narrowPane === pane),
        onClick: () => { setNarrowPane(pane) },
      }, tr(`pane.${pane}`))),
    ),
    createElement(CelebrationLayer),
    body,
    // P12 leave guard: upstream's examLeave modal — focus lands on confirm,
    // Esc keeps answering, confirming terminates (unanswered = wrong) then
    // runs the intercepted navigation.
    examLeave !== null ? createElement(ExamLeaveModal, {
      onCancel: () => { setExamLeave(null) },
      onConfirm: () => {
        const action = examLeave.pending
        setExamLeave(null)
        // P17 (the P12 legacy race): force the feed rebind to re-derive from
        // the lessonSessions map instead of the stale local binding.
        localBound.current = null
        const session = examSessionRef.current
        examSessionRef.current = { active: false, terminate: null }
        if (session.active && session.terminate !== null) {
          void session.terminate().catch(() => { /* navigation must not block */ }).finally(() => { action?.() })
        } else {
          action?.()
        }
      },
    }) : null,
    createElement(StudyToastStack))
}

/**
 * E4: the panel-scoped command palette (upstream's Cmd+K surface, plugin
 * edition). Own DOM listener (the host has no hotkey registration — P0's one
 * gap), captured only while the panel takeover is active. Rows: lesson
 * search-and-jump (the dashboard search API), course switch, review, start
 * studying — all funneling the panel's own actions.
 */
/** The cmap modal's diagram host — rendered ONCE per (title, concepts) VALUE.
 * The raw-ref-callback version re-ran renderLessonConceptMap on every parent
 * render (each 3s state poll recreates the feed-derived concepts array, so
 * even a memo-by-identity effect would re-fire); the dataset key compares by
 * value — poll re-renders no-op, a real mastery change re-renders. Same #12
 * family as the diagram modal. */
function CmapModalDiagram({ title, concepts }: { title: string; concepts: ReadonlyArray<{ title: string; masteryPct: number }> }): ReactNode {
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = ref.current
    if (el === null) return
    const key = `${title}\u0000${concepts.map(c => `${c.title}:${String(c.masteryPct)}`).join('\u0001')}`
    if (el.dataset.cmapKey === key) return
    el.dataset.cmapKey = key
    el.textContent = ''
    void renderLessonConceptMap(el, title, concepts.map(c => ({ title: c.title, masteryPct: c.masteryPct }))).catch(() => { el.textContent = tr('bb.fallback.cmap') })
  })
  return createElement('div', { className: 'lks14-modal-diagram', ref })
}

function CommandPalette({ searchLessons, courses, onClose, onLesson, onCourse, onReview, onStudy }: {
  searchLessons: (query: string) => Promise<Array<{ lessonId: string; lessonTitle: string; snippet: string; courseTitle: string }>>
  courses: ReadonlyArray<{ id: string; title: string }>
  onClose: () => void
  onLesson: (lessonId: string) => void
  onCourse: (courseId: string) => void
  onReview: () => void
  onStudy: () => void
}): ReactNode {
  const [query, setQuery] = useState('')
  const [lessons, setLessons] = useState<Array<{ lessonId: string; lessonTitle: string; snippet: string }>>([])
  const inputRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => { inputRef.current?.focus() }, [])
  // `searchLessons` is a fresh bound method per render (data.ts useStudy
  // re-binds) — keying the debounce on it tore the timer down on every feed
  // notification and the results never landed while a tutor turn streamed
  // (the exact 2026-11-11 CourseRail catch; read from a latest-ref AT FIRE
  // TIME and key the effect on the query alone).
  const searchRef = useRef(searchLessons)
  useEffect(() => { searchRef.current = searchLessons })
  useEffect(() => {
    const q = query.trim()
    if (q === '') { setLessons([]); return }
    let disposed = false
    const t = setTimeout(() => {
      void searchRef.current(q).then(rows => { if (!disposed) setLessons(rows.slice(0, 6)) }, () => { /* search degraded */ })
    }, 180)
    return () => { disposed = true; clearTimeout(t) }
  }, [query])
  const q = query.trim().toLowerCase()
  const courseRows = courses.filter(c => q === '' || c.title.toLowerCase().includes(q)).slice(0, 3)
  const actions: Array<{ id: 'review' | 'study'; label: string; run: () => void }> = ([
    { id: 'review', label: tr('palette.review'), run: onReview },
    { id: 'study', label: tr('palette.study'), run: onStudy },
  ] as Array<{ id: 'review' | 'study'; label: string; run: () => void }>).filter(a => q === '' || a.label.toLowerCase().includes(q))
  const first = lessons[0]
  const onKey = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Escape') onClose()
    if (e.key === 'Enter') {
      if (first !== undefined) onLesson(first.lessonId)
      else if (courseRows[0] !== undefined) onCourse(courseRows[0].id)
      else if (actions[0] !== undefined) actions[0].run()
    }
  }
  return createElement('div', { className: 'lks14-palette', 'data-testid': 'command-palette', role: 'dialog', 'aria-label': tr('palette.label') },
    createElement('div', { className: 'lks14-palette-backdrop', onClick: onClose }),
    createElement('div', { className: 'lks14-palette-card' },
      createElement('input', {
        ref: inputRef,
        className: 'lks14-palette-input',
        placeholder: tr('palette.placeholder'),
        value: query,
        onChange: (e: { target: { value: string } }) => { setQuery(e.target.value) },
        onKeyDown: onKey,
      }),
      createElement('div', { className: 'lks14-palette-list' },
        lessons.map(l => createElement('button', {
          key: l.lessonId, className: 'lks14-palette-row', onClick: () => { onLesson(l.lessonId) },
        },
          createElement('span', { className: 'lks14-palette-kind' }, tr('palette.lessons')),
          createElement('span', { className: 'lks14-palette-text' }, l.lessonTitle,
            createElement('span', { className: 'lks14-palette-sub' }, l.snippet.slice(0, 60))))),
        courseRows.map(c => createElement('button', {
          key: c.id, className: 'lks14-palette-row', onClick: () => { onCourse(c.id) },
        },
          createElement('span', { className: 'lks14-palette-kind' }, tr('palette.courses')),
          createElement('span', { className: 'lks14-palette-text' }, c.title))),
        actions.map(a => createElement('button', {
          key: a.id, className: 'lks14-palette-row', onClick: a.run,
        },
          createElement('span', { className: 'lks14-palette-kind' }, tr('palette.kind.action')),
          createElement('span', { className: 'lks14-palette-text' }, a.label))),
        lessons.length === 0 && courseRows.length === 0 && actions.length === 0
          ? createElement('div', { className: 'lks14-palette-empty' }, tr('palette.empty'))
          : null)))
}

/**
 * E6 (upstream model switcher, plugin edition): the chip reads the bound
 * thread's modelSelection projection; opening it fetches the host catalog
 * (providers → models → efforts) and picking calls selectModel on the host —
 * the SAME face the host's own picker uses. Degrades to a read-only chip
 * when either face is absent (P0's recorded degradation). `faces` arrives
 * already resolved per host generation (resolveModelCatalogFace).
 */
function ModelFaceChip({ sessionId, current, faces }: {
  sessionId: string | null
  current: { provider: string; model: string; reasoningEffort?: string } | null
  faces: ModelCatalogFace | undefined
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [groups, setGroups] = useState<Array<{ id: string; name: string; models: Array<{ id: string; name: string; effort?: string }> }> | null>(null)
  const [busy, setBusy] = useState(false)
  const catalogReachable = faces !== undefined && sessionId !== null
  const label = current === null ? tr('model.unknown') : `${current.model}${current.reasoningEffort !== undefined && current.reasoningEffort !== '' ? ` · ${current.reasoningEffort}` : ''}`
  useEffect(() => { if (!open) setGroups(null) }, [open])
  const load = (): void => {
    if (groups !== null || faces === undefined) return
    // issue #15: hosts from dsh 0.2.1-rc.3 wrap remote responses as
    // { ok, value } / { ok, error } — modelCatalogGroups unwraps BOTH that
    // envelope and the bare older shape, and throws on enveloped failures so
    // the rejection branch can surface what actually happened.
    void faces.catalog().then(cat => {
      setGroups(modelCatalogGroups(cat))
    }, err => {
      console.error('[lookatstudy] modelCatalog failed:', err)
      setGroups([])
      showStudyToast(tr('model.loadFailed'), { severity: 'error' })
    })
  }
  const pick = (provider: string, model: string, effort: string | undefined): void => {
    if (faces === undefined || sessionId === null) return
    setBusy(true)
    void faces.selectModel({ sessionId, provider, model, reasoningEffort: effort })
      .then(res => { unwrapRemoteValue(res) })
      .then(() => {
        setOpen(false)
        showStudyToast(tr('model.switched', { model }), { severity: 'success' })
      })
      .catch(err => {
        console.error('[lookatstudy] selectModel failed:', err)
        showStudyToast(tr('model.switchFailed'), { severity: 'error' })
      })
      .finally(() => { setBusy(false) })
  }
  return createElement('span', { className: 'lks-modelface' },
    createElement('button', {
      className: 'lks-modelface-chip',
      'data-testid': 'model-face-chip',
      'data-tooltip': current === null ? tr('model.unknown') : `${current.provider} / ${current.model}`,
      disabled: !catalogReachable,
      'aria-disabled': catalogReachable ? undefined : true,
      onClick: () => { setOpen(o => !o); load() },
    }, createElement(IconBoltFill16, { size: 12 }), label),
    open
      ? createElement('div', { className: 'lks-modelface-pop', role: 'menu', 'data-testid': 'model-face-pop' },
        (groups ?? []).map(g => createElement('div', { key: g.id, className: 'lks-modelface-group' },
          createElement('div', { className: 'lks-modelface-gname' }, g.name),
          ...g.models.map(m => createElement('button', {
            key: m.id,
            className: `lks-modelface-model${current !== null && current.model === m.id ? ' on' : ''}`,
            disabled: busy,
            onClick: () => { pick(g.id, m.id, m.effort) },
          }, m.name)))))
      : null)
}

/** P6: the panel's toast stack (upstream Toast port) — severity capsules,
 * top-center, auto-dismiss with an exit-animation handshake; the store clears
 * on unmount so no toast outlives the panel. */
/** P12: the exam leave-guard modal (upstream examLeave + useFocusTrap port):
 * overlay, focus starts on the destructive confirm, Esc keeps answering. */
function ExamLeaveModal({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }): ReactNode {
  const confirmRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    confirmRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return createElement('div', { className: 'lks14-examleave', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': tr('exam.leave.title') },
    createElement('div', { className: 'lks14-examleave-card' },
      createElement('div', { className: 'lks14-examleave-title' }, createElement(IconWarningOutline16, { size: 18 }), tr('exam.leave.title')),
      createElement('div', { className: 'lks14-examleave-msg' }, tr('exam.leave.message')),
      createElement('div', { className: 'lks14-examleave-row' },
        createElement('button', { className: 'lks-btn ghost', onClick: onCancel }, tr('exam.leave.cancel')),
        createElement('button', { ref: confirmRef, className: 'lks-btn danger', onClick: onConfirm }, tr('exam.leave.confirm')),
      ),
    ),
  )
}

function StudyToastStack(): ReactNode {
  const [items, setItems] = useState<readonly ToastItem[]>([])
  useEffect(() => {
    const update = (): void => { setItems([...toastStore.getSnapshot()]) }
    update()
    const unsubscribe = toastStore.subscribe(update)
    return () => {
      unsubscribe()
      toastStore.clear()
    }
  }, [])
  return createElement('div', { className: 'lks-toasts', role: 'region', 'aria-live': 'polite', 'aria-label': tr('toast.region') },
    ...items.map(t => createElement('div', {
      key: t.id,
      className: `lks-toast${t.exiting ? ' exiting' : ''}`,
      'data-severity': t.severity,
      onAnimationEnd: t.exiting ? () => { toastStore.finish(t.id) } : undefined,
    },
      toastIcon(t.severity),
      createElement('span', { className: 'lks-toast-text' }, t.message),
      t.action === undefined ? null : createElement('button', {
        className: 'lks-toast-action',
        onClick: () => {
          t.action?.onClick?.()
          toastStore.startExit(t.id)
        },
      }, t.action.label),
      createElement('button', {
        className: 'lks-toast-close',
        'aria-label': tr('toast.close'),
        onClick: () => { toastStore.startExit(t.id) },
      }, createElement(IconCloseFill16, { size: 12 })),
    )))
}

/** Module-level shell handle so the panel can suppress hand-back on internal opens. */
const PANEL_SHELL: { current: { suppressHandBack(fn: () => void): void } | null } = { current: null }
export function setPanelShell(shell: { suppressHandBack(fn: () => void): void } | null): void {
  PANEL_SHELL.current = shell
}

/**
 * dsh 0.2.3-a3+: the `remote.models.catalog()` reader, armed by apply()'s
 * runtime inject of `'remote.models'` (index.ts) — undefined on every host
 * without that namespace, where the chip falls back to the session-namespace
 * read. Read at render, so a reader armed after the first mount is picked up
 * by the panel's next poll render.
 */
const MODEL_CATALOG: { current: (() => Promise<unknown>) | undefined } = { current: undefined }
/** Arm (or clear) the newer catalog reader; module-scoped like the shell. */
export function setModelCatalogReader(reader: (() => Promise<unknown>) | undefined): void {
  MODEL_CATALOG.current = reader
}

/**
 * The phone-form swipe guard's node test (see views.swipeEligible): a drag
 * that starts in a text field selects text, and one that starts in a box
 * which can scroll sideways RIGHT NOW scrolls that box — neither is a pane
 * flick. Deliberately state-aware: a code block that fits its column has
 * nothing to scroll, so a flick across it still switches panes.
 */
function paneSwipeBlocked(el: Element): boolean {
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || (el as HTMLElement).isContentEditable === true) return true
  const overflowX = getComputedStyle(el).overflowX
  return (overflowX === 'auto' || overflowX === 'scroll') && el.scrollWidth > el.clientWidth + 1
}

/** 左栏:course picker, tree, review box, import. */
function CourseRail({ data, activate, setFocus, searchLessons, deleteCourse, importCoursePack, send, onJumped, streamingLessonId, turnActive, importProgress, stop, paletteBus, sendImport, endImportSession, nextHintLessonId, onReviewKickoff }: {
  data: StudyData
  activate: (active: boolean) => Promise<void>
  setFocus: (id: string) => Promise<void>
  searchLessons: (query: string) => Promise<Array<{ lessonId: string; lessonTitle: string; snippet: string; courseTitle: string }>>
  deleteCourse: (courseId: string) => Promise<void>
  /** The JSON pack's deterministic import (the pack file tab's .json branch). */
  importCoursePack: (pack: unknown) => Promise<{ courseId: string; title: string; sections: number; lessons: number; firstLessonId: string | null }>
  send: PanelSend
  /** v0.39: open/continue the target lesson's review session (开始复习). */
  onReviewKickoff: (lessonId: string, lessonTitle: string) => void
  /** C7: fired after a bubble jump (narrow layout switches to the chat pane). */
  onJumped: () => void
  /** D6: the lesson whose tutor thread is streaming (spinner ball + rail notice). */
  streamingLessonId: string | null
  /** D7: the bound thread's turn is live (the import watchers key off it). */
  turnActive: boolean
  /** D7: the import tools' chip states folded from the bound thread. */
  importProgress: { fetch: { state: string }; apply: { state: string } }
  /** D7: stops the running turn (the import cancel). */
  stop: () => void
  /** E4: the command palette registers its rail-side actions here. */
  paletteBus: { current: { courseSelect?: (id: string) => void; reviewOpen?: () => void } }
  /** 0.24.1: mint/stage/prompt the DEDICATED import session (course-less). */
  sendImport: (prompt: string, label: string) => Promise<void>
  /** Forget the import session — every funnel exit calls this. */
  endImportSession: () => void
  /** Upstream v0.37 boundary card: the pointed-at next lesson (pulse ring). */
  nextHintLessonId?: string | null
}): ReactNode {
  const [selectedCourse, setSelectedCourse] = useState('')
  const [query, setQuery] = useState('')
  const [searchRows, setSearchRows] = useState<ReturnType<typeof mergeRailSearch>>([])
  const [sectionOverrides, setSectionOverrides] = useState<Record<string, boolean>>({})
  const toggleSection = (title: string, next: boolean): void => {
    setSectionOverrides(cur => ({ ...cur, [title]: next }))
  }
  const [confirmDel, setConfirmDel] = useState<{ rect: { left: number; top: number; right: number; bottom: number } } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // B1: the upstream rail frame — a map/import tab capsule over two sliding
  // panes; search and review open as full-rail overlays from the title card.
  const [panel, setPanel] = useState<'map' | 'import'>('map')
  const [searchOpen, setSearchOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  // D6 (upstream world switcher): study is the default; a course change resets
  // (a new course may have no practice world — a stale one would strand the
  // rail on an empty view).
  const [world, setWorld] = useState<'study' | 'practice'>('study')
  // C12: the optimistic focus — the clicked bubble shows selected before the
  // 3s poll confirms it (cleared once the feed's focus matches).
  const [optFocus, setOptFocus] = useState<string | null>(null)
  const railEl = useRef<HTMLDivElement | null>(null)
  // Course resolution lives above every effect that names it in deps (TDZ).
  const courseId = data !== null && data.courses.length > 0
    ? (data.courses.some(c => c.courseId === selectedCourse) ? selectedCourse : data.courses[0]!.courseId)
    : null
  // D6: reset the world on course change — after courseId's declaration (the
  // TDZ trap has bitten here; a stale practice selection on a course without
  // one would strand the rail on an empty view).
  useEffect(() => { setWorld('study') }, [courseId])
  // E4: the palette's rail-side actions (course switch + review overlay).
  paletteBus.current.courseSelect = (id: string) => { setSelectedCourse(id); setPanel('map') }
  paletteBus.current.reviewOpen = () => { setReviewOpen(true) }
  // D7: the import job watcher — success is the course-count poll (a new id
  // appears), failure is a deadline on the job itself (importJobDead): past
  // IMPORT_FAIL_GRACE_MS with no live turn = failed. The old sawTurn arming
  // rode the turnActive prop transitions and never armed for a turn that
  // died inside one window batch (0.23.1 issue 3's eternal funnel).
  const [importJob, setImportJob] = useState<ImportJob | null>(null)
  const [importResult, setImportResult] = useState<{ ok: boolean; msg: string } | null>(null)
  const startImport = (label: string, prompt: string): void => {
    setImportResult(null)
    setImportJob({ label, startedAt: Date.now(), baselineIds: new Set((data?.courses ?? []).map(c => c.courseId)) })
    // 0.24.1: the import rides its OWN course-less session — no lesson thread
    // is touched, so this works even with zero courses (the fresh-install gap)
    void sendImport(prompt, label).catch((err: unknown) => {
      setImportJob(null)
      endImportSession()
      setImportResult({ ok: false, msg: err instanceof Error ? err.message : String(err) })
    })
  }
  // The JSON pack's deterministic import: no tutor turn, no import session —
  // the route applies and lands the learner on the imported course's rail.
  const importJsonPack = (packText: string, _fileName: string): void => {
    setImportResult(null)
    let pack: unknown
    try {
      pack = JSON.parse(packText)
    } catch (err) {
      setImportResult({ ok: false, msg: tr('import.error', { msg: err instanceof Error ? err.message : String(err) }) })
      return
    }
    importCoursePack(pack)
      .then((r) => {
        setImportResult({ ok: true, msg: tr('import.pack.success', { title: r.title, sections: r.sections, lessons: r.lessons }) })
        if (r.courseId !== '') {
          setSelectedCourse(r.courseId)
          setPanel('map')
        }
      })
      .catch((err: unknown) => {
        setImportResult({ ok: false, msg: tr('import.error', { msg: err instanceof Error ? err.message : String(err) }) })
      })
  }
  useEffect(() => {
    if (importJob === null || data === null) return
    const check = (): void => {
      const fresh = data.courses.find(c => !importJob.baselineIds.has(c.courseId))
      if (fresh !== undefined) {
        setImportJob(null)
        endImportSession()
        setImportResult({ ok: true, msg: tr('import.success') })
        setSelectedCourse(fresh.courseId)
        setPanel('map')
        return
      }
      if (importJobDead(importJob, turnActive, Date.now())) {
        setImportJob(null)
        endImportSession()
        setImportResult({ ok: false, msg: tr('import.error.turn') })
      }
    }
    check()
    // The failure deadline needs a TIMER driving it (2026-11-11 audit): the
    // effect's deps alone never re-fire it — a turn that dies BEFORE the 30s
    // grace flips turnActive once (inside the grace, no exit) and the 3s state
    // poll 304s while plugin state is unchanged, so without this heartbeat the
    // progress screen spun forever and only the manual cancel ended it.
    const heartbeat = setInterval(check, 1000)
    return () => { clearInterval(heartbeat) }
  }, [data?.courses, importJob, turnActive])
  const course = data?.courses.find(c => c.courseId === courseId) ?? null
  useEffect(() => {
    if (optFocus !== null && data?.focusLessonId === optFocus) setOptFocus(null)
  }, [data?.focusLessonId, optFocus])
  // C3: the focused bubble scrolls into view when a jump (search/review/due)
  // lands outside the viewport (upstream's ±60px rule).
  useEffect(() => {
    const id = data?.focusLessonId
    if (id === null || id === undefined || railEl.current === null) return
    const el = railEl.current.querySelector(`[data-node-id="${CSS.escape(id)}"]`)
    if (el === null) return
    const cRect = railEl.current.getBoundingClientRect()
    const eRect = el.getBoundingClientRect()
    if (eRect.top < cRect.top + 60 || eRect.bottom > cRect.bottom - 60) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [data?.focusLessonId])
  const reportError = (err: unknown): void => { setError(friendlyError(err, 'action')) }
  // Live search: title hits from the loaded tree + debounced full-text hits
  // merge into the results panel (upstream CourseSearchPanel semantics).
  // 2026-11-11 audit: only query/selectedCourse may re-arm the debounce —
  // `data` gets a fresh identity on every store emit and `searchLessons` is a
  // fresh bound method per render, so keying on them restarted the 250ms
  // timer on every emit (during a tool-active tutor turn the results never
  // landed). Both are read from a latest-ref AT FIRE TIME (fresher than any
  // closure snapshot).
  const searchCtxRef = useRef({ data, searchLessons })
  useEffect(() => { searchCtxRef.current = { data, searchLessons } })
  useEffect(() => {
    if (query.trim().length < 2) {
      setSearchRows([])
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      const { data: d, searchLessons: sl } = searchCtxRef.current
      if (d === null) return
      void sl(query).then(textHits => {
        if (cancelled) return
        const tree = d.courses.find(c => c.courseId === (d.courses.some(x => x.courseId === selectedCourse) ? selectedCourse : d.courses[0]?.courseId))
        const lessons = (tree?.sections ?? []).flatMap(s => s.lessons)
        setSearchRows(mergeRailSearch(query, lessons.map(l => ({ id: l.id, title: l.title, status: l.status, kind: l.kind })), textHits))
      }).catch(() => { if (!cancelled) setSearchRows([]) })
    }, 250)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [query, selectedCourse])

  // The floating topbar: one glass card — the tab row lives INSIDE the head
  // (0.19 re-critique: two stacked cards cost ~10px of reserve and read as
  // chrome-on-chrome); the import pane keeps the bare tab row.
  const railtabs = createElement('div', { className: 'lks-railtabs' },
    ...(['map', 'import'] as const).map(tab => createElement('button', {
      key: tab,
      className: `lks-railtab${panel === tab ? ' on' : ''}`,
      'aria-pressed': String(panel === tab),
      onClick: () => { setPanel(tab) },
    }, tr(tab === 'map' ? 'map.tab.map' : 'map.tab.import'))))
  const topbar: ReactNode = data === null ? null : createElement('div', { className: 'lks14-railtop' },
    panel === 'map' && course !== null
      ? createElement('div', { className: 'lks14-railhead withtabs' },
        railtabs,
        // distilled two-row head (0.19 critique round): identity row + tools row,
        // the mastery bar demoted to a hairline between them
        createElement('div', { className: 'lks14-railcard-row main' },
          data.courses.length > 1
            ? createElement('select', {
              className: 'lks-set-select',
              value: courseId ?? '',
              onChange: (e: { target: { value: string } }) => { setSelectedCourse(e.target.value); setConfirmDel(null) },
            }, ...data.courses.map(c => createElement('option', { key: c.courseId, value: c.courseId }, c.title)))
            : createElement('div', { className: 'lks14-railtitle', title: course.title }, course.title),
          createElement('span', { className: 'lks14-railpct' }, `${String(course.avgMasteryPct ?? 0)}%`),
          createElement('button', {
            className: 'lks-btn ghost',
            'data-tooltip': tr('rail.delete'),
            // critique 2026-11-05: tooltip-only icon buttons had no reachable name
            'aria-label': tr('rail.delete'),
            onClick: (e: { currentTarget: HTMLButtonElement; stopPropagation: () => void }) => {
              e.stopPropagation()
              const r = e.currentTarget.getBoundingClientRect()
              setConfirmDel({ rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } })
            },
          }, createElement(IconTrashOutline16, { size: 14 })),
          // course-pack export (upstream exportPack alignment): fetch the pack
          // route, download the markdown rendering as a file (the JSON rides
          // the same response for machine consumers)
          createElement('button', {
            className: 'lks-btn ghost',
            'data-tooltip': tr('rail.export.pack'),
            'aria-label': tr('rail.export.pack'),
            'data-testid': 'course-export',
            onClick: () => {
              if (courseId === null) return
              void (async () => {
                try {
                  const r = await fetch(`/lookatstudy/api/course-pack?courseId=${encodeURIComponent(courseId)}`)
                  const body = await r.json() as { ok: boolean; fileName?: string; markdown?: string }
                  if (!r.ok || body.ok !== true || body.markdown === undefined) throw new Error(`HTTP ${String(r.status)}`)
                  const blob = new Blob([body.markdown], { type: 'text/markdown;charset=utf-8' })
                  const a = document.createElement('a')
                  a.href = URL.createObjectURL(blob)
                  a.download = body.fileName ?? 'course-pack.md'
                  a.click()
                  URL.revokeObjectURL(a.href)
                  showStudyToast(tr('rail.export.done', { file: a.download }), { severity: 'success' })
                } catch (err) {
                  showStudyToast(friendlyError(err, 'action'), { severity: 'error' })
                }
              })()
            },
          }, createElement(IconDownloadOutline16, { size: 14 })),
          // the JSON pack's own download: the exact round-trip vehicle (it
          // carries the language axis the markdown drops), now with a real
          // import route behind the pack tab
          createElement('button', {
            className: 'lks-btn ghost',
            'data-tooltip': tr('rail.export.json'),
            'aria-label': tr('rail.export.json'),
            'data-testid': 'course-export-json',
            onClick: () => {
              if (courseId === null) return
              void (async () => {
                try {
                  const r = await fetch(`/lookatstudy/api/course-pack?courseId=${encodeURIComponent(courseId)}`)
                  const body = await r.json() as { ok: boolean; jsonFileName?: string; pack?: unknown }
                  if (!r.ok || body.ok !== true || body.pack === undefined) throw new Error(`HTTP ${String(r.status)}`)
                  const blob = new Blob([JSON.stringify(body.pack, null, 2)], { type: 'application/json;charset=utf-8' })
                  const a = document.createElement('a')
                  a.href = URL.createObjectURL(blob)
                  a.download = body.jsonFileName ?? 'course-pack.json'
                  a.click()
                  URL.revokeObjectURL(a.href)
                  showStudyToast(tr('rail.export.done', { file: a.download }), { severity: 'success' })
                } catch (err) {
                  showStudyToast(friendlyError(err, 'action'), { severity: 'error' })
                }
              })()
            },
          }, createElement(IconBoxOutline16, { size: 14 })),
        ),
        createElement('div', {
          className: `lks14-masteryhair${course.avgMasteryPct === 100 ? ' gold' : ''}`,
          title: course.avgMasteryPct === null ? tr('rail.avg.none') : tr('rail.avg', { pct: course.avgMasteryPct }),
        }, createElement('i', { style: { transform: `scaleX(${(course.avgMasteryPct ?? 0) / 100})` } })),
        createElement('div', { className: 'lks14-railcard-row tools' },
          createElement('button', {
            className: 'lks-railpill',
            'data-tooltip': tr('rail.search'),
            onClick: () => { setSearchOpen(true) },
          }, createElement(IconGlobeOutline14, { size: 13 }), tr('map.search.label')),
          createElement('button', {
            className: `lks-railpill${data.dueCount > 0 ? ' due' : ''}`,
            title: data.dueCount > 0 ? tr('rail.due', { count: data.dueCount }) : tr('map.review.label'),
            onClick: () => { setReviewOpen(true) },
          }, createElement(IconBookFill16, { size: 13 }), tr('map.review.label'),
            data.dueCount > 0 ? createElement('span', { className: 'lks-railpill-n' }, String(data.dueCount)) : null),
          // D6: the two-world switcher — only when a practice world exists
          // (upstream hides it for pure-study courses); shares the tools row.
          course.sections.some(s => sectionWorldOf(s) === 'practice')
            ? createElement('div', { className: 'lks-worldswitch', role: 'tablist' },
              createElement('button', {
                className: `lks-worldtab${world === 'study' ? ' on' : ''}`,
                'data-testid': 'world-tab-study',
                role: 'tab',
                'aria-selected': String(world === 'study'),
                onClick: () => { setWorld('study') },
              }, createElement(IconBookFill16, { size: 13 }), tr('map.world.study')),
              createElement('button', {
                className: `lks-worldtab${world === 'practice' ? ' on' : ''}`,
                'data-testid': 'world-tab-practice',
                role: 'tab',
                'aria-selected': String(world === 'practice'),
                onClick: () => { setWorld('practice') },
              }, createElement(IconWrenchOutline16, { size: 13 }), tr('map.world.practice')))
            : null,
        ),
      )
      : railtabs,
  )

  // The map pane: sections under the floating chrome (pt reserves its height).
  const mapPane: ReactNode = data === null
    ? createElement('div', { className: 'lks14-empty' }, tr('loading'))
    : course === null
      ? null
      : createElement('div', {
        className: 'lks14-railscroll',
      },
        createElement('div', { className: 'lks-raillist' },
          // D6 (upstream world switcher): practice sections are free-explore and
          // never study-gated; in-rail search overrides the world (matches can
          // live in either world); an empty practice world carries its own
          // empty state instead of a blank rail.
          query.trim() === '' && world === 'practice' && !course.sections.some(s => sectionWorldOf(s) === 'practice')
            ? createElement('div', { className: 'lks-empty-practice' }, tr('map.empty.practice'))
            : course.sections.filter(s => query.trim() !== '' || sectionWorldOf(s) === world).flatMap(section => {
            const examAllowed = examOpen(section.lessons)
            const lessons = section.lessons.filter(l => query.trim() === '' || titleMatches(l.title, query) || l.focus)
            if (lessons.length === 0) return []
            const open = query.trim() !== '' || effectiveOpen(section.title, sectionDefaultOpen(section), sectionOverrides)
            return [createElement(ListSectionView, {
              key: section.title,
              streamingId: streamingLessonId,
              hintId: nextHintLessonId ?? null,
              section: {
                title: section.title, index: section.index,
                // C12: the optimistic focus rides alongside the feed's focus.
                lessons: lessons.map(l => ({ ...l, focus: l.focus || l.id === optFocus })),
              },
              examAllowed,
              open,
              onToggle: () => { toggleSection(section.title, !open) },
              // Upstream alignment: tapping a row only FOCUSES the lesson —
              // the state-side attempt runs host-side, zero LLM traffic.
              onJump: (id: string) => {
                setOptFocus(id)
                onJumped()
                void setFocus(id).catch(() => { setOptFocus(null) })
              },
            })]
          })))

  // The import pane: course rows (multi-course), the URL row, the demo course.
  const importPane: ReactNode = data === null ? null : createElement('div', { className: 'lks14-railpane-import' },
    data.courses.length > 1
      ? createElement('div', { className: 'lks14-raillist' },
        ...data.courses.map(c => createElement('button', {
          key: c.courseId,
          className: `lks14-railcourse${c.courseId === courseId ? ' on' : ''}`,
          onClick: () => { setSelectedCourse(c.courseId); setPanel('map') },
        },
          createElement('span', { className: 'lks14-railcourse-title' }, c.title),
          createElement('span', { className: 'lks14-railcourse-sub' }, tr('rail.mastered', { mastered: c.mastered, total: c.total })),
        )))
      : null,
    data.courses.length === 0
      ? createElement('div', { className: 'lks14-empty' }, tr('rail.empty.title'))
      : null,
    createElement('button', {
      className: 'lks-btn ghost lks14-raildemo',
      onClick: () => { startImport(tr('import.tab.url'), tr('prompt.import', { url: 'https://github.com/microsoft/AI-For-Beginners' })) },
    }, createElement(IconDownloadOutline16, null), tr('rail.empty.demo')),
    createElement(ImportPanel, {
      job: importJob,
      progress: importProgress,
      turnActive,
      result: importResult,
      onStart: startImport,
      onCancel: () => {
        stop()
        setImportJob(null)
        endImportSession()
        setImportResult({ ok: false, msg: tr('import.cancelled') })
      },
      onJsonPack: importJsonPack,
    }),
  )

  // Search overlay: pill opens it; Esc/Enter/click-through close or jump.
  const searchOverlay: ReactNode = searchOpen && data !== null
    ? createElement('div', { className: 'lks-railoverlay' },
      createElement('div', { className: 'lks-railoverlay-head' },
        createElement('input', {
          className: 'lks14-search',
          type: 'search',
          placeholder: tr('rail.search'),
          value: query,
          autoFocus: true,
          onChange: (e: { target: { value: string } }) => { setQuery(e.target.value) },
          onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => {
            if (e.key === 'Escape') { setQuery(''); setSearchRows([]); setSearchOpen(false) }
            if (e.key !== 'Enter' || query.trim() === '') return
            const first = searchRows[0]
            if (first !== undefined) {
              setQuery('')
              setSearchRows([])
              setSearchOpen(false)
              void setFocus(first.lessonId).catch(reportError)
            }
          },
        }),
        createElement('button', {
          className: 'lks-btn ghost',
          onClick: () => { setQuery(''); setSearchRows([]); setSearchOpen(false) },
        }, tr('map.overlay.close'))),
      searchRows.length > 0
        ? createElement('div', { className: 'lks14-searchpanel' },
          ...searchRows.map(row => createElement('button', {
            key: row.lessonId,
            className: 'lks14-searchrow',
            'data-tooltip': tr('rail.search.jump'),
            onClick: () => {
              setQuery('')
              setSearchRows([])
              setSearchOpen(false)
              void setFocus(row.lessonId).catch(reportError)
            },
          },
            createElement('span', { className: 'lks14-searchrow-title' }, row.title),
            row.courseTitle !== '' ? createElement('span', { className: 'lks14-searchrow-course' }, row.courseTitle) : null,
            row.snippet !== '' ? createElement('span', { className: 'lks14-searchrow-snip' }, row.snippet) : null)))
        : null)
    : null

  // Review overlay: the due list + start-review action (upstream's review entry).
  const reviewOverlay: ReactNode = reviewOpen && data !== null
    ? createElement('div', { className: 'lks-railoverlay' },
      createElement('div', { className: 'lks-railoverlay-head' },
        createElement('span', { className: 'lks14-railtitle' }, data.dueCount > 0 ? tr('rail.due', { count: data.dueCount }) : tr('map.review.label')),
        createElement('button', {
          className: 'lks-btn ghost',
          onClick: () => { setReviewOpen(false) },
        }, tr('map.overlay.close'))),
      ...data.due.map(d => createElement('button', {
        key: d.lessonId,
        className: 'lks14-dueitem',
        'data-tooltip': tr('review.jump'),
        onClick: () => { void setFocus(d.lessonId).catch(reportError) },
      },
        createElement('span', null, d.lessonTitle),
        d.overdueDays > 0 ? createElement('span', { className: 'lks14-over' }, tr('rail.due.over', { days: d.overdueDays })) : null)),
      data.dueCount > 0
        // critique 2026-11-05 (P2): three competing review philosophies side
        // by side inverted 「一次一个决定」. ONE primary conversational entry;
        // the random pick and the legacy quick self-rate collapse into one
        // muted secondary line below it.
        ? createElement('div', { className: 'lks14-reviewstack' },
          createElement('button', {
            className: 'lks-btn primary',
            onClick: () => {
              // v0.39: 开始复习 opens the CONVERSATIONAL review session (the
              // due lesson's review thread + 复习导师 kickoff).
              const first = data.due[0]
              setReviewOpen(false)
              if (first !== undefined) {
                onReviewKickoff(first.lessonId, first.lessonTitle)
              } else {
                send(tr('prompt.review'))
              }
            },
          }, tr('rail.due.start')),
          createElement('div', { className: 'lks14-reviewrow lks14-reviewrow-sub' },
            createElement('button', {
              className: 'lks-btn ghost',
              'data-tooltip': tr('review.random.hint'),
              onClick: () => {
                const pick = pickRandomDue(data.due)
                setReviewOpen(false)
                if (pick !== null) void setFocus(pick.lessonId).catch(reportError)
              },
            }, createElement(IconRefreshOutline16, { size: 13 }), tr('review.random')),
            createElement('button', {
              className: 'lks-btn ghost',
              'data-tooltip': tr('review.session.quick.hint'),
              onClick: () => {
                // legacy quick path: plain prompt on the group's chat thread
                const first = data.due[0]
                setReviewOpen(false)
                if (first !== undefined) {
                  send(tr('prompt.review'), tr('review.threadTitle', { lesson: first.lessonTitle }), first.lessonId)
                } else {
                  send(tr('prompt.review'))
                }
              },
            }, tr('review.session.quick'))))
        : createElement('div', { className: 'lks14-empty' }, tr('rail.due.none')))
    : null

  // Upstream: no course → the import pane is the home pane.
  const effectivePanel = data !== null && data.courses.length === 0 ? 'import' : panel
  return createElement('div', { ref: railEl, className: 'lks14-col lks14-rail' },
    topbar,
    // D6: the streaming notice — the tutor is replying somewhere on the rail.
    // Pinned to the rail's bottom so the head stays two rows tall whether or
    // not it is showing (it used to grow the chrome and overlap the list).
    streamingLessonId !== null
      ? createElement('div', { className: 'lks-stream-note', 'data-testid': 'streaming-notice', role: 'status' },
        createElement('i', { className: 'lks-typing-dot' }, ''), tr('map.streaming.notice'))
      : null,
    createElement('div', { className: 'lks14-railbody' },
      createElement('div', {
        className: 'lks14-railtrack',
        style: { transform: effectivePanel === 'map' ? 'translateX(0)' : 'translateX(-50%)' },
      },
        createElement('div', { className: 'lks14-railpane' }, mapPane),
        createElement('div', { className: 'lks14-railpane' }, importPane),
      ),
    ),
    searchOverlay,
    reviewOverlay,
    confirmDel !== null && courseId !== null
      ? createElement(ConfirmCard, {
        anchor: confirmDel.rect,
        message: `${course?.title ?? ''} — ${tr('rail.delete.confirm')}`,
        danger: true,
        confirmLabel: tr('rail.delete'),
        onConfirm: () => {
          const id = courseId
          setConfirmDel(null)
          deleteCourse(id).then(() => {
            setSelectedCourse('')
            showStudyToast(tr('rail.deleted'), { severity: 'success' })
          }, reportError)
        },
        onCancel: () => { setConfirmDel(null) },
      })
      : null,
    createElement('div', { className: 'lks-propcard-err' }, error),
  )
}

type ImportTab = 'url' | 'md' | 'folder' | 'epub' | 'pack'

/** One import job in flight (D7) — the tutor turn owns the work; this is the pane's watcher state. */
interface ImportJob {
  readonly label: string
  readonly startedAt: number
  readonly baselineIds: ReadonlySet<string>
}

/**
 * D7 (upstream ImportPanel): the five honest source tabs — URL / MD / folder /
 * EPUB / course-pack (upstream's sixth, audio, is local Whisper transcription
 * and is deliberately not ported). Every tab funnels into ONE tutor prompt —
 * the agent pipeline is unchanged. While the job runs, an installer-style
 * progress screen replaces the form: step rows flip working→done off the
 * thread's tool chips, the working row carries a live elapsed counter, the
 * step log auto-scrolls, and cancel stops the turn.
 */
function ImportPanel({ job, progress, turnActive, result, onStart, onCancel, onJsonPack }: {
  job: ImportJob | null
  progress: { fetch: { state: string }; apply: { state: string } }
  turnActive: boolean
  result: { ok: boolean; msg: string } | null
  onStart: (label: string, prompt: string) => void
  onCancel: () => void
  /** A .json pack FILE takes the deterministic route (zero LLM) — the parent
   *  POSTs it, toasts, and lands on the imported course. */
  onJsonPack: (packText: string, fileName: string) => void
}): ReactNode {
  const [tab, setTab] = useState<ImportTab>('url')
  const [open, setOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [mdName, setMdName] = useState('')
  const [md, setMd] = useState('')
  const [folder, setFolder] = useState('')
  const [epub, setEpub] = useState('')
  const packRef = useRef<HTMLInputElement | null>(null)
  // the elapsed ticker — one beat per second while a job runs
  const [, setTick] = useState(0)
  useEffect(() => {
    if (job === null) return
    const t = setInterval(() => { setTick(x => x + 1) }, 1000)
    return () => { clearInterval(t) }
  }, [job === null])
  const scrollRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = scrollRef.current
    if (el !== null) el.scrollTop = el.scrollHeight
  })

  const tabs: Array<{ k: ImportTab; label: string; icon: (p: { size?: number }) => ReactNode }> = [
    { k: 'url', label: tr('import.tab.url'), icon: IconLinkOutline16 },
    { k: 'md', label: tr('import.tab.md'), icon: IconDocOutline16 },
    { k: 'folder', label: tr('import.tab.folder'), icon: IconFolderOutline16 },
    { k: 'epub', label: tr('import.tab.epub'), icon: IconBookFill16 },
    { k: 'pack', label: tr('import.tab.pack'), icon: IconBoxOutline16 },
  ]

  // The installer screen (upstream: the progress card replaces the form).
  if (job !== null) {
    const fetchS = progress.fetch.state
    const applyS = progress.apply.state
    const failed = fetchS === 'error' || applyS === 'error'
    type RowState = 'done' | 'working' | 'pending'
    const rows: Array<{ label: string; state: RowState }> = [
      { label: tr('import.step.fetch'), state: fetchS === 'done' || fetchS === 'error' ? 'done' : 'working' },
      { label: tr('import.step.design'), state: (fetchS === 'done' && (applyS !== 'absent' || !turnActive)) || applyS !== 'absent' ? 'done' : fetchS === 'done' ? 'working' : 'pending' },
      { label: tr('import.step.apply'), state: applyS === 'done' || applyS === 'error' ? 'done' : applyS === 'loading' ? 'working' : 'pending' },
      { label: tr('import.step.done'), state: applyS === 'done' ? 'working' : 'pending' },
    ]
    const elapsed = Math.floor((Date.now() - job.startedAt) / 1000)
    return createElement('div', { className: 'lks14-importprog', 'data-testid': 'import-progress' },
      createElement('div', { className: 'lks14-importprog-head' },
        createElement('span', { className: 'lks14-importprog-spin', 'aria-hidden': 'true' }),
        createElement('span', { className: 'lks14-importprog-title' }, tr('import.progress.title')),
        createElement('button', {
          className: 'lks14-importprog-cancel',
          'data-testid': 'import-cancel-btn',
          onClick: onCancel,
        }, tr('import.progress.cancel'))),
      createElement('div', { className: 'lks14-importprog-note' }, tr('import.progress.note')),
      createElement('div', { className: 'lks14-importprog-src' }, job.label),
      failed
        ? createElement('div', { className: 'lks14-import-error', 'data-testid': 'import-error' }, tr('import.error', { msg: '' }))
        : null,
      createElement('div', { ref: scrollRef, className: 'lks14-importprog-steps' },
        rows.map((row, i) => createElement('div', {
          key: i,
          className: `lks14-importprog-step ${row.state}`,
          'data-step': String(i + 1),
          'data-state': row.state,
        },
            row.state === 'done'
              ? createElement('span', { className: 'lks14-importprog-check', 'aria-hidden': 'true' }, '✓')
              : createElement('span', { className: 'lks14-importprog-dots', 'aria-hidden': 'true' }),
            createElement('span', { className: 'lks14-importprog-text' }, row.label,
              row.state === 'working' ? createElement('span', { className: 'lks14-importprog-elapsed' }, tr('import.progress.elapsed', { s: elapsed })) : null))))
    )
  }

  const form: ReactNode = tab === 'url'
    ? createElement('div', { className: 'lks14-importform', 'data-testid': 'import-url-section' },
      createElement('input', {
        className: 'lks14-search', type: 'url', placeholder: tr('rail.empty.placeholder'), value: url,
        onChange: (e: { target: { value: string } }) => { setUrl(e.target.value) },
        onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => {
          if (e.key === 'Enter' && url.trim() !== '') onStart(tr('import.tab.url'), tr('prompt.import.url', { url: url.trim() }))
        },
      }),
      createElement('div', { className: 'lks14-hint' }, tr('import.url.desc')),
      createElement('button', {
        className: 'lks-btn primary lks14-importbtn', disabled: url.trim() === '',
        onClick: () => { onStart(tr('import.tab.url'), tr('prompt.import.url', { url: url.trim() })) },
      }, tr('import.btn.url')))
    : tab === 'md'
      ? createElement('div', { className: 'lks14-importform' },
        createElement('input', {
          className: 'lks14-search', placeholder: tr('import.placeholder.name'), value: mdName,
          onChange: (e: { target: { value: string } }) => { setMdName(e.target.value) },
        }),
        createElement('textarea', {
          className: 'lks14-search lks14-importmd', rows: 4, placeholder: tr('import.placeholder.md'), value: md,
          onChange: (e: { target: { value: string } }) => { setMd(e.target.value) },
        }),
        createElement('button', {
          className: 'lks-btn primary lks14-importbtn', disabled: md.trim() === '',
          onClick: () => { onStart(tr('import.tab.md'), tr('prompt.import.md', { title: mdName.trim() === '' ? '' : `(标题「${mdName.trim()}」)`, md: md.trim() })) },
        }, tr('import.btn.md')))
      : tab === 'folder'
        ? createElement('div', { className: 'lks14-importform' },
          createElement('input', {
            className: 'lks14-search', placeholder: tr('import.folder.pathPlaceholder'), value: folder,
            onChange: (e: { target: { value: string } }) => { setFolder(e.target.value) },
            onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => {
              if (e.key === 'Enter' && folder.trim() !== '') onStart(tr('import.tab.folder'), tr('prompt.import.folder', { path: folder.trim(), title: '' }))
            },
          }),
          createElement('div', { className: 'lks14-hint' }, tr('import.folder.desc')),
          createElement('button', {
            className: 'lks-btn primary lks14-importbtn', disabled: folder.trim() === '',
            onClick: () => { onStart(tr('import.tab.folder'), tr('prompt.import.folder', { path: folder.trim(), title: '' })) },
          }, tr('import.btn.folder')))
        : tab === 'epub'
          ? createElement('div', { className: 'lks14-importform' },
            createElement('input', {
              className: 'lks14-search', placeholder: tr('import.epub.pathPlaceholder'), value: epub,
              onChange: (e: { target: { value: string } }) => { setEpub(e.target.value) },
            }),
            createElement('div', { className: 'lks14-hint' }, tr('import.epub.desc')),
            createElement('button', {
              className: 'lks-btn primary lks14-importbtn', disabled: epub.trim() === '',
              onClick: () => {
                const file = epub.trim().replaceAll('\\', '/').split('/').pop() ?? ''
                onStart(tr('import.tab.epub'), tr('prompt.import.epub', { path: epubFolderPath(epub.trim()), file, title: '' }))
              },
            }, tr('import.btn.epub')))
          : createElement('div', { className: 'lks14-importform' },
            createElement('div', { className: 'lks14-hint' }, tr('import.pack.desc')),
            createElement('input', {
              ref: packRef, type: 'file', accept: '.json,.md,.markdown,.txt', className: 'lks14-importfile',
              onChange: (e: { target: HTMLInputElement & { files: FileList | null } }) => {
                const file = e.target.files?.[0]
                if (file === undefined || file === null) return
                void file.text().then(text => {
                  // a JSON pack imports deterministically (no tutor turn); a
                  // markdown pack keeps the tutor's parse path — sniff the
                  // content, not just the suffix (a mislabeled .md file works)
                  if (/\.json$/i.test(file.name) || text.trimStart().startsWith('{')) {
                    onJsonPack(text, file.name)
                    return
                  }
                  onStart(tr('import.tab.pack'), tr('prompt.import.md', { title: `(课程包「${file.name}」)`, md: text }))
                })
              },
            }),
            createElement('button', {
              className: 'lks-btn primary lks14-importbtn',
              onClick: () => { packRef.current?.click() },
            }, tr('import.btn.pack')))

  return createElement('div', { className: 'lks14-import' },
    result !== null
      ? createElement('div', { className: result.ok ? 'lks14-import-success' : 'lks14-import-error' }, result.msg)
      : null,
    createElement('button', {
      className: `lks14-importcta${open ? ' open' : ''}`,
      onClick: () => { setOpen(o => !o) },
    }, createElement(IconPlusOutline16, { size: 14 }), tr('import.cta')),
    open
      ? createElement('div', { className: 'lks14-importtabs', role: 'tablist' },
        ...tabs.map(t => createElement('button', {
          key: t.k,
          className: `lks14-importtab${tab === t.k ? ' on' : ''}`,
          role: 'tab',
          'aria-selected': String(tab === t.k),
          'data-testid': `import-tab-${t.k}`,
          onClick: () => { setTab(t.k) },
        }, createElement(t.icon, { size: 13 }), t.label)))
      : null,
    open ? form : null,
  )
}

/**
 * The EPUB tab's path preprocessing: an .epub file path folds to its parent
 * folder (the scanner parses EPUBs it finds inside folders); a folder path
 * passes through untouched. Pure.
 */
export function epubFolderPath(path: string): string {
  if (!/\.epub$/i.test(path)) return path
  const norm = path.replaceAll('\\', '/')
  const cut = norm.lastIndexOf('/')
  return cut <= 0 ? path : norm.slice(0, cut)
}

/** 中栏:the tutor chat stream with its own composer (upstream ChatStream + ChatComposer). */
function ChatPane({ data, lesson, rows, feedAttached, bound, busy, sendError, draft, setDraft, send, stop, setMode, narrowPane, onThreadSwitch, onThreadNew, onThreadRename, onThreadArchive, onThreadDelete, courseScope, onScopeToggle, contextMeter, contextBreakdown, uploadAttachment, boundary, onPointNext, onDismissBoundary, review, onEndReview, onReviewNext, onRevoke, onQuoteNote }: {
  data: StudyData
  lesson: NonNullable<StudyData>['lesson']
  rows: ReturnType<typeof feedRows>
  feedAttached: boolean
  bound: boolean
  busy: boolean
  sendError: string | null
  draft: string
  setDraft: (text: string) => void
  send: PanelSend
  stop: () => void
  setMode: (mode: 'direct' | 'guide' | 'practice') => Promise<void>
  narrowPane: 'rail' | 'chat' | 'note'
  /** Issue #11: activate another thread in the CURRENT lesson's group (the
   *  feed rebinds; no focus change — the lesson stays). */
  onThreadSwitch: (sessionId: string) => void
  /** Issue #11: ＋新建 — clear the active pointer; the next send mints fresh. */
  onThreadNew: () => void
  /** Issue #11 management (upstream gear menu): rename / archive / delete one
   *  thread of the current lesson's group. */
  onThreadRename: (sessionId: string, title: string) => void
  onThreadArchive: (sessionId: string) => void
  onThreadDelete: (sessionId: string) => void
  /** 0.23.0: the focus course's thread granularity + the toggle write. */
  courseScope: 'lesson' | 'course'
  onScopeToggle: (next: 'lesson' | 'course') => void
  /** E1: the context meter value (projection-backed, or the labeled estimate). */
  contextMeter: { pct: number | null; estimated: boolean; used: number | null; window: number | null }
  contextBreakdown: { systemTokens: number; toolsTokens: number; messageTokens: number } | null
  /** E3: land one attachment in the study workspace (returns its path). */
  uploadAttachment: (name: string, dataBase64: string) => Promise<string>
  /** Upstream v0.37 progression-boundary card (null = nothing to show). */
  boundary: { lessonId: string; nextId: string | null; nextTitle: string | null; last: boolean } | null
  /** 「指出下一课」— point at the next row in the rail (never auto-switch). */
  onPointNext: (nextId: string) => void
  /** Dismiss the card (persisted per lesson). */
  onDismissBoundary: () => void
  /** v0.39: the FOCUS lesson's review-round state (the fallback strip while a
   *  round is open, the outcome strip after it settles). */
  review: { lessonId: string; open: boolean; lastQuality?: number; weakPoints?: readonly string[]; intervalDays?: number } | null
  /** v0.39: settle the round from the fallback 3-key strip (system-side). */
  onEndReview: (quality: number) => void
  /** v0.39: 复习下一课 — open the next due lesson's review session. */
  onReviewNext: (lessonId: string, title: string) => void
  /** v0.41: system-executed revert of an applied proposal (undo strip). */
  onRevoke: (id: string, kind: 'mastery' | 'profile') => void
  /** issue #18 (chat selection): save the selected quote as a record-zone
   *  note pinned to the chat row (anchorMsgId = the feed row key). */
  onQuoteNote: (quote: string, msgId: string) => void
}): ReactNode {
  // C1 sticky-follow: follow new rows only while the reader sits at the bottom
  // (80px tolerance); scrolling up detaches, the FAB comes back.
  const stuck = useRef(true)
  const [showFab, setShowFab] = useState(false)
  // E5: the thread menu's open state (outside-click + Esc close below)
  const [threadsOpen, setThreadsOpen] = useState(false)
  // issue #11 management (upstream gear menu): the open actions submenu, the
  // inline rename editor, and the delete confirmation anchor
  const [gearFor, setGearFor] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [confirmThreadDel, setConfirmThreadDel] = useState<{ id: string; title: string; rect: { left: number; top: number; right: number; bottom: number } } | null>(null)
  // issue #7: the pending attachment — paste/drop/pick uploads immediately
  // (error toasts keep the failure path) but NOTHING sends until the learner
  // does; the composer shows it as a chip and send merges it with the draft
  // into ONE message.
  const [pendingAttach, setPendingAttach] = useState<{ name: string; path: string; image: boolean } | null>(null)
  const onStreamScroll = (): void => {
    const el = streamEl.current
    if (el === null) return
    stuck.current = isStuck(el.scrollTop, el.scrollHeight, el.clientHeight)
    setShowFab(!stuck.current && el.scrollHeight > el.clientHeight + 100)
  }
  const lastIsUser = rows.length > 0 && rows[rows.length - 1]!.role === 'user'
  const streamEl = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    // C1: chase the tail only while stuck, or when the learner just sent (the
    // upstream rule — your own message always pulls the view down).
    if (!stuck.current && !lastIsUser) return
    const el = streamEl.current
    if (el !== null) el.scrollTop = el.scrollHeight
    // critique 2026-11-05: KaTeX/images grow the stream AFTER this effect,
    // leaving the first screen mid-row nondeterministically — one settled
    // re-stick while the reader is still at the tail pins the first frame.
    const settle = setTimeout(() => {
      const el2 = streamEl.current
      if (el2 !== null && stuck.current) el2.scrollTop = el2.scrollHeight
    }, 350)
    return () => { clearTimeout(settle) }
    // Key on `rows` (2026-11-11 audit), not rows.length: during a stream the
    // streaming row already exists and only its TEXT grows — rows.length never
    // changes, so the chase used to stop following mid-answer and the scroll
    // FAB went stale (content growth fires no scroll event). The stuck guard
    // keeps the per-delta cost trivial.
  }, [rows, lastIsUser])
  // Issue #3: the feed renders through the same markdown pipeline as the teach
  // prose but never met the enhancers — KaTeX/code/diagram cards only ran on
  // `tab === 'teach'`. Each finalized assistant row gets exactly one pass
  // (enhanceRendered is idempotent, the marker keeps settled rows untouched on
  // every poll); streaming rows stay raw — React rewrites their innerHTML each
  // tick, and the settled final row is picked up here on the next rows change.
  useEffect(() => {
    const root = streamEl.current
    if (root === null) return
    for (const el of root.querySelectorAll<HTMLElement>('.lks14-msg-assistant:not(.streaming)')) {
      if (el.dataset.lksFeedEnhanced === '1') continue
      el.dataset.lksFeedEnhanced = '1'
      void enhanceRendered(el).catch(() => { /* degrade */ })
    }
  }, [rows])
  const dormant = data?.active !== true
  // ── issue #18 (chat-selection port, upstream ChatStream v0.3.3/v0.35.1):
  // select text inside a message → the popover offers 加笔记 (a record-zone
  // note pinned to the row, `anchorMsgId` = the stable feed row key) and
  // 提问这段 (quote → composer, same as the prose engine). Persistent marks
  // redraw from lesson.notes through the same Highlight-API registry. ──
  const [chatQuote, setChatQuote] = useState<{ x: number; y: number; text: string; msgId: string } | null>(null)
  const evaluateChatSelection = useCallback((): void => {
    const root = streamEl.current
    const selection = window.getSelection()
    if (root === null || selection === null || selection.rangeCount === 0) return
    const text = selection.toString().trim()
    if (text.length < 2 || text.length > 500) return
    const range = selection.getRangeAt(0)
    if (root.contains(range.commonAncestorContainer) !== true) return
    const node = range.commonAncestorContainer.nodeType === 1
      ? range.commonAncestorContainer as HTMLElement
      : range.commonAncestorContainer.parentElement
    const holder = node?.closest('[data-msg-id]') ?? null
    if (holder === null) return
    const rect = range.getBoundingClientRect()
    const box = root.getBoundingClientRect()
    // rect deltas are VISUAL px under the panel's zoom while scrollTop and
    // the popover's left/top are layout px — divide before mixing (the
    // paneresize discipline: every rect divides by the panel zoom)
    const zoom = panelZoomOf(root)
    setChatQuote({
      x: Math.min(Math.max((rect.left - box.left + rect.width / 2) / zoom, 90), Math.max(box.width / zoom - 90, 90)),
      // absolute children of the scroll container anchor to the CONTENT top,
      // so the visible-top offset rides back up by scrollTop
      y: Math.max((rect.top - box.top) / zoom + root.scrollTop - 40, 4),
      text,
      msgId: holder.getAttribute('data-msg-id') ?? '',
    })
  }, [])
  useQuotePopover(
    evaluateChatSelection,
    useCallback(() => { setChatQuote(cur => (cur === null ? cur : null)) }, []),
  )
  // persistent chat marks: redraw whenever rows or the chat-note set change
  // (never while a streaming row exists — React rewrites its innerHTML per
  // tick and the ranges would die instantly; applyHighlights is idempotent)
  const chatNotes = useMemo(() => (lesson?.notes ?? []).filter(n =>
    n.source === 'chat' && typeof n.anchorMsgId === 'string' && (n.quote ?? '').trim().length >= 2), [lesson])
  const streaming = rows.some(r => r.role === 'streaming')
  useEffect(() => {
    const root = streamEl.current
    if (root === null || streaming) return
    if (chatNotes.length === 0) {
      // the registry is document-global — a lesson/thread switch into zero
      // notes must still PRUNE this container's keys, or the previous
      // thread's ranges (detached Text nodes) stay registered until some
      // later apply runs
      applyHighlights(root, [])
      return
    }
    const t = setTimeout(() => {
      const byMsg = new Map<string, string[]>()
      for (const n of chatNotes) {
        const arr = byMsg.get(n.anchorMsgId!) ?? []
        arr.push(n.quote!)
        byMsg.set(n.anchorMsgId!, arr)
      }
      for (const [msgId, quotes] of byMsg) {
        const el = root.querySelector<HTMLElement>(`[data-msg-id="${msgId}"]`)
        if (el !== null) applyHighlights(el, quotes)
      }
    }, 150)
    return () => clearTimeout(t)
  }, [rows, chatNotes, streaming])
  // C2: Esc aborts the running turn (upstream's global escape).
  useEffect(() => {
    if (!busy) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') stop() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [busy, stop])

  // the thread menu closes on Escape or any click outside it
  useEffect(() => {
    if (!threadsOpen) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setThreadsOpen(false) }
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement
      if (t.closest('.lks14-threadswitch') === null) setThreadsOpen(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onDown) }
  }, [threadsOpen])

  // the context figures panel closes on Escape or any click outside it
  const [ctxOpen, setCtxOpen] = useState(false)
  useEffect(() => {
    if (!ctxOpen) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setCtxOpen(false) }
    const onDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement
      if (t.closest('.lks14-ctxring-wrap') === null) setCtxOpen(false)
    }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('pointerdown', onDown) }
  }, [ctxOpen])

  // C11: per-message read-aloud — speak/stop under every assistant reply with
  // n/total progress and a sentence-level karaoke highlight inside the row.
  const { tts } = useStudy()
  const [msgAudio, setMsgAudio] = useState<{ key: string; index: number; total: number } | null>(null)
  const msgReadCtl = useRef<ReadAloudController | null>(null)
  // 2026-11-11 audit: unmount must STOP playback — ChatPane swaps out for
  // ExamView on an exam-lesson focus, and an orphaned controller kept fetching
  // and playing sentences with no UI left to stop them.
  useEffect(() => {
    const stop = (): void => { msgReadCtl.current?.stop(); setMsgAudio(null) }
    return registerReadStop('chat', stop)
  }, [])
  const rowElement = (key: string): HTMLDivElement | null => {
    const el = streamEl.current?.querySelector(`[data-row-key="${CSS.escape(key)}"]`)
    return el instanceof HTMLDivElement ? el : null
  }
  /** Wrap the nth sentence of the row's text model in a reading mark (pure DOM). */
  const karaokeMark = (el: HTMLDivElement, index: number, sentences: readonly string[]): void => {
    el.querySelectorAll('mark.lks-reading').forEach(m => { m.replaceWith(...m.childNodes) })
    if (index >= sentences.length) return
    const model = getTextModel(el, { includeMarks: false })
    let cursor = 0
    for (let i = 0; i <= index; i++) {
      const hit = model.text.indexOf(sentences[i] ?? '', cursor)
      if (hit === -1) return
      if (i === index) {
        for (const seg of planSegments(model.nodes, hit, hit + (sentences[i] ?? '').length)) {
          const entry = model.nodes[seg.index]!
          const mid = seg.localStart > 0 ? entry.node.splitText(seg.localStart) : entry.node
          const localEnd = seg.localEnd - seg.localStart
          if (mid.textContent !== null && mid.textContent.length > localEnd) mid.splitText(localEnd)
          const mark = document.createElement('mark')
          mark.className = 'lks-reading'
          mid.parentElement?.insertBefore(mark, mid)
          mark.appendChild(mid)
        }
        return
      }
      cursor = hit + (sentences[i] ?? '').length
    }
  }
  const playMessage = (key: string): void => {
    const el = rowElement(key)
    if (el === null) return
    // Issue #3 coexistence: rows now carry the enhancers' DOM — every formula
    // exists twice (KaTeX's MathML + visual spans) — so the speech source is
    // the RAW row text, never the DOM, and synthesis maps through
    // speakMathInSentence exactly like the lesson path (startReading).
    const raw = rowsView.find(r => r.key === key && r.role === 'assistant')?.text
    if (raw === undefined) return
    const sentences = speechSentencesOf(raw)
    if (sentences.length === 0) return
    msgReadCtl.current?.stop()
    stopOtherReads('chat')
    const voice = storedTtsVoice()
    const prefetch = new Map<string, Promise<Uint8Array>>()
    let currentAudio: HTMLAudioElement | null = null
    const fetchAudio = (text: string): Promise<Uint8Array> => {
      const hit = prefetch.get(text)
      if (hit !== undefined) { prefetch.delete(text); return hit }
      return tts(text, voice)
    }
    const edgeEngine: SpeechEngine = {
      speak: (text: string) => fetchAudio(text).then(buf => new Promise<void>((resolve, reject) => {
        const blobUrl = URL.createObjectURL(new Blob([buf as BlobPart], { type: 'audio/mpeg' }))
        const audio = new Audio(blobUrl)
        currentAudio = audio
        audio.onended = () => { URL.revokeObjectURL(blobUrl); if (currentAudio === audio) currentAudio = null; resolve() }
        audio.onerror = () => { URL.revokeObjectURL(blobUrl); if (currentAudio === audio) currentAudio = null; reject(new Error('audio playback failed')) }
        void audio.play().catch(reject)
      })),
      pause: () => { currentAudio?.pause() },
      resume: () => { void currentAudio?.play().catch(() => { /* ended */ }) },
      cancel: () => { currentAudio?.pause(); currentAudio = null },
    }
    const systemEngine: SpeechEngine = {
      // Same semantics as the notebook twin (startReading): no speechSynthesis
      // → reject (an optional-chained speak() queued nothing and the promise
      // never settled — the row froze at n/total with no audio), the utterance
      // lang follows the stored voice, and a failed utterance rejects so the
      // controller stops instead of silently skipping sentences.
      speak: (text: string) => new Promise<void>((resolve, reject) => {
        const synth = window.speechSynthesis
        if (synth === undefined) { reject(new Error('system speech unavailable')); return }
        const u = new SpeechSynthesisUtterance(text)
        u.lang = voice.startsWith('en') ? 'en-US' : 'zh-CN'
        u.onend = () => { resolve() }
        u.onerror = () => { reject(new Error('system speech failed')) }
        synth.speak(u)
      }),
      pause: () => { window.speechSynthesis?.pause() },
      resume: () => { window.speechSynthesis?.resume() },
      cancel: () => { window.speechSynthesis?.cancel() },
    }
    // karaoke matches the UN-mapped sentences against the DOM text model —
    // math-bearing sentences silently skip (their DOM text is KaTeX-shaped)
    const controller = new ReadAloudController(sentences.map(s => speakMathInSentence(s)), edgeEngine, systemEngine, s => {
      setMsgAudio(s.state === 'idle' && s.index >= s.total - 1 ? null : { key, index: s.index, total: s.total })
      const el2 = rowElement(key)
      if (el2 !== null) karaokeMark(el2, s.index, sentences)
    })
    msgReadCtl.current = controller
    setMsgAudio({ key, index: 0, total: sentences.length })
    void controller.start().catch(() => { setMsgAudio(null) })
  }
  const stopMessage = (): void => {
    msgReadCtl.current?.stop()
    setMsgAudio(null)
    document.querySelectorAll('mark.lks-reading').forEach(m => { m.replaceWith(...m.childNodes) })
  }
  // D4: settled artifact-tool rows hydrate into inline cards (pure — re-runs
  // when the window rows or the state feed's artifacts change, so the state
  // poll landing after the journal still hydrates). The backlog stack under
  // the stream keeps what this window hasn't rendered, unseen first.
  const starters = lesson?.starters ?? []
  const rowsView = useMemo(() => hydrateArtifactRows(rows, lesson?.artifacts), [rows, lesson?.artifacts])
  // critique 2026-11-05 (P1): the tutor's closing ask duplicates the starter
  // chips (in-body bullets + tappable chips). Strip the trailing ask block
  // from the LAST settled assistant row's render — chips remain the one copy.
  const rowsForRender = useMemo(() => {
    const labels = starters.map(s => s.label)
    if (labels.length === 0) return rowsView
    for (let i = rowsView.length - 1; i >= 0; i--) {
      const row = rowsView[i]!
      if (row.role === 'assistant') {
        const stripped = stripDuplicateAsk(row.text, labels)
        if (stripped === row.text) return rowsView
        const next = rowsView.slice()
        next[i] = { ...row, text: stripped }
        return next
      }
      if (row.role === 'user') break // the ask belongs to THIS turn only
    }
    return rowsView
  }, [rowsView, starters])
  const inlineIds = useMemo(() => {
    const ids = new Set<string>()
    for (const row of rowsView) if (row.role === 'artifact' && row.artifactId !== undefined) ids.add(row.artifactId)
    return ids
  }, [rowsView])
  const backlog = useMemo(() => lesson !== null ? sedimentBacklog(lesson.artifacts, inlineIds, unseenArtifacts(lesson.lessonId, lesson.artifacts)) : [], [lesson, inlineIds])
  const inlineArtifactCard = (row: typeof rowsView[number], revealed = false): ReactNode => {
    if (lesson === null || row.artifactId === undefined) return null
    const artifact = lesson.artifacts.find((a: { id: string }) => a.id === row.artifactId)
    // The state feed fell behind the fold — the chip stands in until it lands.
    if (artifact === undefined) return chatRow({ ...row, role: 'tool', toolState: 'done' })
    // key: an artifact row swapping identity in place (hydration re-match,
    // lesson switch) must remount, never reconcile positionally into the
    // previous card's fold/quiz state
    return createElement('div', { className: 'lks14-inline-artifact', key: row.artifactId },
      // issue #14: quizzes wear the fold bar too (inline starts open, like
      // every feed card); folding unmounts safely — progress + hook receipt persist
      artifact.artifactType === 'quiz'
        ? createElement(FoldableQuizCard, {
          lessonId: lesson.lessonId,
          artifact: artifact as ArtifactRow,
          masteryPct: lesson.masteryPct,
          send,
        })
        // issue #8: fold bar + guess lifecycle (the pick persists; a later
        // assistant reply flips the wait line to the reveal note)
        : createElement(FoldableArtifactCard, { artifact: artifact as ArtifactRow, send, revealed }))
  }
  // E5/issue #11: the switcher rows = the CURRENT lesson's thread group
  // (upstream v0.5 节点 = 会话组) — every thread, freshest first, active marked
  // 0.23.0 course scope: the switcher reads the FOCUS lesson's owner-resolved
  // group (the course group when the course runs continuous threads)
  const threadKeyOfHere = (lessonId: string | null): string | null => {
    if (lessonId === null || data === null) return null
    for (const c of data.courses) {
      if (c.sections.some(sec => sec.lessons.some(l => l.id === lessonId))) {
        return threadOwnerKey(c.threadScope, c.courseId, lessonId)
      }
    }
    return null
  }
  const keyHere = threadKeyOfHere(lesson !== null ? lesson.lessonId : null)
  const threadPills = threadGroupPills(keyHere !== null ? data?.lessonThreads[keyHere] : undefined)
  const lastAssistant = rowsView.reduce((acc, row, i) => row.role === 'assistant' ? i : acc, -1)
  const [error, setError] = useState<string | null>(null)
  const fire = (action: Promise<void>): void => {
    action.then(() => { setError(null) }, (err: unknown) => { setError(friendlyError(err, 'action')) })
  }
  // E3: the attachment intake — one file at a time lands verbatim in the study
  // workspace (dashboard route), then the outgoing message carries the path
  // the tutor reads. Chunked base64 keeps big files off the arg-size cliff.
  const attachInputRef = useRef<HTMLInputElement | null>(null)
  const attachFile = (file: File): void => {
    void file.arrayBuffer().then(buf => {
      const bytes = new Uint8Array(buf)
      let bin = ''
      const CHUNK = 0x8000
      for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
      return uploadAttachment(file.name, btoa(bin))
    }).then(path => {
      // issue #7: land as the composer's pending chip, not an instant send —
      // the learner can keep typing, remove it, or send it merged with text
      setPendingAttach({
        name: file.name,
        path,
        image: /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(file.name),
      })
    }, () => {
      showStudyToast(tr('attach.fail'), { severity: 'error' })
    })
  }
  /** One send = draft + pending attachment merged into a single message (issue #7). */
  // issue #18: the composer grows with its content — GROW-ONLY while typing
  // (a manually resized grip or an expanded box never collapses under the
  // cursor mid-edit), capped at 40vh (beyond it the box scrolls); sending
  // resets to the default height (a fresh panel mount resets naturally).
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const growComposer = (el: HTMLTextAreaElement): void => {
    const cap = Math.round(window.innerHeight * 0.4)
    if (el.scrollHeight > el.offsetHeight && el.offsetHeight < cap) {
      el.style.height = `${Math.min(el.scrollHeight, cap)}px`
    }
  }
  const resetComposerHeight = (): void => {
    if (composerRef.current !== null) composerRef.current.style.height = ''
  }
  // every send origin resets the height — not just Enter/the button: the
  // quote popover's 提问这段 calls send() directly, and a thread switch swaps
  // the user rows too (both deserve the default height back). probe-caught:
  // the popover send used to leave a manually-grown composer tall.
  const lastUserKey = useRef<string | null>(null)
  useEffect(() => {
    // the LAST user row (a new send appends; `find` would pin the oldest and
    // never fire — probe-caught on the second pass). A switch to an EMPTY
    // thread (key → null) also resets: the grown height belonged to the old
    // thread's conversation, not the fresh one.
    let key: string | null = null
    for (const r of rows) if (r.role === 'user') key = r.key
    if (key !== lastUserKey.current && (key !== null || lastUserKey.current !== null)) resetComposerHeight()
    lastUserKey.current = key
  }, [rows])
  const submitComposer = (): void => {
    if (busy) return
    const text = draft.trim()
    if (text === '' && pendingAttach === null) return
    const attachLine = pendingAttach === null ? '' : tr('attach.sent', { name: pendingAttach.name, path: pendingAttach.path })
    setPendingAttach(null)
    send(attachLine === '' ? text : text === '' ? attachLine : `${text}\n\n${attachLine}`)
    resetComposerHeight()
  }
  const onComposerKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      // issue #7: Enter submits draft + pending attachment as one message
      if ((draft.trim() !== '' || pendingAttach !== null) && !busy) submitComposer()
    }
  }
  const proposal = data?.pendingProposals[0] ?? null
  // C8: a decided proposal keeps a read-only badge until the poll drops it —
  // the decision gets its visible closure instead of a silent disappearance.
  const [decided, setDecided] = useState<Record<string, { kind: 'accepted' | 'declined'; title: string }>>({})
  useEffect(() => {
    if (proposal === null) return
    setDecided(cur => {
      if (cur[proposal.id] === undefined) return cur
      const next = { ...cur }
      delete next[proposal.id]
      return next
    })
  }, [proposal?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const decidedBadge = proposal === null ? decidedBadgeOf(decided) : null
  return createElement('div', { className: 'lks14-col lks14-chat' },
    proposal !== null
      ? createElement('div', { className: 'lks-propbanner' },
          createElement(IconCrownFill16, { size: 14 }),
          createElement('span', { className: 'lks-propbanner-why' },
            tr('proposal.banner', { lesson: proposal.lessonTitle }), ' — ', proposal.rationale),
          createElement('button', {
            className: 'lks-btn primary',
            style: { padding: '4px 12px', fontSize: '12.5px' },
            onClick: () => { setDecided(cur => ({ ...cur, [proposal.id]: { kind: 'accepted', title: proposal.lessonTitle } })); send(tr('proposal.accept.msg', { lesson: proposal.lessonTitle })) },
          }, tr('proposal.accept')),
          createElement('button', {
            className: 'lks-btn ghost',
            style: { padding: '4px 12px', fontSize: '12.5px' },
            onClick: () => { setDecided(cur => ({ ...cur, [proposal.id]: { kind: 'declined', title: proposal.lessonTitle } })); send(tr('proposal.decline.msg', { lesson: proposal.lessonTitle })) },
          }, tr('proposal.decline')))
      : decidedBadge !== null
        ? createElement('div', { className: `lks-propbanner decided ${decidedBadge.kind}` },
            decidedBadge.kind === 'accepted' ? createElement(IconCrownFill16, { size: 14 }) : createElement(IconBookFill16, { size: 14 }),
            createElement('span', { className: 'lks-propbanner-why' },
              tr(decidedBadge.kind === 'accepted' ? 'proposal.applied' : 'proposal.rejected', { lesson: decidedBadge.title })))
        : null,
    // v0.41 提议撤销: the resident undo strip — applied proposals (newest
    // first), each revertable by the system; the tutor is red-lined away from
    // ever reverting state itself (pointing here instead).
    data !== null && data.appliedProposals.length > 0
      ? createElement('div', { className: 'lks-undostrip' },
          ...data.appliedProposals.map(ap => createElement('button', {
            key: ap.id,
            className: 'lks-undostrip-row',
            'data-tooltip': ap.kind === 'profile' ? tr('proposal.undo.profile') : tr('proposal.undo.lesson', { lesson: ap.label }),
            onClick: () => { onRevoke(ap.id, ap.kind) },
          },
            createElement(IconBookFill16, { size: 12 }),
            createElement('span', { className: 'lks-undostrip-label' }, ap.kind === 'profile' ? tr('proposal.undo.profile') : ap.label),
            createElement('span', { className: 'lks-undostrip-act' }, tr('proposal.undo'))))
        )
      : null,
    // B4: upstream has no per-column header — a thin current-lesson row instead
    // (ThreadSwitcher empty-state style); the mode pills live in the composer.
    lesson !== null || !dormant
      ? createElement('div', { className: 'lks14-lessonrow' },
        lesson !== null ? createElement('span', null, lesson.title) : createElement('span', null, tr('col.tutor')),
        // E5: the thread switcher — ONE labeled chip (0.19 owner note: a bare
        // pill strip of lesson titles read as mystery buttons); the menu lists
        // every minted thread, the current one marked, others jump on click.
        // issue #11: the group switcher — the chip always shows once the
        // lesson owns threads (the ＋新建 row inside the menu mints fresh).
        // 0.23.0: under course scope the chip shows even at ZERO threads —
        // otherwise the toggle would be unreachable before the first send
        // (the very moment the learner wants to enable it)
        threadPills.length > 0 || courseScope === 'course'
          ? createElement('div', { className: 'lks14-threadswitch' },
            createElement('button', {
              className: 'lks14-threadchip',
              'aria-expanded': String(threadsOpen),
              'data-tooltip': tr('threads.label'),
              onClick: () => { setThreadsOpen(v => !v) },
            }, threadPills.length > 0 ? tr('threads.open', { n: String(threadPills.length) }) : tr('threads.scope'), createElement('span', { className: 'lks14-threadchip-caret' }, threadsOpen ? '▾' : '▸')),
            threadsOpen
              ? createElement('div', { className: 'lks14-threadmenu', role: 'menu' },
                ...threadPills.map(p => createElement('div', {
                  key: p.id,
                  className: `lks14-threadmenu-row${p.current ? ' on' : ''}`,
                  role: 'menuitem',
                  tabIndex: 0,
                  'aria-current': p.current ? 'true' : undefined,
                  onClick: () => {
                    if (renaming !== null && renaming.id === p.id) return
                    setThreadsOpen(false)
                    setGearFor(null)
                    if (!p.current) onThreadSwitch(p.id)
                  },
                },
                  createElement('span', { className: 'lks14-threadmenu-dot', 'aria-hidden': 'true' }),
                  p.kind === 'review' ? createElement('span', { className: 'lks14-threadmenu-kind', 'aria-hidden': 'true' }, tr('threads.review.tag')) : null,
                  renaming !== null && renaming.id === p.id
                    ? createElement('input', {
                      className: 'lks14-threadmenu-rename',
                      value: renaming.value,
                      autoFocus: true,
                      'data-testid': 'thread-rename-input',
                      onChange: (e: { target: { value: string } }) => { setRenaming({ id: p.id, value: e.target.value }) },
                      onClick: (e: { stopPropagation: () => void }) => { e.stopPropagation() },
                      onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => {
                        if (e.key === 'Enter') {
                          const v = renaming.value.trim()
                          if (v !== '') onThreadRename(p.id, v)
                          setRenaming(null)
                        }
                        if (e.key === 'Escape') setRenaming(null)
                      },
                      onBlur: () => {
                        const v = renaming.value.trim()
                        if (v !== '' && v !== p.title) onThreadRename(p.id, v)
                        setRenaming(null)
                      },
                    })
                    : createElement('span', { className: 'lks14-threadmenu-title' }, p.title,
                      courseScope === 'course' && threadCoverageLabel(p.touchedLessons, data?.courses ?? []) !== ''
                        ? createElement('span', { className: 'lks14-threadmenu-cover', 'data-testid': 'thread-cover' },
                            `${tr('threads.coverage')}: ${threadCoverageLabel(p.touchedLessons, data?.courses ?? [])}`)
                        : null),
                  p.current ? createElement('span', { className: 'lks14-threadmenu-now' }, tr('threads.now')) : null,
                  // upstream: the gear appears on hover and opens the management
                  // trio (重命名/归档/删除); the delete itself asks ConfirmCard
                  createElement('button', {
                    className: 'lks14-threadmenu-gear',
                    'aria-label': tr('threads.actions'),
                    'data-tooltip': tr('threads.actions'),
                    'data-testid': `thread-gear`,
                    onClick: (e: { stopPropagation: () => void }) => { e.stopPropagation(); setGearFor(gearFor === p.id ? null : p.id) },
                  }, '⋯'),
                  gearFor === p.id
                    ? createElement('div', {
                      className: 'lks14-threadmenu-actions',
                      role: 'menu',
                      'data-testid': 'thread-actions',
                      onClick: (e: { stopPropagation: () => void }) => { e.stopPropagation() },
                    },
                      createElement('button', { onClick: () => { setGearFor(null); setRenaming({ id: p.id, value: p.title }) } }, tr('threads.rename')),
                      createElement('button', { onClick: () => { setGearFor(null); onThreadArchive(p.id) } }, tr('threads.archive')),
                      createElement('button', {
                        className: 'danger',
                        'data-testid': 'thread-delete',
                        onClick: (e: { currentTarget: HTMLElement }) => {
                          const r = e.currentTarget.getBoundingClientRect()
                          setConfirmThreadDel({ id: p.id, title: p.title, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } })
                          setGearFor(null)
                        },
                      }, tr('threads.delete')))
                    : null)),
                createElement('button', {
                  key: '__scope__',
                  className: 'lks14-threadmenu-row scope',
                  role: 'menuitemcheckbox',
                  'aria-checked': String(courseScope === 'course'),
                  'data-testid': 'thread-scope-toggle',
                  onClick: () => { onScopeToggle(courseScope === 'course' ? 'lesson' : 'course') },
                },
                  createElement('span', { className: 'lks14-threadmenu-scope-icon', 'aria-hidden': 'true' }, courseScope === 'course' ? '🔗' : '⛓'),
                  createElement('span', { className: 'lks14-threadmenu-title' }, tr('threads.scope')),
                  createElement('span', { className: `lks14-threadmenu-scope-state${courseScope === 'course' ? ' on' : ''}` },
                    courseScope === 'course' ? tr('threads.scope.on') : tr('threads.scope.off'))),
                createElement('button', {
                  key: '__new__',
                  className: 'lks14-threadmenu-row new',
                  role: 'menuitem',
                  onClick: () => { setThreadsOpen(false); onThreadNew() },
                },
                  createElement('span', { className: 'lks14-threadmenu-plus', 'aria-hidden': 'true' }, '＋'),
                  createElement('span', { className: 'lks14-threadmenu-title' }, tr('threads.new'))),
                confirmThreadDel !== null
                  ? createElement(ConfirmCard, {
                    anchor: confirmThreadDel.rect,
                    message: tr('threads.delete.confirm', { name: confirmThreadDel.title }),
                    danger: true,
                    confirmLabel: tr('threads.delete'),
                    onConfirm: () => { const id = confirmThreadDel.id; setConfirmThreadDel(null); onThreadDelete(id) },
                    onCancel: () => { setConfirmThreadDel(null) },
                  })
                  : null)
              : null)
          : null)
      : null,
    createElement('div', {
      className: 'lks14-stream',
      onScroll: onStreamScroll,
      ref: streamEl,
      'data-lks-feed': rows.length > 0 ? `rows:${String(rows.length)}` : bound ? (feedAttached ? 'attached-empty' : 'waiting') : 'no-thread',
    },
      rows.length === 0
        ? createElement('div', { className: 'lks14-emptycard' },
          createElement('div', { className: 'lks14-emptycard-title' }, dormant ? tr('tutor.dormant') : tr('tutor.empty')),
          createElement('div', { className: 'lks14-emptycard-hint' }, tr('tutor.empty.hint')),
          // the CTA renders in the DORMANT state too — send() activates the
          // dormant surface itself, so this button is the wake affordance the
          // dormant title copy promises. The old `!dormant` guard hid the one
          // control that worked, while the dormant composer is disabled — the
          // panel had NO in-panel wake path (caught 2026-11-05).
          createElement('button', {
            className: 'lks-btn primary',
            'data-testid': 'chat-start-cta',
            'data-tooltip': tr('chat.start.hint'),
            onClick: () => { send(starters[0]?.message ?? tr('prompt.start')) },
          }, tr('chat.start')))
        : rowsForRender.map((row, i) => {
          // critique 2026-11-05: failed tool rows get a one-click retry that
          // resends the turn's user message (the error branch in chatRow)
          const retry = row.role === 'tool' && row.toolState === 'error' && !dormant && !busy
            ? (): void => {
              const prompt = retryPromptOf(rowsForRender, i)
              if (prompt !== null) send(prompt)
            }
            : undefined
          const askInteractive = !dormant && (i === lastAssistant || (row.role === 'ask' && row.ask !== undefined && !row.ask.answered))
            ? {
              send,
              answerAsk: (label: string): void => {
                // cancel the parked ask first, then answer — see chatRow's
                // ask branch for why a bare queue would deadlock
                void (async () => {
                  if (busy) { stop(); await new Promise(r => { setTimeout(r, 1800) }) }
                  send(label)
                })()
              },
            }
            : undefined
          const interactive = askInteractive !== undefined
            ? { ...askInteractive, retry }
            : retry !== undefined ? { send, retry } : undefined
          return row.role === 'artifact'
            ? inlineArtifactCard(row, rowsView.slice(i + 1).some(r => r.role === 'assistant'))
            : chatRow(row,
              interactive,
              row.role === 'assistant'
                ? { playing: msgAudio?.key === row.key, index: msgAudio?.index ?? 0, total: msgAudio?.total ?? 0, tail: i === lastAssistant, onPlay: playMessage, onStop: stopMessage }
                : undefined)
        }),
      rowsForRender.length > 0 && rowsForRender[rowsForRender.length - 1]!.role === 'user' && busy
        ? createElement('div', { className: 'lks14-thinking' }, createElement('i', null), createElement('i', null), createElement('i', null))
        : null,
      // issue #18: the chat quote popover — same surface as the prose one
      // (提问这段 → composer, 加笔记 → record zone pinned to this row)
      chatQuote !== null
        ? createElement('div', {
          className: 'lks-quote-btn',
          'data-lks-quote-btn': '',
          'data-testid': 'chat-quote-btn',
          style: { left: `${chatQuote.x}px`, top: `${chatQuote.y}px` },
        },
          createElement('button', {
            onClick: () => {
              const truncated = chatQuote.text.length > 200 ? `${chatQuote.text.slice(0, 200)}…` : chatQuote.text
              send(tr('note.quote.template', { text: truncated }))
              setChatQuote(null)
              window.getSelection()?.removeAllRanges()
            },
          }, tr('note.quote.ask')),
          createElement('button', {
            onClick: () => {
              onQuoteNote(chatQuote.text, chatQuote.msgId)
              const el = streamEl.current?.querySelector<HTMLElement>(`[data-msg-id="${chatQuote.msgId}"]`)
              if (el !== null && el !== undefined) applyHighlights(el, [chatQuote.text])
              setChatQuote(null)
              window.getSelection()?.removeAllRanges()
            },
          }, tr('note.quote.save')))
        : null,
    ),
    // D4: the sediment backlog — artifacts this window hasn't rendered inline,
    // unseen first (the stream owns the live thread; this is the backlog).
    // Issue #14: the backlog starts folded — one thin line each, quiz cards
    // included (they used to render bare and stack their full review open).
    ...backlog
      .filter(a => a.artifactType === 'quiz')
      .map(a => createElement(FoldableQuizCard, {
        key: a.id,
        lessonId: lesson!.lessonId,
        artifact: a as ArtifactRow,
        masteryPct: lesson!.masteryPct,
        send,
        defaultFolded: true,
      })),
    ...backlog
      .filter(a => a.artifactType !== 'quiz')
      // issue #8: the sediment backlog starts folded — one thin line each
      .map(a => createElement(FoldableArtifactCard, { key: a.id, artifact: a as ArtifactRow, send, defaultFolded: true })),
    // B7: starters appear only after the conversation starts (upstream gates
    // them on messages>0 — the empty state carries the CTA instead).
    rows.length > 0
      ? createElement('div', { className: 'lks14-starters' },
        ...starters.map((s: { label: string; message: string }) => createElement('button', {
          key: s.label,
          className: 'lks14-starter',
          'aria-disabled': dormant || undefined,
          title: dormant ? tr('tutor.dormant') : s.message,
          onClick: () => { if (!dormant) send(s.message) },
        }, s.label)))
      : null,
    // v0.39 review sessions — the fallback strip (round open, the tutor hasn't
    // converged; three keys settle it system-side, same state path as the end
    // tool) and the outcome strip (round settled: closing record + 复习下一课).
    review !== null && review.open
      ? createElement('div', { className: 'lks14-reviewstrip', 'data-testid': 'review-fallback' },
          createElement('span', { className: 'lks14-reviewstrip-label' }, tr('review.fallback.title')),
          ...([['1', 'review.again'], ['3', 'review.fallback.soso'], ['5', 'review.mastered']] as const).map(([q, key]) =>
            createElement('button', {
              key: q,
              className: 'lks-btn ghost',
              onClick: () => { onEndReview(Number(q)) },
            }, tr(key))))
      : review !== null && review.lastQuality !== undefined
        ? createElement('div', { className: 'lks14-reviewstrip outcome', 'data-testid': 'review-outcome' },
            createElement(IconBookFill16, { size: 14 }),
            createElement('div', { className: 'lks14-reviewstrip-text' },
              createElement('div', { className: 'lks14-boundary-title' }, tr('review.outcome.title', { q: String(review.lastQuality) })),
              createElement('div', { className: 'lks14-boundary-sub' },
                tr('review.outcome.sub', { days: String(review.intervalDays ?? '?') })
                + (review.weakPoints !== undefined && review.weakPoints.length > 0 ? ` · ${tr('review.outcome.weak', { weak: review.weakPoints.join('、') })}` : ''))),
            (() => {
              const next = data?.due.find(d => d.lessonId !== review.lessonId)
              return next !== undefined
                ? createElement('button', {
                  className: 'lks-btn primary',
                  onClick: () => { onReviewNext(next.lessonId, next.lessonTitle) },
                }, tr('review.outcome.next', { lesson: next.lessonTitle }))
                : null
            })())
        : null,
    // Upstream v0.37: the progression-boundary card — 本课完成 + a single
    // affordance that POINTS at the next rail row (bot points, user drives).
    boundary !== null
      ? createElement('div', { className: 'lks14-boundary', 'data-testid': 'boundary-card' },
        createElement(IconCrownFill16, { size: 16 }),
        createElement('div', { className: 'lks14-boundary-text' },
          createElement('div', { className: 'lks14-boundary-title' }, boundary.last ? tr('boundary.course.done') : tr('boundary.done')),
          createElement('div', { className: 'lks14-boundary-sub' },
            boundary.last
              ? tr('boundary.last.sub')
              : (boundary.nextTitle !== null
                ? (courseScope === 'course' ? tr('boundary.thread.sub', { title: boundary.nextTitle }) : tr('boundary.next.sub', { title: boundary.nextTitle }))
                : ''))),
        !boundary.last && boundary.nextId !== null
          ? createElement('button', {
            className: 'lks-btn primary',
            'data-testid': 'boundary-next',
            onClick: () => {
              // 跨课时线: the thread CONTINUES — tapping sends the message and the
              // tutor opens the next lesson with study_lesson in this same line.
              // 课时档: the thread ends here — point at the next rail row only.
              if (courseScope === 'course' && !dormant) {
                send(tr('boundary.thread.send', { title: boundary.nextTitle ?? '' }))
                onDismissBoundary()
              } else {
                onPointNext(boundary.nextId!)
              }
            },
          }, courseScope === 'course' ? tr('boundary.thread.point') : tr('boundary.point'))
          : null,
        createElement('button', { className: 'lks14-boundary-x', 'aria-label': tr('boundary.dismiss'), onClick: onDismissBoundary }, '✕'))
      : null,
    createElement('div', { className: 'lks14-composer'},
      // E1: the context meter — slim bar above the composer (projection-backed
      // pct + token pair; the estimate is labeled as such).
      createElement('div', {
        className: 'lks14-composer-card',
        // E3: dropped files ride the same intake as the paperclip.
        onDragOver: (e: import('react').DragEvent<HTMLDivElement>) => { if (e.dataTransfer?.types.includes('Files') === true) e.preventDefault() },
        onDrop: (e: import('react').DragEvent<HTMLDivElement>) => {
          const file = e.dataTransfer?.files[0]
          if (file !== undefined && file !== null) { e.preventDefault(); attachFile(file) }
        },
      },
        // B4: the soul pills are the composer's first row (upstream ChatComposer).
        createElement('div', { className: 'lks14-soulrow' },
          createElement('span', { className: 'lks14-soullabel' }, tr('mode.label')),
          createElement('span', { className: 'lks14-pills' },
            ...MODES.map(mode => createElement('button', {
              key: mode.id,
              className: `lks14-pill${data?.mode === mode.id ? ' on' : ''}`,
              'aria-pressed': String(data?.mode === mode.id),
              'aria-disabled': dormant || undefined,
              title: dormant ? tr('tutor.dormant') : tr(mode.hintKey),
              onClick: () => { if (!dormant) fire(setMode(mode.id)) },
            }, mode.id === 'direct' ? createElement(IconBoltFill16, { size: 12 }) : mode.id === 'guide' ? createElement(IconGoalOutline16, { size: 12 }) : createElement(IconBookFill16, { size: 12 }), tr(mode.labelKey))))),
        // issue #7: the pending-attachment chip — thumbnail for images, name +
        // ✕ remove; nothing sends until the learner does (Enter / send button
        // merges it with the draft into ONE message)
        pendingAttach !== null
          ? createElement('div', { className: 'lks14-attachchip' },
            pendingAttach.image
              ? createElement('img', {
                className: 'lks14-attachchip-thumb',
                src: `/lookatstudy/api/attachment/${encodeURIComponent(pendingAttach.path.split('/').pop() ?? '')}`,
                alt: pendingAttach.name,
              })
              : null,
            createElement('span', { className: 'lks14-attachchip-name' }, pendingAttach.name),
            createElement('button', {
              className: 'lks14-attachchip-x',
              'aria-label': tr('attach.remove'),
              'data-tooltip': tr('attach.remove'),
              onClick: () => { setPendingAttach(null) },
            }, '✕'))
          : null,
        createElement('textarea', {
          className: 'lks14-composertext',
          'data-testid': 'composer-textarea',
          placeholder: busy ? tr('composer.busy') : tr('tutor.empty.hint'),
          value: draft,
          rows: 2,
          disabled: dormant,
          ref: composerRef,
          onChange: (e: { target: HTMLTextAreaElement }) => { setDraft(e.target.value); growComposer(e.target) },
          onKeyDown: onComposerKey,
          // E3: pasted files ride the attachment intake (text pastes pass through).
          onPaste: (e: import('react').ClipboardEvent<HTMLTextAreaElement>) => {
            const files = e.clipboardData?.files
            if (files !== undefined && files.length > 0) { e.preventDefault(); void attachFile(files[0]!) }
          },
        }),
        // E3: the paperclip — one click, any learning file ≤20MiB.
        createElement('button', {
          className: 'lks-btn-attach',
          'aria-label': tr('attach.label'),
          'data-tooltip': tr('attach.label'),
          disabled: dormant,
          onClick: () => { attachInputRef.current?.click() },
        }, createElement(IconPaperclipOutline16, { size: 14 })),
        createElement('input', {
          ref: attachInputRef,
          type: 'file',
          className: 'lks14-importfile',
          onChange: (e: { target: HTMLInputElement & { files: FileList | null } }) => {
            const file = e.target.files?.[0]
            if (file !== undefined && file !== null) void attachFile(file)
            e.target.value = ''
          },
        }),
        // E1: the context ring — the host composer's occupancy meter: a 14px
        // ring beside send, hover reads the percentage, click opens the
        // figures panel (real capacity host-resolved; the estimate flags
        // itself). Hidden until a capacity is known — a meter of nothing
        // is noise.
        contextMeter.pct !== null
          ? createElement('span', { className: 'lks14-ctxring-wrap', key: 'ctxring' },
            createElement('button', {
              className: 'lks14-ctxring',
              'data-testid': 'context-meter',
              'data-estimated': String(contextMeter.estimated),
              'aria-label': tr('meter.aria', { pct: String(contextMeter.pct) }),
              'data-tooltip': tr('meter.aria', { pct: String(contextMeter.pct) }),
              'aria-haspopup': 'dialog',
              'aria-expanded': String(ctxOpen),
              onClick: () => { setCtxOpen(v => !v) },
            },
              createElement('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': 'true' },
                createElement('circle', { className: 'track', cx: 7, cy: 7, r: 5.5 }),
                createElement('circle', {
                  className: `fill${contextMeter.pct > 80 ? ' hot' : ''}`,
                  cx: 7, cy: 7, r: 5.5,
                  strokeDasharray: `${String(2 * Math.PI * 5.5 * contextMeter.pct / 100)} ${String(2 * Math.PI * 5.5)}`,
                  transform: 'rotate(-90 7 7)',
                }))),
            ctxOpen
              ? createElement('div', { className: 'lks14-ctxpanel', role: 'dialog', 'aria-label': tr('meter.label') },
                createElement('div', { className: 'lks14-ctxpanel-head' },
                  createElement('span', { className: 'lks14-ctxpanel-pct' }, `${String(contextMeter.pct)}%`),
                  createElement('span', { className: 'lks14-ctxpanel-figs' }, `~${fmtTokens(contextMeter.used ?? 0)} / ${fmtTokens(contextMeter.window ?? 0)}`)),
                createElement('div', { className: 'lks14-ctxpanel-bar' },
                  ...ctxSegments(contextMeter.pct, contextBreakdown).map(s => createElement('i', { key: s.key, className: s.cls, style: { width: `${String(s.width)}%` } }))),
                contextBreakdown !== null
                  ? createElement('div', { className: 'lks14-ctxpanel-rows' },
                    createElement('div', { className: 'lks14-ctxpanel-row' }, createElement('span', { className: 'swatch sys', 'aria-hidden': 'true' }), tr('meter.brk.system'), createElement('b', null, `~${fmtTokens(contextBreakdown.systemTokens)}`)),
                    createElement('div', { className: 'lks14-ctxpanel-row' }, createElement('span', { className: 'swatch tools', 'aria-hidden': 'true' }), tr('meter.brk.tools'), createElement('b', null, `~${fmtTokens(contextBreakdown.toolsTokens)}`)),
                    createElement('div', { className: 'lks14-ctxpanel-row' }, createElement('span', { className: 'swatch msgs', 'aria-hidden': 'true' }), tr('meter.brk.messages'), createElement('b', null, `~${fmtTokens(contextBreakdown.messageTokens)}`)))
                  : null,
                contextMeter.estimated
                  ? createElement('div', { className: 'lks14-ctxpanel-note' }, tr('meter.estimate.note'))
                  : null)
              : null)
          : null,
        // C2: send ↔ stop (upstream's 3D pair — stop cancels the host turn).
        busy
          ? createElement('button', {
            className: 'lks-btn-send stop',
            'aria-label': tr('chat.stop'),
            'data-tooltip': tr('chat.stop'),
            onClick: stop,
          }, createElement(IconCloseFill16, { size: 14 }))
          : createElement('button', {
            className: 'lks-btn-send',
            'aria-label': tr('composer.send'),
            disabled: dormant || (draft.trim() === '' && pendingAttach === null),
            onClick: () => { submitComposer() },
          }, createElement(IconArrowUpFill16, { size: 18 })),
      ),
    // C1: the scroll-to-bottom FAB (red pulse while the tutor streams).
    showFab
      ? createElement('button', {
        className: `lks14-scrollfab${busy ? ' streaming' : ''}`,
        'aria-label': tr('scroll.bottom'),
        'data-tooltip': tr('scroll.bottom'),
        onClick: () => {
          const el = streamEl.current
          stuck.current = true
          setShowFab(false)
          if (el !== null) el.scrollTop = el.scrollHeight
        },
      }, '▾')
      : null,
    sendError !== null || error !== null
      ? createElement('div', { className: 'lks-propcard-err' }, sendError ?? error)
      : null,
    ),
  )
}

/** 右栏:the notebook — 讲解/概念图/笔记 tabs (upstream NotebookPanel arrangement). */
function NotebookPane({ data, deleteNote, send }: { data: StudyData; deleteNote: (lessonId: string, noteId: string) => Promise<void>; send: PanelSend }): ReactNode {
  const lesson = data?.lesson ?? null
  const [tab, setTab] = useState<'teach' | 'cmap' | 'notes' | 'board'>('teach')
  const [error, setError] = useState<string | null>(null)
  const [confirmNoteDel, setConfirmNoteDel] = useState<{ id: string; rect: { left: number; top: number; right: number; bottom: number } } | null>(null)
  // C6: zone collapse + auto-expand on a new note (upstream ZoneSection).
  const [zoneOverrides, setZoneOverrides] = useState<Record<string, boolean>>({})
  const zoneCounts = useRef<Record<string, number>>({})
  const [editingNote, setEditingNote] = useState<string | null>(null)
  // issue #6: bumping on note-save remounts the note rows (the key rides the
  // rev) so the edited note's fresh innerHTML meets the enhance pass again
  const [noteRev, setNoteRev] = useState(0)
  const [editDraft, setEditDraft] = useState('')
  // C6: a locate fired from the notes tab must wait for the teach prose to
  // remount before it can wrap and flash the quote.
  const [pendingLocate, setPendingLocate] = useState<string | null>(null)
  // P14: the concept-map expand modal (upstream canvas modals).
  const [cmapExpanded, setCmapExpanded] = useState(false)
  useEffect(() => {
    if (!cmapExpanded) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setCmapExpanded(false) }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [cmapExpanded])
  const [read, setRead] = useState<ReadAloudStatus | null>(null)
  const readCtl = useRef<ReadAloudController | null>(null)
  // 2026-11-11 audit: same unmount rule as ChatPane's msgReadCtl — the panel
  // can unmount (hand-back to the host) mid-reading with audio still playing.
  useEffect(() => {
    const stop = (): void => { readCtl.current?.stop(); setRead(null) }
    return registerReadStop('note', stop)
  }, [])
  const [readError, setReadError] = useState<string | null>(null)
  // 0.25.0 owner decision: 原文/译文 only (the bilingual interleave is gone);
  // per-lesson localStorage, default ORIGINAL (upstream: locale null = original)
  const [langView, setLangView] = useState<'original' | 'translation'>('original')
  useEffect(() => {
    if (lesson === null) return
    let next: 'original' | 'translation' = 'original'
    try {
      const stored = localStorage.getItem(`lks-langview:${lesson.lessonId}`)
      if (stored === 'original' || stored === 'translation') next = stored
    } catch { /* privacy modes forbid storage reads */ }
    setLangView(next)
  }, [lesson?.lessonId]) // eslint-disable-line react-hooks/exhaustive-deps
  const teachHtml = lesson === null ? ''
    : langView === 'translation' && lesson.translationHtml !== undefined ? lesson.translationHtml : lesson.html
  const { tts, addUserNote, recordReview, editNote, pinNote } = useStudy()
  const proseRef = useRef<HTMLDivElement | null>(null)
  const diagRef = useRef<HTMLDivElement | null>(null)

  const fire = (action: Promise<void>): void => {
    action.then(() => { setError(null) }, (err: unknown) => { setError(friendlyError(err, 'action')) })
  }

  // Canvas semantics (upstream): artifacts sediment into the notebook — the
  // 笔记 tab wears a badge for unseen ones, a toast announces each arrival
  // once, and opening the tab marks them seen.
  const artifacts: ArtifactRow[] = (lesson?.artifacts ?? []) as ArtifactRow[]
  const [unseenTick, setUnseenTick] = useState(0)
  // memo: unseenArtifacts reads localStorage on EVERY call — unmemoized it
  // ran a storage read + JSON.parse per render (i.e. per streaming delta).
  // The tick is IN the deps: markArtifactsSeen writes storage without
  // touching lesson/artifacts identity, so the tick is the invalidation.
  const unseen = useMemo(
    () => unseenArtifacts(lesson?.lessonId ?? '', artifacts),
    [lesson?.lessonId, artifacts, unseenTick], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const lastAnnounced = useRef<ReadonlySet<string>>(new Set())
  useEffect(() => {
    const fresh = unseen.filter(id => !lastAnnounced.current.has(id))
    if (fresh.length === 0) return
    lastAnnounced.current = new Set([...lastAnnounced.current, ...fresh])
    showStudyToast(tr('artifact.sedimented'), { severity: 'info' })
    setUnseenTick(Date.now())
  }, [unseen.join(','), lesson?.lessonId]) // eslint-disable-line react-hooks/exhaustive-deps
  const heavy = artifacts.filter(a => a.artifactType === 'compare_table' || a.artifactType === 'diagram' || a.artifactType === 'code_walkthrough')
  const latestHeavy = heavy.length > 0 ? heavy[heavy.length - 1]! : null

  // ── 画线笔记 (P2, upstream selection flow) ─────────────────────────────
  // The popover appears on pointerup / settle (never mid-drag), hides 250ms
  // after the selection clears (a tap on the button clears first — an
  // immediate hide would swallow the click).
  const [quoteBtn, setQuoteBtn] = useState<{ x: number; y: number; text: string; surrounding: string } | null>(null)
  const recordQuotes = (lesson?.notes ?? []).filter(n => n.zone === 'record' && n.quote !== null && n.quote.trim().length >= 2).map(n => n.quote!)

  const evaluateSelection = (): void => {
    const prose = proseRef.current
    const selection = window.getSelection()
    if (prose === null || selection === null || selection.rangeCount === 0) return
    const text = selection.toString().trim()
    if (text.length < 2 || text.length > 600) return
    const range = selection.getRangeAt(0)
    if (prose.contains(range.commonAncestorContainer) !== true) return
    const model = getTextModel(prose)
    const rect = range.getBoundingClientRect()
    const box = prose.getBoundingClientRect()
    const modelText = model.text
    const idx = locateInModel(model, text, undefined)?.start ?? modelText.indexOf(text)
    const surrounding = idx >= 0 ? modelText.slice(Math.max(0, idx - 30), idx + text.length + 30) : text
    // visual→layout px under the panel zoom (the paneresize discipline)
    const zoom = panelZoomOf(prose)
    setQuoteBtn({
      x: Math.min(Math.max((rect.left - box.left + rect.width / 2) / zoom, 90), Math.max(box.width / zoom - 90, 90)),
      y: (rect.top - box.top) / zoom - 38,
      text,
      surrounding,
    })
  }

  // the shared popover gesture lifecycle (see useQuotePopover) — the prose
  // engine reads only refs and setState, so a pinned closure is safe
  useQuotePopover(
    useCallback(evaluateSelection, []),
    useCallback(() => { setQuoteBtn(cur => (cur === null ? cur : null)) }, []),
  )

  // Persisted highlights: record-zone quotes anchor marks; applied after the
  // enhance pass settles (its DOM mutations change the text model). The tick
  // value itself is unread — the setter is only a post-enhance re-render kick.
  const [, setEnhanceTick] = useState(0)
  const [rateBusy, setRateBusy] = useState(false)

  // 0.25.3: read-aloud follows the DISPLAYED view — 译文 view reads the
  // translation (upstream semantics: speech reads the shown content)
  const speakText = lesson !== null && langView === 'translation' && lesson.translationSpeechText !== undefined
    ? lesson.translationSpeechText : (lesson?.speechText ?? '')
  // one split per lesson text — the karaoke effect re-read this per SENTENCE
  // tick and the readbar per render, re-segmenting the whole lesson each time
  const speakSentences = useMemo(() => speechSentencesOf(speakText), [speakText])
  const startReading = (): void => {
    if (lesson === null || speakText.trim() === '') return
    readCtl.current?.stop()
    stopOtherReads('note')
    const sentences = speakSentences
    const voice = storedTtsVoice()
    // Edge-over-dashboard engine: per-run prefetch map (prewarm fills it, speak
    // consumes it) + a currentAudio ref so pause/resume reach real playback.
    const prefetch = new Map<string, Promise<Uint8Array>>()
    let currentAudio: HTMLAudioElement | null = null
    const fetchAudio = (text: string): Promise<Uint8Array> => {
      const hit = prefetch.get(text)
      if (hit !== undefined) { prefetch.delete(text); return hit }
      return tts(text, voice)
    }
    const edgeEngine: SpeechEngine = {
      speak(text: string): Promise<void> {
        return fetchAudio(text).then(buf => new Promise<void>((resolve, reject) => {
          const blobUrl = URL.createObjectURL(new Blob([buf as BlobPart], { type: 'audio/mpeg' }))
          const audio = new Audio(blobUrl)
          currentAudio = audio
          audio.onended = () => { URL.revokeObjectURL(blobUrl); if (currentAudio === audio) currentAudio = null; resolve() }
          audio.onerror = () => { URL.revokeObjectURL(blobUrl); if (currentAudio === audio) currentAudio = null; reject(new Error('audio playback failed')) }
          void audio.play().catch(reject)
        }))
      },
      pause(): void { currentAudio?.pause() },
      resume(): void { currentAudio?.play().catch(() => { /* mid-sentence resume raced the end */ }) },
      cancel(): void { currentAudio?.pause(); currentAudio = null },
      prewarm(text: string): void {
        if (!prefetch.has(text)) prefetch.set(text, tts(text, voice))
      },
    }
    // The system-voice fallback (0.13.0 dual-track): the controller's one-way
    // ratchet switches here the moment Edge synthesis fails.
    const systemEngine: SpeechEngine = {
      speak(text: string): Promise<void> {
        return new Promise<void>((resolve, reject) => {
          const synth = window.speechSynthesis
          if (synth === undefined) { reject(new Error('system speech unavailable')); return }
          const utter = new SpeechSynthesisUtterance(text)
          utter.lang = voice.startsWith('en') ? 'en-US' : 'zh-CN'
          utter.onend = () => { resolve() }
          utter.onerror = () => { reject(new Error('system speech failed')) }
          synth.speak(utter)
        })
      },
      pause(): void { window.speechSynthesis?.pause() },
      resume(): void { window.speechSynthesis?.resume() },
      cancel(): void { window.speechSynthesis?.cancel() },
    }
    const controller = new ReadAloudController(
      sentences.map(s => speakMathInSentence(s)),
      edgeEngine,
      systemEngine,
      s => setRead(s),
    )
    readCtl.current = controller
    void controller.start().catch((err: unknown) => { setReadError(err instanceof Error ? err.message : String(err)) })
  }
  const stopReading = (): void => {
    readCtl.current?.stop()
    setRead(null)
  }

  // 0.25.3 karaoke (upstream v6+ port): the speaking sentence highlights in
  // the teach prose and its line box stays centered in the note scroller.
  // CSS Highlight API first (zero DOM mutation — the prose innerHTML is
  // React-managed), span wrap as fallback.
  useEffect(() => {
    const prose = proseRef.current
    if (prose === null) return
    if (read === null || read.state !== 'speaking' || tab !== 'teach') {
      clearReadingMark(prose)
      return
    }
    if (read.index === 0) resetReadingCursor(prose)
    const sentence = speakSentences[read.index]
    if (sentence === undefined) return
    const timer = setTimeout(() => {
      const rg = markReadingSentence(prose, sentence)
      if (rg !== null) centerReadingRangeInView(rg, prose.closest('.lks14-note') as HTMLElement | null)
    }, 30)
    return () => { clearTimeout(timer) }
  }, [read?.index, read?.state, tab, teachHtml]) // eslint-disable-line react-hooks/exhaustive-deps
  // leaving the lesson/unmount: drop the highlight entirely (the registry
  // outlives the detached DOM)
  useEffect(() => {
    if (read === null && proseRef.current !== null) clearReadingMark(proseRef.current)
  }, [lesson?.lessonId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { clearReadingHighlightRegistry() }, [])
  // switching the language view mid-read switches WHAT WOULD BE READ — stop
  // cleanly instead of playing text the learner can no longer see highlighted
  useEffect(() => {
    if (read !== null) stopReading()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [langView])

  useEffect(() => {
    if (tab !== 'cmap' || diagRef.current === null || lesson === null) return
    const el = diagRef.current
    el.textContent = ''
    const run = lesson.concepts.length === 0
      ? Promise.reject(new Error('no concepts'))
      : renderLessonConceptMap(el, lesson.title, lesson.concepts.map(c => ({ title: c.title, masteryPct: c.masteryPct })))
    run.catch((err) => {
      el.textContent = lesson.concepts.length === 0 ? tr('bb.fallback.cmap.empty') : tr('bb.fallback.cmap')
      void err
    })
  }, [tab, lesson?.lessonId, lesson?.concepts.length])

  useEffect(() => {
    if (tab !== 'teach' || proseRef.current === null || lesson === null) return
    void enhanceRendered(proseRef.current)
      .catch(() => { /* degrade */ })
      .finally(() => {
        // the highlight model must be computed post-enhance (shiki/katex/mermaid
        // mutate the DOM, changing the text model)
        if (proseRef.current !== null) applyHighlights(proseRef.current, recordQuotes)
        setEnhanceTick(Date.now())
      })
  }, [tab, teachHtml]) // eslint-disable-line react-hooks/exhaustive-deps

  // C6: fire the queued locate once the teach prose is back in the tree.
  useEffect(() => {
    if (pendingLocate === null || tab !== 'teach' || proseRef.current === null) return
    locateNoteQuote(pendingLocate, proseRef.current)
    setPendingLocate(null)
  }, [pendingLocate, tab]) // eslint-disable-line react-hooks/exhaustive-deps

  const body: ReactNode = lesson === null
    ? createElement('div', { className: 'lks14-empty' }, tr('bb.empty'), createElement('br'), tr('bb.empty.hint'))
    : createElement('div', { className: `lks14-notebody${tab === 'board' ? ' lks14-notebody-fill' : ''}` },
      createElement('div', { className: 'lks14-viewtabs' },
        createElement('button', { className: `lks14-viewtab${tab === 'teach' ? ' on' : ''}`, 'aria-pressed': String(tab === 'teach'), onClick: () => { setTab('teach') } }, createElement(IconBookOutline16, { size: 13 }), tr('viewtab.teach')),
        createElement('button', { className: `lks14-viewtab${tab === 'cmap' ? ' on' : ''}`, 'aria-pressed': String(tab === 'cmap'), 'data-tooltip': tr('viewtab.cmap.title'), onClick: () => { setTab('cmap') } }, createElement(IconGlobeOutline14, { size: 13 }), tr('viewtab.cmap')),
        createElement('button', {
          className: `lks14-viewtab${tab === 'notes' ? ' on' : ''}`,
          'aria-pressed': String(tab === 'notes'),
          onClick: () => {
            setTab('notes')
            if (lesson !== null && unseen.length > 0) {
              markArtifactsSeen(lesson.lessonId, unseen)
              setUnseenTick(Date.now())
            }
          },
        }, createElement(IconPenOutline16, { size: 13 }), tr('bb.notes'), unseen.length > 0 ? createElement('span', { className: 'lks-viewtab-badge' }, String(unseen.length)) : null),
        createElement('button', {
          className: `lks14-viewtab${tab === 'board' ? ' on' : ''}`,
          'aria-pressed': String(tab === 'board'),
          'data-tooltip': tr('bb.board.empty'),
          onClick: () => { setTab('board') },
        }, createElement(IconMaximizeOutline16, { size: 13 }), tr('viewtab.board')),
      ),
      // B5: the lesson head sits under the tab capsule (upstream ContentTab kicker).
      // critique 2026-11-05: the notes tab hid it entirely — the learner lost
      // whose-notes context. All three tabs now keep the slim head.
      createElement('div', { className: 'lks14-lessonhead' },
        createElement('h2', null, lesson.title),
        createElement('div', { className: 'lks14-meta' },
          `${lesson.courseTitle} · ${statusTitle('study', lesson.status)}`)),
      tab === 'teach'
        ? createElement('div', null,
          lesson.due ? createElement('div', { className: 'lks-ratecard', 'data-lks-rate': lesson.lessonId },
            createElement('div', { className: 'lks-ratecard-title' }, tr('review.rate.title')),
            // v0.39: the PRIMARY entry is the conversational review session
            // (upstream replaced 看讲解自评 with the review tutor); the 3-key
            // quick self-rate stays as the fast path below.
            createElement('div', { className: 'lks-ratecard-review' },
              createElement('button', {
                className: 'lks-btn primary',
                onClick: () => {
                  window.dispatchEvent(new CustomEvent('lookatstudy-review-kickoff', { detail: { lessonId: lesson.lessonId, lessonTitle: lesson.title } }))
                },
              }, tr('review.session.go'))),
            createElement('div', { className: 'lks-ratecard-opts' },
              ...([['1', 'review.again'], ['4', 'review.remembered'], ['5', 'review.mastered']] as const).map(([q, key]) =>
                createElement('button', {
                  key: q,
                  className: `lks-ratecard-opt${q === '1' ? ' again' : q === '5' ? ' best' : ''}`,
                  disabled: rateBusy,
                  onClick: () => {
                    setRateBusy(true)
                    recordReview(lesson.lessonId, Number(q) as 1 | 4 | 5)
                      .then(() => {
                        // P13: SRS 自评高光 — 记得/很熟带自评卡锚点;忘了原地柔红闪。
                        const rateEl = document.querySelector(`[data-lks-rate="${CSS.escape(lesson.lessonId)}"]`)
                        const rr = Number(q) >= 4 && rateEl !== null ? rateEl.getBoundingClientRect() : null
                        celebrate(Number(q) >= 4 ? 'correct' : 'wrong', rr !== null ? { origin: { x: rr.right - 48, y: rr.top + 24 } } : undefined)
                        showStudyToast(Number(q) >= 4 ? tr('review.done.good', { days: 1 }) : tr('review.done.again'), { severity: Number(q) >= 4 ? 'success' : 'warning' })
                        setRateBusy(false)
                      })
                      .catch((err: unknown) => {
                        setError(err instanceof Error ? err.message : String(err))
                        setRateBusy(false)
                      })
                  },
                }, tr(key)))) ,
          ) : null,
          createElement('div', { className: 'lks-readbar' },
            // 0.25.0: 原文/译文 — only when the lesson carries a paired translation
            lesson.translationHtml !== undefined
              ? createElement('div', { className: 'lks-langview', 'data-testid': 'langview' },
                (['original', 'translation'] as const).map(v => createElement('button', {
                  key: v,
                  className: langView === v ? 'on' : '',
                  'data-testid': `langview-${v}`,
                  onClick: () => {
                    setLangView(v)
                    try { localStorage.setItem(`lks-langview:${lesson.lessonId}`, v) } catch { /* privacy modes forbid writes */ }
                  },
                }, tr(`langview.${v}`))))
              : null,
            // critique 2026-11-05: the read-aloud toggle was the HEAVIEST
            // control in the header (3D ghost shadow outweighing the mode
            // toggle and the tabs above) and pause/stop were identical twin
            // text buttons. Now: one quiet icon toggle in the viewtab weight
            // class; stop demotes to a small icon-only button beside it.
            createElement('button', {
              className: 'lks-readtoggle',
              'data-testid': 'read-toggle',
              title: read !== null && read.state === 'speaking' ? tr('read.pause') : tr('read.play'),
              'aria-label': read !== null && read.state === 'speaking' ? tr('read.pause') : tr('read.play'),
              onClick: () => {
                if (read !== null && read.state === 'speaking') { readCtl.current?.pause(); return }
                if (read !== null && read.state === 'paused') { readCtl.current?.resume(); return }
                startReading()
              },
            },
              read !== null && read.state === 'speaking'
                ? createElement(IconPauseOutline16, { size: 13 })
                : createElement(IconSoundOutline16, { size: 13 }),
              createElement('span', null, read !== null && read.state === 'paused' ? tr('read.resume') : read !== null && read.state === 'speaking' ? tr('read.pause') : tr('read.play'))),
            read !== null
              ? createElement('button', {
                className: 'lks-readstop',
                'data-tooltip': tr('read.stop'),
                'aria-label': tr('read.stop'),
                onClick: stopReading,
              }, createElement(IconStopFill16, { size: 11 }))
              : null,
            read !== null && read.state !== 'idle' && lesson !== null
              ? createElement('span', { className: 'lks-readbar-cur' },
                (speakSentences[read.index] ?? '').slice(0, 80))
              : null,
            readError !== null ? createElement('span', { className: 'lks-readbar-notice' }, readError) : null,
            read !== null && read.degraded ? createElement('span', { className: 'lks-readbar-notice' }, tr('read.engine.system')) : null,
          ),
          createElement('div', { className: 'lks14-prosewrap' },
            createElement(ContentBoundary, {
              content: lesson.markdown ?? '',
              boundaryKey: `prose-${lesson.lessonId}`,
            }, createElement('div', { className: 'lks14-prose _markdown_lks', ref: proseRef, dangerouslySetInnerHTML: { __html: teachHtml } })),
            quoteBtn !== null
              ? createElement('div', {
                  className: 'lks-quote-btn',
                  'data-lks-quote-btn': '',
                  style: { left: `${quoteBtn.x}px`, top: `${quoteBtn.y}px` },
                },
                createElement('button', {
                  onClick: () => {
                    const truncated = quoteBtn.text.length > 200 ? `${quoteBtn.text.slice(0, 200)}…` : quoteBtn.text
                    send(tr('note.quote.template', { text: truncated }))
                    setQuoteBtn(null)
                    window.getSelection()?.removeAllRanges()
                  },
                }, tr('note.quote.ask')),
                createElement('button', {
                  onClick: () => {
                    if (lesson !== null) {
                      void addUserNote(lesson.lessonId, quoteBtn.text).catch((err: unknown) => { setError(err instanceof Error ? err.message : String(err)) })
                      void applyHighlights(proseRef.current!, [quoteBtn.text])
                      showStudyToast(tr('note.saved'), { severity: 'success' })
                    }
                    setQuoteBtn(null)
                    window.getSelection()?.removeAllRanges()
                  },
                }, tr('note.quote.save')))
              : null),
          latestHeavy !== null ? createElement('div', { className: 'lks-acard-stage' },
            // issue #8/#10: the teach tab's sediment starts FOLDED — the
            // lesson prose owns the first screen; one thin bar keeps the
            // latest board reachable without eating the viewport
            createElement(FoldableArtifactCard, { artifact: latestHeavy, send: () => {}, defaultFolded: true }))
            : null,
        )
        : tab === 'board'
          ? (() => {
              const heavy = artifacts.filter(a => a.artifactType === 'compare_table' || a.artifactType === 'diagram' || a.artifactType === 'code_walkthrough')
              const latest = heavy.length > 0 ? heavy[heavy.length - 1]! : null
              if (latest === null) {
                return createElement('div', { className: 'lks14-empty', style: { padding: '32px 0' } as CSSProperties }, tr('bb.board.empty'))
              }
              // P14: the board — one latest heavy artifact on the zoomable stage
              return createElement('div', { className: 'lks14-board' },
                createElement('div', { className: 'lks14-board-head' }, createElement(IconMaximizeOutline16, { size: 14 }), latest.title),
                createElement('div', { className: 'lks14-board-stage' },
                  createElement(CanvasStage, { testid: 'board-canvas-stage' },
                    createElement('div', { className: 'lks14-board-artifact' },
                      createElement(ArtifactCard, { artifact: latest, send: () => {} })))))
            })()
          : tab === 'cmap'
          ? createElement('div', { className: 'lks14-cmapwrap' },
            createElement('div', { className: 'lks14-prose', ref: diagRef }),
            createElement('button', {
              className: 'lks-acard-expand lks14-cmap-expand',
              'data-tooltip': tr('artifact.expand'),
              onClick: () => { setCmapExpanded(true) },
            }, createElement(IconMaximizeOutline16, { size: 13 })),
            cmapExpanded && lesson !== null && lesson.concepts.length > 0
              ? createElement('div', { className: 'lks-acard-modal', onClick: () => { setCmapExpanded(false) } },
                createElement('div', { className: 'lks-acard-modal-body', onClick: (e: { stopPropagation: () => void }) => { e.stopPropagation() } },
                  createElement('div', { className: 'lks-acard-modal-title' }, tr('viewtab.cmap'),
                    createElement('button', { className: 'lks-acard-expand', onClick: () => { setCmapExpanded(false) } }, createElement(IconCloseFill16, { size: 13 }))),
                  createElement(CanvasStage, { testid: 'cmap-modal-stage' },
                    createElement(CmapModalDiagram, {
                      title: lesson.title,
                      concepts: lesson.concepts.map(c => ({ title: c.title, masteryPct: c.masteryPct })),
                    }))))
              : null)
          : createElement('div', { className: 'lks14-zones' },
            (() => {
              const understand = artifacts.filter(a => a.artifactType === 'compare_table' || a.artifactType === 'diagram' || a.artifactType === 'code_walkthrough')
              if (understand.length === 0) return null
              return createElement('div', { key: 'artifacts', className: 'lks14-zone' },
                createElement('div', { className: 'lks14-zoneh' }, tr('zone.artifacts')),
                ...understand.map(a => createElement(ArtifactCard, { key: a.id, artifact: a, send: () => {} })))
            })(),
            lesson.notes.length === 0
              // critique 2026-11-05: a bare gray line was a dead end — the only
              // note-creation gesture (selecting text in 讲解) was undiscoverable
              // from this exact screen. The empty state now teaches the gesture
              // and routes to the teach tab.
              ? createElement('div', { className: 'lks14-emptycard', 'data-testid': 'notes-empty' },
                createElement('div', { className: 'lks14-emptycard-title' }, tr('bb.notes.empty.title')),
                createElement('div', { className: 'lks14-emptycard-hint' }, tr('bb.notes.empty.hint')),
                createElement('button', {
                  className: 'lks-btn primary',
                  onClick: () => { setTab('teach') },
                }, tr('bb.notes.empty.go')))
              : ZONES.filter(([zone]) => lesson.notes.some(n => n.zone === zone)).map(([zone, labelKey]) => {
                const zoneNotes = lesson.notes.filter(n => n.zone === zone)
                  .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0))
                const prevCount = zoneCounts.current[zone] ?? zoneNotes.length
                if (zoneNotes.length > prevCount && zoneOverrides[zone] !== undefined) setZoneOverrides(cur => ({ ...cur, [zone]: true }))
                zoneCounts.current[zone] = zoneNotes.length
                const open = zoneOverrides[zone] ?? true
                return createElement('div', { key: zone, className: 'lks14-zone' },
                  createElement('button', {
                    className: 'lks14-zoneh',
                    'aria-expanded': String(open),
                    onClick: () => { setZoneOverrides(cur => ({ ...cur, [zone]: !open })) },
                  },
                  tr(labelKey),
                  createElement('span', { className: 'lks14-zonecount' }, String(zoneNotes.length)),
                  createElement('span', { className: 'lks14-zonecaret' }, open ? '▾' : '▸')),
                  ...(open ? zoneNotes.map(n => createElement('div', { key: `${n.id}:${String(noteRev)}`, className: `lks-note${n.pinned ? ' pinned' : ''}` },
                    createElement('span', { className: 'lks-note-src' }, tr('note.src.' + n.source)),
                    createElement('button', {
                      className: 'lks-note-act',
                      title: n.pinned ? tr('note.unpin') : tr('note.pin'),
                      'aria-label': n.pinned ? tr('note.unpin') : tr('note.pin'),
                      onClick: () => { fire(pinNote(lesson.lessonId, n.id, !n.pinned)) },
                    }, createElement(IconPinFill16, { size: 12 })),
                    n.quote !== null
                      ? createElement('button', {
                        className: 'lks-note-act',
                      'data-tooltip': tr('note.locate'),
                      'aria-label': tr('note.locate'),
                      onClick: () => {
                        // this button lives only in the notes tab — the
                        // teach view must come up first, then the pending
                        // locate fires on mount
                        setTab('teach')
                        setPendingLocate(n.quote ?? '')
                      },
                      }, createElement(IconGoalOutline16, { size: 12 }))
                      : null,
                    createElement('button', {
                      className: 'lks-note-act',
                      'data-tooltip': tr('note.edit'),
                      'aria-label': tr('note.edit'),
                      onClick: () => { setEditingNote(n.id); setEditDraft(n.text) },
                    }, '✎'),
                    createElement('button', {
                      className: 'lks-note-del',
                      'data-tooltip': tr('note.delete'),
                      'aria-label': tr('note.delete'),
                      onClick: (e: { currentTarget: HTMLButtonElement; stopPropagation: () => void }) => {
                        e.stopPropagation()
                        const r = e.currentTarget.getBoundingClientRect()
                        setConfirmNoteDel({ id: n.id, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } })
                      },
                    }, createElement(IconTrashOutline16, { size: 12 })),
                    createElement('div', { className: 'lks-note-title' }, n.title),
                    editingNote === n.id
                      ? createElement('div', { className: 'lks-note-edit' },
                        createElement('textarea', {
                          className: 'lks14-search',
                          rows: 3,
                          value: editDraft,
                          onChange: (e: { target: { value: string } }) => { setEditDraft(e.target.value) },
                        }),
                        createElement('div', { className: 'lks-confirmcard-row' },
                          createElement('button', {
                            className: 'lks-btn ghost',
                            onClick: () => { setEditingNote(null) },
                          }, tr('confirm.cancel')),
                          createElement('button', {
                            className: 'lks-btn primary',
                            disabled: editDraft.trim() === '',
                            onClick: () => { setEditingNote(null); setNoteRev(r => r + 1); fire(editNote(lesson.lessonId, n.id, editDraft)) },
                          }, tr('note.save'))))
                      : createElement(ContentBoundary, {
                        content: n.text,
                        boundaryKey: `note-${n.id}`,
                      }, createElement('div', {
                        className: 'lks-note-text _markdown_lks',
                        // issue #6: notes render through the same pipeline as
                        // the feed (normalize → markdown → enhance pass); the
                        // ref fires on mount — zone opens, tab switches, and
                        // the edit-rev remount all re-enhance, polls don't
                        ref: (el: HTMLDivElement | null): void => {
                          if (el !== null) void enhanceRendered(el).catch(() => { /* degrade */ })
                        },
                        dangerouslySetInnerHTML: { __html: renderMarkdown(normalizeMathNotation(n.text)) },
                      })),
                    n.quote !== null ? createElement('div', { className: 'lks-note-q' }, `'${n.quote}'`) : null,
                  )) : []),
                )
              }),
            ),
      )
  return createElement('div', { className: 'lks14-col lks14-note' },
    body,
    confirmNoteDel !== null
      ? createElement(ConfirmCard, {
        anchor: confirmNoteDel.rect,
        message: tr('note.delete.confirm'),
        danger: true,
        confirmLabel: tr('note.delete'),
        onConfirm: () => { const id = confirmNoteDel.id; setConfirmNoteDel(null); if (lesson !== null) fire(deleteNote(lesson.lessonId, id)) },
        onCancel: () => { setConfirmNoteDel(null) },
      })
      : null,
    createElement('div', { className: 'lks-propcard-err' }, error),
  )
}
