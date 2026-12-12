/**
 * The panel tutor's chat stream fold: durable user/assistant events become
 * rows, tool calls ride as three-state chips and reasoning as collapsible
 * rows (C14), live text deltas accumulate per attempt.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { feedRows, feedLastSeq, feedTurnActive, type FeedEntry, type FeedWindow } from '../src/client/session-feed.ts'

function entry(event: Record<string, unknown>): FeedEntry {
  return { type: 'event', event: event as never }
}

function transient(event: Record<string, unknown>): FeedEntry {
  return { type: 'transient', event: event as never }
}

function win(entries: FeedEntry[]): FeedWindow {
  return { entries, hasMore: false }
}

test('feedRows folds user, tool chips, and assistant message events in order', () => {
  const rows = feedRows(win([
    entry({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '什么是梯度下降?' }] } }),
    entry({ type: 'tool/call', seq: 2, data: { callId: 'c1', tool: { name: 'study_view' } } }),
    entry({ type: 'assistant/message', seq: 3, data: { message: { content: [{ kind: 'text', text: '梯度下降是...' }] } } }),
  ]))
  assert.deepEqual(rows.map(r => [r.role, r.key]), [['user', 'u1'], ['tool', 'tc1'], ['assistant', 'a3']])
  assert.equal(rows[1]!.text, 'study_view')
  assert.equal(rows[1]!.toolState, 'loading')
  assert.equal(rows[2]!.text, '梯度下降是...')
})

test('tool chips settle done/error on their result; orphans and steps stay out (C14)', () => {
  const settled = feedRows(win([
    entry({ type: 'tool/call', seq: 1, data: { callId: 'c1', tool: { name: 'search' } } }),
    entry({ type: 'tool/call', seq: 2, data: { callId: 'c2', tool: { name: 'record' } } }),
    entry({ type: 'tool/result', seq: 3, data: { callId: 'c1' } }),
    entry({ type: 'tool/result', seq: 4, data: { callId: 'c2', error: { message: 'boom' } } }),
    entry({ type: 'tool/result', seq: 5, data: { callId: 'orphan' } }),
    entry({ type: 'step/end', seq: 6, data: {} }),
  ]))
  assert.deepEqual(settled.map(r => [r.key, r.toolState]), [['tc1', 'done'], ['tc2', 'error']],
    'the three-state chip settles by callId; orphan results and steps never render rows')
})

test('tool chips settle off the LIVE host result shape: callId inside data.message, isError (0.18 live catch)', () => {
  const rows = feedRows(win([
    entry({ type: 'tool/call', seq: 1, data: { turn: 1, step: 0, callId: 'live-1', name: 'study_view', arguments: '{}' } }),
    entry({ type: 'tool/result', seq: 2, data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'live-1' }, content: [{ type: 'tool-result', toolCallId: 'live-1', content: [] }] } } }),
    entry({ type: 'tool/call', seq: 3, data: { turn: 2, step: 0, callId: 'live-2', name: 'study_quiz', arguments: '{}' } }),
    entry({ type: 'tool/result', seq: 4, data: { turn: 2, step: 1, message: { source: { kind: 'tool', callId: 'live-2' }, content: [], isError: true } } }),
  ]))
  assert.deepEqual(rows.map(r => [r.key, r.text, r.toolState]),
    [['tlive-1', 'study_view', 'done'], ['tlive-2', 'study_quiz', 'error']],
    'the journal wire shape (result wraps a message with source.kind tool) settles by message.source.callId and reads isError')
})

test('reasoning blocks fold into a collapsible row ahead of the text (C14)', () => {
  const rows = feedRows(win([
    entry({ type: 'assistant/message', seq: 1, data: { message: { content: [
      { kind: 'reasoning', text: '先想清楚梯度方向' },
      { kind: 'text', text: '答案是逆梯度。' },
    ] } } }),
  ]))
  assert.deepEqual(rows.map(r => [r.role, r.text]), [['reasoning', '先想清楚梯度方向'], ['assistant', '答案是逆梯度。']])
})

test('live text-deltas accumulate into one streaming row for the latest attempt', () => {
  const rows = feedRows(win([
    entry({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '讲讲逆梯度' }] } }),
    transient({ type: 'assistant/live-chunk', seq: 2, data: { attemptId: 'att1', chunk: { type: 'text-delta', text: '逆梯度' } } }),
    transient({ type: 'assistant/live-chunk', seq: 3, data: { attemptId: 'att1', chunk: { type: 'text-delta', text: '就是梯度' } } }),
    transient({ type: 'assistant/live-chunk', seq: 4, data: { attemptId: 'att1', chunk: { type: 'text-delta', text: '下降的反向。' } } }),
  ]))
  assert.deepEqual(rows.map(r => r.role), ['user', 'streaming'])
  assert.equal(rows[1]!.text, '逆梯度就是梯度下降的反向。')
  assert.equal(rows[1]!.key, 'streaming')
})

test('a settled assistant message replaces the streaming row', () => {
  const rows = feedRows(win([
    transient({ type: 'assistant/live-chunk', seq: 1, data: { attemptId: 'att1', chunk: { type: 'text-delta', text: '正在打字' } } }),
    entry({ type: 'assistant/message', seq: 2, data: { message: { content: [{ kind: 'text', text: '完整回答' }] } } }),
  ]))
  assert.deepEqual(rows.map(r => [r.role, r.text]), [['assistant', '完整回答']], 'no stale streaming row after settlement')
})

test('feedRows tolerates undefined windows, empty entries, and non-text chunks', () => {
  assert.deepEqual(feedRows(undefined), [])
  assert.deepEqual(feedRows(win([])), [])
  const rows = feedRows(win([
    transient({ type: 'assistant/live-chunk', seq: 1, data: { attemptId: 'a', chunk: { type: 'reasoning-delta', text: 'thinking' } } }),
    transient({ type: 'assistant/live-chunk', seq: 2, data: { attemptId: 'a', chunk: { type: 'usage', tokens: 5 } } }),
  ]))
  // 0.24.0: reasoning-delta now surfaces as the LIVE thinking row (the
  // host-style disclosure — the learner watches the tutor think); the old
  // contract dropped it and showed nothing until the message settled.
  // Non-text/non-reasoning chunks (usage, block-start…) still never surface.
  assert.deepEqual(rows.map(r => [r.role, r.text, r.running === true]), [['reasoning', 'thinking', true]])
})

test('live reasoning accumulates ahead of the streaming text row and settles clean (0.24.0)', () => {
  const live = feedRows(win([
    entry({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '为什么?' }] } }),
    transient({ type: 'assistant/live-chunk', seq: 2, data: { attemptId: 'a', chunk: { type: 'reasoning-delta', text: '先想清楚' } } }),
    transient({ type: 'assistant/live-chunk', seq: 3, data: { attemptId: 'a', chunk: { type: 'reasoning-delta', text: '梯度方向' } } }),
    transient({ type: 'assistant/live-chunk', seq: 4, data: { attemptId: 'a', chunk: { type: 'text-delta', text: '答案是' } } }),
    transient({ type: 'assistant/live-chunk', seq: 5, data: { attemptId: 'a', chunk: { type: 'text-delta', text: '逆梯度' } } }),
  ]))
  assert.deepEqual(live.map(r => [r.role, r.text, r.running === true]), [
    ['user', '为什么?', false],
    ['reasoning', '先想清楚梯度方向', true],
    ['streaming', '答案是逆梯度', false],
  ], 'the live thinking row rides ahead of the streaming answer, flagged running')

  const settled = feedRows(win([
    entry({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '为什么?' }] } }),
    transient({ type: 'assistant/live-chunk', seq: 2, data: { attemptId: 'a', chunk: { type: 'reasoning-delta', text: '先想清楚梯度方向' } } }),
    transient({ type: 'assistant/live-chunk', seq: 3, data: { attemptId: 'a', chunk: { type: 'text-delta', text: '答案是逆梯度' } } }),
    entry({ type: 'assistant/message', seq: 4, data: { message: { content: [
      { kind: 'reasoning', text: '先想清楚梯度方向' },
      { kind: 'text', text: '答案是逆梯度。' },
    ] } } }),
  ]))
  assert.deepEqual(settled.map(r => [r.role, r.text, r.running === true]), [
    ['user', '为什么?', false],
    ['reasoning', '先想清楚梯度方向', false],
    ['assistant', '答案是逆梯度。', false],
  ], 'settlement collapses both live rows into the durable reasoning+answer pair')
})

test('only learner-sourced user messages render; machinery kinds never do', () => {
  // Live 0.14.0 catch: the host logs runtime-context snapshots (source.kind
  // 'plugin'), <system-reminder> injections ('agent-instructions'), and tool
  // results as user/message events — machinery, not turns. The whitelist is
  // source.kind 'user', exactly what face.prompt submits.
  const rows = feedRows(win([
    entry({ type: 'user/message', seq: 1, data: { source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' }, content: [{ type: 'text', text: 'Current runtime context. This snapshot supersedes…' }] } }),
    entry({ type: 'user/message', seq: 2, data: { source: { kind: 'agent-instructions', changes: [] }, content: [{ type: 'text', text: '<system-reminder>…' }] } }),
    entry({ type: 'user/message', seq: 3, data: { source: { kind: 'tool', callId: 'c1' }, content: [] } }),
    entry({ type: 'user/message', seq: 4, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '真正的学习者提问' }] } }),
  ]))
  assert.deepEqual(rows.map(r => [r.role, r.text]), [['user', '真正的学习者提问']])
})

test('feedTurnActive reads the turn lifecycle — the stop twin rides it, not the prompt promise (C2)', () => {
  // full turn: start -> work -> end = idle
  assert.equal(feedTurnActive(win([
    entry({ type: 'turn/start', seq: 1, data: {} }),
    entry({ type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [] } }),
    entry({ type: 'assistant/message', seq: 3, data: {} }),
    entry({ type: 'turn/end', seq: 4, data: {} }),
  ])), false)
  // mid-turn: step/end does NOT close a turn (journal-verified)
  assert.equal(feedTurnActive(win([
    entry({ type: 'turn/start', seq: 1, data: {} }),
    entry({ type: 'step/end', seq: 2, data: {} }),
    entry({ type: 'step/start', seq: 3, data: {} }),
    entry({ type: 'tool/call', seq: 4, data: { callId: 'c1', name: 'x' } }),
  ])), true)
  // truncated window: the turn/start slid out, live chunks still prove active
  assert.equal(feedTurnActive(win([
    transient({ type: 'assistant/live-chunk', seq: 1, data: { attemptId: 'a', chunk: { type: 'text-delta', text: 'x' } } }),
  ])), true)
  // nothing bound / empty window
  assert.equal(feedTurnActive(undefined), false)
  assert.equal(feedTurnActive(win([])), false)
})

test('the stop watermark disarms the host cancel wedge-open turn (C2 live catch)', () => {  const window = win([
    entry({ type: 'turn/start', seq: 1, data: {} }),
    entry({ type: 'user/message', seq: 2, data: { source: { kind: 'user' }, content: [] } }),
    entry({ type: 'assistant/attempt', seq: 3, data: {} }),
    entry({ type: 'step/end', seq: 4, data: {} }),
    // cancel: attempt + step/end journal, turn/end NEVER comes — turn reads open
  ])
  assert.equal(feedTurnActive(window), true, 'pre-stop: the fold honestly reads the open turn')
  assert.equal(feedLastSeq(window), 4)
  assert.equal(feedTurnActive(window, 4), false, 'post-stop watermark: the wedge-open turn no longer reads busy')
  // a fresh turn past the watermark re-arms
  const next = win([...window.entries,
    entry({ type: 'turn/start', seq: 5, data: {} }),
    entry({ type: 'step/start', seq: 6, data: {} }),
  ])
  assert.equal(feedTurnActive(next, 4), true)
  assert.equal(feedLastSeq(next), 6)
  assert.equal(feedTurnActive(win([]), 3), false)
  assert.equal(feedLastSeq(undefined), 0)
})

test('turnStalled: a motionless window reads as over after the stall window (issue #9)', async () => {
  const { turnStalled, TURN_STALL_MS } = await import('../src/client/session-feed.ts')
  assert.equal(TURN_STALL_MS, 240_000, 'generous by design: in-flight tool calls journal nothing for up to 180 s')
  // inactive is never stalled
  assert.equal(turnStalled(false, 10, 10, 1_000, 999_999), false)
  // first observation starts the clock — an old unpaired turn/start does not insta-clear on mount
  assert.equal(turnStalled(true, 10, 10, 0, 999_999), false)
  // fresh advancing activity
  assert.equal(turnStalled(true, 11, 10, 5_000, 6_000), false)
  // static window, inside the stall window
  assert.equal(turnStalled(true, 10, 10, 5_000, 5_000 + TURN_STALL_MS - 1), false)
  // static window, past the stall window → the composer unlocks
  assert.equal(turnStalled(true, 10, 10, 5_000, 5_000 + TURN_STALL_MS + 1), true)
  // resumed activity (seq advanced) resets
  assert.equal(turnStalled(true, 12, 10, 5_000, 5_000 + TURN_STALL_MS + 10_000), false)
})

// ——— dsh 0.2.3-a4: the conversation facet's release cuts a held window to its tail page ———

function thread(messages: number, hasMore: boolean): FeedWindow {
  const entries: FeedEntry[] = []
  for (let i = 0; i < messages; i++) entries.push(entry({ type: i % 2 === 0 ? 'user/message' : 'assistant/message', seq: i + 1, data: {} }))
  return { entries, hasMore }
}

test('feedWindowTruncated flags a cut tail, never the ordinary open window (dsh 0.2.3-a4 bufferOlder)', async () => {
  const { feedWindowMessages, feedWindowTruncated, FEED_WINDOW_MESSAGES, FEED_TAIL_MAX_MESSAGES } = await import('../src/client/session-feed.ts')
  assert.equal(FEED_WINDOW_MESSAGES, 500, 'the panel bound is the host open window (HISTORY_PAGE_OPTIONS.maxMessages)')
  // messages only — tool traffic, steps and live chunks are not the paging unit
  assert.equal(feedWindowMessages(win([
    entry({ type: 'user/message', seq: 1 }), entry({ type: 'tool/call', seq: 2 }), entry({ type: 'tool/result', seq: 3 }),
    entry({ type: 'assistant/message', seq: 4 }), entry({ type: 'step/end', seq: 5 }), transient({ type: 'assistant/live-chunk', seq: 6 }),
  ])), 2)
  assert.equal(feedWindowMessages(undefined), 0)
  // the cut: older history flagged while the window is a short tail
  assert.equal(feedWindowTruncated(thread(50, true)), true, 'a 50-message tail with buffered history is a cut')
  // the ordinary open window of a long thread: flagged history at (just under) the bound — leave it
  assert.equal(feedWindowTruncated(thread(FEED_WINDOW_MESSAGES, true)), false)
  assert.equal(feedWindowTruncated(thread(FEED_TAIL_MAX_MESSAGES, true)), false)
  // a whole short thread flags nothing
  assert.equal(feedWindowTruncated(thread(50, false)), false)
  assert.equal(feedWindowTruncated(undefined), false)
})

test('pageBackFeedWindow pages a cut tail back to the bound and knows when to stop (dsh 0.2.3-a4)', async () => {
  const { pageBackFeedWindow } = await import('../src/client/session-feed.ts')
  // a 120-message thread the host cut to its last 20 messages: each page lands 50
  let current: FeedWindow = thread(20, true)
  let calls = 0
  await pageBackFeedWindow(() => current, async () => {
    calls++
    const size = Math.min(120, current.entries.length + 50)
    current = thread(size, size < 120)
  })
  assert.equal(calls, 2, '20 → 70 → 120: two pages, then hasMore clears')
  assert.equal(current.entries.length, 120)
  // no pager (a composition without loadOlder) — nothing to ask, nothing thrown
  await assert.doesNotReject(pageBackFeedWindow(() => thread(20, true), undefined))
  // an untruncated window never pages
  calls = 0
  await pageBackFeedWindow(() => thread(50, false), async () => { calls++ })
  assert.equal(calls, 0)
  // a pager that lands nothing ends the walk instead of spinning
  calls = 0
  await pageBackFeedWindow(() => thread(20, true), async () => { calls++ })
  assert.equal(calls, 1, 'one round proves the window does not move')
  // a refused call ends the walk
  calls = 0
  await pageBackFeedWindow(() => thread(20, true), async () => { calls++; throw new Error('session/not-found') })
  assert.equal(calls, 1)
  // the round cap holds against a window that grows without ever becoming whole
  calls = 0
  let size = 20
  await pageBackFeedWindow(() => thread(size, true), async () => { calls++; size += 1 }, 5)
  assert.equal(calls, 5)
})

// ——— D4: in-stream artifact hydration + the sediment backlog ———

import { hydrateArtifactRows, sedimentBacklog, type ArtifactLike } from '../src/client/session-feed.ts'

function quizArtifact(id: string, title: string, count: number): ArtifactLike {
  return { id, artifactType: 'quiz', title, data: { questions: Array.from({ length: count }, () => ({ prompt: 'p', options: ['a', 'b'], answer: 0, explanation: 'e' })) } }
}

test('D4: a settled study_generate_quiz result keeps its rendered text and hydrates onto the matching artifact', () => {
  const rows = feedRows(win([
    entry({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '来张练习卡' }] } }),
    entry({ type: 'tool/call', seq: 2, data: { callId: 'q1', tool: { name: 'study_generate_quiz' } } }),
    entry({ type: 'tool/result', seq: 3, data: { message: { source: { kind: 'tool', callId: 'q1' }, content: [{ type: 'tool-result', toolCallId: 'q1', content: [{ type: 'text', text: 'Practice card (3 questions): 梯度下降练习' }] }] } } }),
  ]))
  assert.equal(rows[1]!.resultText, 'Practice card (3 questions): 梯度下降练习', 'the render text survives the fold (the payload join key)')
  const artifacts = [quizArtifact('quiz-aaa', '其他卡', 2), quizArtifact('quiz-bbb', '梯度下降练习', 3)]
  const hydrated = hydrateArtifactRows(rows, artifacts)
  assert.deepEqual(hydrated.map(r => r.role), ['user', 'artifact'])
  assert.equal(hydrated[1]!.artifactId, 'quiz-bbb', 'title + question count join (not the latest-of-type fallback)')
  assert.equal(hydrated[1]!.artifactType, 'quiz')
})

test('D4: hydration falls back to the latest unclaimed artifact of the type and never double-claims', () => {
  const mk = (id: string): FeedEntry[] => ([
    entry({ type: 'tool/call', seq: 1, data: { callId: id, tool: { name: 'study_pose_guess' } } }),
    entry({ type: 'tool/result', seq: 2, data: { message: { source: { kind: 'tool', callId: id }, content: [{ type: 'tool-result', toolCallId: id, content: [{ type: 'text', text: `Guess posed: prompt-${id}` }] }] } } }),
  ])
  const rows = feedRows(win([...mk('g1'), ...mk('g2')]))
  const artifacts: ArtifactLike[] = [
    { id: 'guess-1', artifactType: 'guess', title: 'guess', data: { prompt: 'other' } },
    { id: 'guess-2', artifactType: 'guess', title: 'guess', data: { prompt: 'prompt-g2' } },
  ]
  const hydrated = hydrateArtifactRows(rows, artifacts)
  assert.deepEqual(hydrated.map(r => [r.role, r.artifactId]), [['artifact', 'guess-2'], ['artifact', 'guess-1']],
    'g1 has no prompt match → latest-unclaimed fallback takes guess-2; g2 then falls to guess-1; one artifact per row')
})

test('D4: unmatched, loading, failed, and non-artifact rows keep their chip', () => {
  const rows = feedRows(win([
    entry({ type: 'tool/call', seq: 1, data: { callId: 'loading', tool: { name: 'study_generate_quiz' } } }),
    entry({ type: 'tool/call', seq: 2, data: { callId: 'failed', tool: { name: 'study_generate_quiz' } } }),
    entry({ type: 'tool/result', seq: 3, data: { message: { source: { kind: 'tool', callId: 'failed' }, content: [], isError: true } } }),
    entry({ type: 'tool/call', seq: 4, data: { callId: 'plain', tool: { name: 'study_lesson' } } }),
    entry({ type: 'tool/result', seq: 5, data: { message: { source: { kind: 'tool', callId: 'plain' }, content: [{ type: 'tool-result', toolCallId: 'plain', content: [{ type: 'text', text: 'lesson' }] }] } } }),
    entry({ type: 'tool/call', seq: 6, data: { callId: 'lagging', tool: { name: 'study_compare_table' } } }),
    entry({ type: 'tool/result', seq: 7, data: { message: { source: { kind: 'tool', callId: 'lagging' }, content: [{ type: 'tool-result', toolCallId: 'lagging', content: [{ type: 'text', text: 'Compare table: X (2 rows)' }] }] } } }),
  ]))
  const hydrated = hydrateArtifactRows(rows, []) // empty artifacts = the state poll lagging
  assert.deepEqual(hydrated.map(r => [r.role, r.toolState]),
    [['tool', 'loading'], ['tool', 'error'], ['tool', 'done'], ['tool', 'done']],
    'no artifacts → every chip stands in (hydration re-runs when the poll lands)')
  assert.equal(hydrated[1]!.resultText, undefined, 'failed results carry no render text')
  assert.equal(hydrated[2]!.resultText, 'lesson')
})

test('D4: the sediment backlog drops inline-rendered artifacts and orders unseen first (stable)', () => {
  const a1 = quizArtifact('quiz-1', '一', 2)
  const a2 = quizArtifact('quiz-2', '二', 2)
  const a3 = { id: 'cmp-1', artifactType: 'compare_table', title: '对比', data: {} } as ArtifactLike
  const backlog = sedimentBacklog([a1, a2, a3], new Set(['quiz-2']), ['cmp-1'])
  assert.deepEqual(backlog.map(a => a.id), ['cmp-1', 'quiz-1'],
    'inline quiz-2 drops out; unseen cmp-1 sorts ahead of seen quiz-1')
  assert.deepEqual(sedimentBacklog([a1], new Set(), []).map(a => a.id), ['quiz-1'])
})

// ——— D7: the import progress fold + the epub tab's path fold ———

import { importProgressOf, IMPORT_TOOLS } from '../src/client/session-feed.ts'
import { epubFolderPath } from '../src/client/panel.tsx'

test('D7: importProgressOf folds the import pipeline off the thread\'s tool chips', () => {
  const mk = (rows: Array<[string, string | undefined]>) => rows.map(([name, state], i) => ({ key: `t${i}`, role: 'tool' as const, text: name, toolState: state as never }))
  assert.deepEqual(importProgressOf([]), { fetch: { state: 'absent' }, apply: { state: 'absent' } }, 'no import rows → both absent')
  assert.deepEqual(importProgressOf(mk([['study_lesson', 'done']])), { fetch: { state: 'absent' }, apply: { state: 'absent' } }, 'non-import tools never count')
  assert.deepEqual(importProgressOf(mk([['study_import_url', 'loading']])), { fetch: { state: 'loading' }, apply: { state: 'absent' } }, 'fetch working')
  assert.deepEqual(importProgressOf(mk([['study_import_markdown', 'done']])), { fetch: { state: 'done' }, apply: { state: 'absent' } }, 'markdown import: no apply step')
  assert.deepEqual(importProgressOf(mk([['study_import_github', 'done'], ['study_apply_design', 'loading']])),
    { fetch: { state: 'done' }, apply: { state: 'loading' } }, 'design phase → apply in flight')
  assert.deepEqual(importProgressOf(mk([['study_import_github', 'error']])), { fetch: { state: 'error' }, apply: { state: 'absent' } }, 'fetch failure surfaces')
  // a retry: the LAST row for a name carries the truth
  assert.deepEqual(importProgressOf(mk([['study_import_folder', 'error'], ['study_import_folder', 'done']])),
    { fetch: { state: 'done' }, apply: { state: 'absent' } }, 'the last chip wins (retry after error)')
  for (const name of IMPORT_TOOLS) assert.equal(importProgressOf(mk([[name, 'loading']])).fetch.state, 'loading')
})

test('D7: epubFolderPath folds an .epub file path to its parent folder (the scanner imports folders)', () => {
  assert.equal(epubFolderPath('D:/books/我的电子书.epub'), 'D:/books')
  assert.equal(epubFolderPath('D:\\books\\sub\\book.epub'), 'D:/books/sub', 'windows separators normalize')
  assert.equal(epubFolderPath('D:/books'), 'D:/books', 'a folder path passes through')
  assert.equal(epubFolderPath('/book.epub'), '/book.epub', 'root-level file has no parent to fold to — passes through')
})

// ——— 0.23.1 issue 3: the import funnel's failure exit ———
// The old exit armed on the turnActive PROP having rendered true once; a turn
// that dies inside one event-window notification batch (turn/start +
// turn/end between two reads — the keyless-provider fast fail, journal
// verified: attempt → step/end → turn/end within seconds) never flipped the
// prop, the arming never happened, and the funnel spun forever. The exit is
// now a deadline on the job itself: past grace with no live turn = failed.

import { importJobDead, IMPORT_FAIL_GRACE_MS } from '../src/client/session-feed.ts'

test('issue 3: importJobDead — grace-elapsed dead jobs fail; live and young jobs hold', () => {
  const job = { startedAt: 1_000_000 }
  assert.equal(importJobDead(null, false, job.startedAt + IMPORT_FAIL_GRACE_MS + 1), false, 'no job → nothing to fail')
  assert.equal(importJobDead(job, false, job.startedAt + IMPORT_FAIL_GRACE_MS), false, 'inside the grace window queue latency is tolerated (turn/start may not have journaled yet)')
  assert.equal(importJobDead(job, false, job.startedAt + IMPORT_FAIL_GRACE_MS + 1), true, 'past grace with no live turn — the fast-fail shape that used to spin forever')
  assert.equal(importJobDead(job, true, job.startedAt + 60 * IMPORT_FAIL_GRACE_MS), false, 'a live turn holds the funnel open however long the import tools run')
})
