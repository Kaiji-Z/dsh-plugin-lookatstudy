/**
 * The interactive practice card (0.15.0 P1, upstream QuizArtifact port):
 * local judging, per-artifact progress in localStorage, the completion score,
 * and the post-quiz action set — the deterministic half of "what next after
 * answering" (never fewer than two exits; upstream post-quiz-actions.ts).
 * Pure logic + one React card; thresholds mirror state.ts (0.9 graduation /
 * 0.85 near — the client bundle cannot import the host-side state module).
 * @module dsh-plugin-lookatstudy/client/quizcard
 */

import { createElement, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { IconBoltFill16, IconBookFill16, IconCrownFill16, IconRefreshOutline16, IconStarFill16 } from './icons.tsx'
import { tr } from './locale.ts'
import { celebrate } from './celebration.ts'
import { studyStore } from './data.ts'

/** Mirror of state.ts MASTERED_THRESHOLD (graduation). */
const MASTERED = 0.9
/** Mirror of state.ts NEAR_MASTERED_THRESHOLD (proposal zone). */
const NEAR_MASTERED = 0.85

type PostQuizActionId = 'explain-wrong' | 'retry' | 'go-deeper' | 'mark-mastered' | 'next-topic'

export interface PostQuizAction {
  id: PostQuizActionId
  /** true = the action asks the tutor to test/graduate (mark-mastered only). */
  advancesMastery: boolean
}

/**
 * The exits after one finished card — never fewer than two (the anti-dead-end
 * promise). Wrong answers → patch the hole first; perfect + near-mastered →
 * offer the mastery exit; perfect + already graduated → move on.
 * Pure port of upstream getPostQuizActions.
 */
export function getPostQuizActions(score: { correct: number; total: number }, mastery: number | null): PostQuizAction[] {
  const { correct, total } = score
  const allCorrect = total > 0 && correct === total
  const hasWrong = total > 0 && correct < total
  const alreadyMastered = mastery !== null && mastery >= MASTERED
  const nearMastered = mastery !== null && mastery >= NEAR_MASTERED
  if (hasWrong) return [{ id: 'explain-wrong', advancesMastery: false }, { id: 'retry', advancesMastery: false }]
  if (allCorrect && alreadyMastered) return [{ id: 'next-topic', advancesMastery: false }, { id: 'go-deeper', advancesMastery: false }]
  if (allCorrect && nearMastered) return [{ id: 'mark-mastered', advancesMastery: true }, { id: 'go-deeper', advancesMastery: false }]
  if (allCorrect) return [{ id: 'go-deeper', advancesMastery: false }, { id: 'retry', advancesMastery: false }]
  return [{ id: 'explain-wrong', advancesMastery: false }, { id: 'retry', advancesMastery: false }]
}

/** The quiz payload shape (structural slice of the sanitized artifact data). */
export interface QuizData {
  readonly questions: ReadonlyArray<{ readonly prompt: string; readonly options: readonly string[]; readonly answer: number; readonly explanation: string }>
  readonly title?: string
  readonly warnings?: readonly string[]
}

/** Progress under localStorage: chosen option per question (-1 unanswered).
 *  `hooked` is the completion-hook receipt — the "练习卡完成" notification and
 *  the practice-graded report are durable facts about the card, so the flag
 *  lives in the same record as `done` (issue #14: a React-state-only flag
 *  resets on every remount while `done` reopens the score screen — the guard
 *  re-armed and the hook re-fired on every re-entry). */
interface QuizProgress {
  readonly answers: number[]
  readonly done: boolean
  readonly hooked: boolean
}

/** localStorage key (upstream quizProgressKey semantics: per artifact). */
export function quizProgressKey(lessonId: string, artifactId: string): string {
  return `dsh-plugin-lookatstudy:quiz:${lessonId}:${artifactId}`
}

export function loadQuizProgress(lessonId: string, artifactId: string, questionCount: number, storage?: Pick<Storage, 'getItem'>): QuizProgress {
  try {
    storage = storage ?? localStorage // the ACCESS itself throws under blocked storage — resolve inside the guard
    const raw = storage.getItem(quizProgressKey(lessonId, artifactId))
    if (raw === null) return { answers: Array<number>(questionCount).fill(-1), done: false, hooked: false }
    const parsed = JSON.parse(raw) as { answers?: unknown; done?: unknown; hooked?: unknown }
    const answers = Array.isArray(parsed.answers)
      ? parsed.answers.map(a => (typeof a === 'number' ? a : -1))
      : []
    const padded = Array<number>(questionCount).fill(-1)
    for (let i = 0; i < Math.min(answers.length, questionCount); i += 1) padded[i] = answers[i]!
    // Legacy records (pre-issue-#14) carry done without hooked — done:true was
    // only ever written by the completion effect itself, so it doubles as the
    // receipt: upgraded cards must NOT replay their notification once.
    return { answers: padded, done: parsed.done === true, hooked: parsed.hooked === true || parsed.done === true }
  } catch {
    return { answers: Array<number>(questionCount).fill(-1), done: false, hooked: false }
  }
}

export function saveQuizProgress(lessonId: string, artifactId: string, progress: QuizProgress, storage?: Pick<Storage, 'setItem'>): void {
  try {
    storage = storage ?? localStorage
    storage.setItem(quizProgressKey(lessonId, artifactId), JSON.stringify(progress))
  } catch { /* storage unavailable — progress degrades to in-memory */ }
}

/** The score over recorded answers (pure). */
export function quizScore(data: QuizData, answers: readonly number[]): { correct: number; total: number } {
  let correct = 0
  let total = 0
  data.questions.forEach((q, i) => {
    const choice = answers[i]
    if (choice === undefined || choice < 0) return
    total += 1
    if (choice === q.answer) correct += 1
  })
  return { correct, total }
}

/** The letter label for one option index (A, B, C… — unbounded, defensive). */
export function optionLabel(i: number): string {
  return i >= 0 ? String.fromCharCode(65 + (i % 26)) : '—'
}

/**
 * The wrong-question summary for the completion hook (issue #20): the tutor is
 * told to "address wrong answers" but the hook used to carry only correct/
 * total — it could not know WHICH question was missed or what was picked. The
 * summary is deliberately COMPACT and locale-neutral (Q2: B→C): the full
 * questions and options already ride the study_generate_quiz call in the same
 * thread, so the tutor correlates letters against its own card; restating
 * option text would just spend context. Null when nothing was wrong — the
 * all-correct hook keeps the legacy copy. The -1 (unanswered) arm cannot fire
 * through the hook path (allAnswered gates it) but renders defensively.
 * Pure.
 */
export function quizWrongSummary(data: QuizData, answers: readonly number[]): string | null {
  const parts: string[] = []
  data.questions.forEach((q, i) => {
    const choice = answers[i] ?? -1
    if (choice === q.answer) return
    parts.push(`Q${String(i + 1)}: ${optionLabel(choice)}→${optionLabel(q.answer)}`)
  })
  return parts.length > 0 ? parts.join('; ') : null
}

/**
 * C5 option tone under select-then-submit: before the commit the tone NEVER
 * leaks correctness (only the pick highlight); after it, the judged pair
 * (right/wrong/dim) shows. Pure.
 */
export function optionTone(chosen: number, pending: number | null, i: number, isRight: boolean): string {
  if (chosen >= 0) {
    const picked = chosen === i
    return picked ? (isRight ? ' right' : ' wrong') : isRight ? ' right dim' : ''
  }
  return pending === i ? ' picked' : ''
}

const ACTION_ICONS: Record<PostQuizActionId, (props: { size?: number }) => ReactNode> = {
  'explain-wrong': IconBookFill16,
  'retry': IconRefreshOutline16,
  'go-deeper': IconBoltFill16,
  'mark-mastered': IconCrownFill16,
  'next-topic': IconStarFill16,
}

/**
 * The card: one question at a time, click-to-answer (instant local judge +
 * explanation reveal — the cursor is explicit, so the reveal is never skipped),
 * progress persisted per artifact; the score screen is an explicit step, and
 * its completion hook goes to the tutor exactly once per card — the receipt
 * persists beside the progress (issue #14).
 */
export function QuizCard({ lessonId, artifactId, data, masteryPct, send, onFinished }: {
  lessonId: string
  artifactId: string
  data: QuizData
  masteryPct: number | null
  send: (text: string) => void
  /** Fired once when the score screen lands; carries allCorrect. */
  onFinished?: (allCorrect: boolean) => void
}): ReactNode {
  const questions = data.questions
  const [progress, setProgress] = useState<QuizProgress>(() => loadQuizProgress(lessonId, artifactId, questions.length))
  const [cursor, setCursor] = useState(0)
  const [showScore, setShowScore] = useState(false)
  const [hookSent, setHookSent] = useState(false)
  // C5: the uncommitted selection — submit reveals, never the pick itself.
  const [pending, setPending] = useState<number | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  // (Re)load when the artifact identity changes (lesson switch). A persisted
  // hooked receipt seeds hookSent — a done card re-entered (or folded/unfolded
  // through a remount) must NOT re-deliver its completion hook.
  useEffect(() => {
    const next = loadQuizProgress(lessonId, artifactId, questions.length)
    setProgress(next)
    setShowScore(next.done)
    const firstUnanswered = next.answers.findIndex(a => a < 0)
    setCursor(firstUnanswered === -1 ? questions.length - 1 : firstUnanswered)
    setHookSent(next.hooked)
    setPending(null)
  }, [lessonId, artifactId, questions.length])

  const allAnswered = progress.answers.every(a => a >= 0)
  const score = quizScore(data, progress.answers)
  const mastery = masteryPct === null ? null : masteryPct / 100

  // The completion hook: once per card lifetime, when the score screen first
  // shows with a full card — the receipt is persisted with the progress, so a
  // remount (lesson switch, fold/unfold, thread re-entry) never re-sends.
  useEffect(() => {
    if (!showScore || !allAnswered || hookSent) return
    setHookSent(true)
    onFinished?.(score.correct === score.total)
    // Upstream v0.35 anti-farming: the learner answered on a locally-judged
    // card — that is human grading; report it so the tutor-only mastery cap
    // lifts on this lesson. Fire-and-forget; failure changes nothing here.
    void studyStore.reportPracticeGraded(lessonId)
    const next = { answers: [...progress.answers], done: true, hooked: true }
    setProgress(next)
    saveQuizProgress(lessonId, artifactId, next)
    // issue #20: the hook carries the wrong-question summary — without it the
    // tutor knew "1 wrong" but not which one or what was picked, and could
    // only comment generically while the tool contract told it to address the
    // wrong answers. All-correct keeps the legacy copy.
    const wrong = quizWrongSummary(data, progress.answers)
    send(tr(wrong === null ? 'quiz.hook' : 'quiz.hook.wrong', { correct: score.correct, total: score.total, wrong: wrong ?? '' }))
  }, [showScore, allAnswered, hookSent, lessonId, artifactId, progress.answers, score.correct, score.total, send])

  const answer = (choice: number): void => {
    const next = { answers: [...progress.answers], done: progress.done, hooked: progress.hooked }
    next.answers[cursor] = choice
    setProgress(next)
    saveQuizProgress(lessonId, artifactId, next)
    // P13: 答题高光时刻 — 答对带题卡锚点(右上),答错原地柔红闪(无锚点)。
    const correct = choice === questions[cursor]!.answer
    const el = rootRef.current
    const r = correct && el !== null ? el.getBoundingClientRect() : null
    celebrate(correct ? 'correct' : 'wrong', r !== null ? { origin: { x: r.right - 48, y: r.top + 24 } } : undefined)
  }

  if (showScore && allAnswered) {
    const actions = getPostQuizActions(score, mastery)
    return createElement('div', { className: 'lks-qcard', 'data-lks-quiz': artifactId, ref: rootRef },
      createElement('div', { className: 'lks-qcard-head' },
        createElement(IconStarFill16, { size: 14 }),
        tr('quiz.score', { correct: score.correct, total: score.total })),
      createElement('div', { className: 'lks-qcard-review' },
        ...questions.map((q, i) => {
          const choice = progress.answers[i] ?? -1
          const right = choice === q.answer
          return createElement('div', { key: i, className: `lks-qcard-q review${right ? '' : ' wrong'}` },
            createElement('div', { className: 'lks-qcard-prompt' }, `${i + 1}. ${q.prompt}`),
            createElement('div', { className: 'lks-qcard-ans' },
              right ? '' : `${tr('quiz.youChose')}：${q.options[choice] ?? '—'} · `,
              `${tr('quiz.answer')}：${q.options[q.answer] ?? '—'}`),
            createElement('div', { className: 'lks-qcard-expl' }, q.explanation))
        })),
      createElement('div', { className: 'lks-qcard-actions' },
        ...actions.map(a => createElement('button', {
          key: a.id,
          className: 'lks-qcard-action',
          'data-tooltip': a.advancesMastery ? tr('quiz.action.markMastered.hint') : undefined,
          onClick: () => { send(tr(`quiz.msg.${a.id}`)) },
        }, createElement(ACTION_ICONS[a.id]!, { size: 13 }), tr(`quiz.action.${a.id}`)))),
    )
  }

  const q = questions[cursor]!
  const chosen = progress.answers[cursor] ?? -1
  const options = q.options.map((opt, i) => {
    const tone = optionTone(chosen, pending, i, i === q.answer)
    return createElement('button', {
      key: i,
      className: `lks-qcard-opt${tone}`,
      disabled: chosen >= 0,
      onClick: () => { setPending(i) },
    }, opt)
  })
  // C5: the submit row — selecting arms it, submitting commits + reveals.
  const submitRow = chosen < 0 && pending !== null
    ? createElement('div', { style: { marginTop: '6px' } },
      createElement('button', {
        className: 'lks-qcard-next',
        onClick: () => { answer(pending); setPending(null) },
      }, tr('quiz.submit')))
    : null
  const explanation = chosen < 0 ? submitRow : createElement('div', { className: 'lks-qcard-expl' },
    `${chosen === q.answer ? tr('quiz.right') : tr('quiz.wrong')} — ${q.explanation}`,
    createElement('div', { style: { marginTop: '6px' } },
      createElement('button', {
        className: 'lks-qcard-next',
        onClick: () => {
          setPending(null)
          if (cursor + 1 < questions.length) setCursor(cursor + 1)
          else setShowScore(true)
        },
      }, cursor + 1 < questions.length ? tr('quiz.next') : tr('quiz.finish'))))
  return createElement('div', { className: 'lks-qcard', 'data-lks-quiz': artifactId, ref: rootRef },
    createElement('div', { className: 'lks-qcard-head' },
      createElement(IconBookFill16, { size: 14 }),
      data.title ?? tr('quiz.card.title'),
      createElement('span', { className: 'lks-qcard-count' }, tr('quiz.progress', { cur: cursor + 1, total: questions.length }))),
    createElement('div', { className: 'lks-qcard-q' },
      createElement('div', { className: 'lks-qcard-prompt' }, q.prompt),
      createElement('div', { className: 'lks-qcard-opts' }, ...options),
      explanation,
    ),
  )
}
