/**
 * The study client's pure logic under plain node:test: the rail/tree
 * projections (statusTitle, sectionDefaultOpen, quizOptions), the shared poll
 * store's lifecycle and write actions, and the stylesheet's architecture
 * contracts (the panel takeover, the collapsed-sidebar entry row, ink
 * re-scoping). The transcript fold lives in session-feed.test.ts.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { ctxSegments, fmtTokens, quizOptions, sectionDefaultOpen, statusTitle, unwrapRemoteValue, modelCatalogGroups, resolveModelCatalogFace } from '../src/client/views.tsx'
import { studyStore, type StudyState } from '../src/client/data.ts'
import { STUDY_CSS } from '../src/client/styles.ts'

test('statusTitle explains every course-tree glyph state', () => {
  assert.match(statusTitle('exam', 'locked'), /章节测验/)
  assert.match(statusTitle('study', 'mastered'), /已毕业/)
  assert.match(statusTitle('study', 'in_progress'), /学习中/)
  assert.match(statusTitle('study', 'available'), /可开始/)
  assert.match(statusTitle('study', 'locked'), /未解锁/)
})

test('sectionDefaultOpen keeps only the frontier and focus sections expanded', () => {
  const sec = (lessons: ReadonlyArray<{ kind: string; status: string; focus?: boolean }>) =>
    sectionDefaultOpen({ lessons: lessons.map(l => ({ ...l, focus: l.focus ?? false })) })
  // All mastered + locked (a finished or far-ahead chapter) collapses.
  assert.equal(sec([
    { kind: 'study', status: 'mastered' },
    { kind: 'study', status: 'locked' },
  ]), false, 'mastered+locked collapses')
  // Any available / in-progress study lesson keeps the section open.
  assert.equal(sec([
    { kind: 'study', status: 'mastered' },
    { kind: 'study', status: 'in_progress' },
  ]), true, 'frontier stays open')
  assert.equal(sec([{ kind: 'study', status: 'available' }]), true)
  // The focus lesson pins its section open even when fully mastered.
  assert.equal(sec([{ kind: 'study', status: 'mastered', focus: true }]), true, 'focus pins open')
  // Exam nodes are gated in the UI and never force a section open.
  assert.equal(sec([
    { kind: 'study', status: 'mastered' },
    { kind: 'exam', status: 'available' },
  ]), false, 'exam does not force open')
  // Empty sections (defensive; imports drop them) collapse.
  assert.equal(sec([]), false)
})

test('quizOptions extracts the last consecutive A–D block and rejects noise', () => {
  const question = '下面哪个是正确的?\n\nA. 梯度下降\nB. 反向传播\nC. 卷积\nD. 池化'
  assert.deepEqual(quizOptions(question), [
    { letter: 'A', text: '梯度下降' },
    { letter: 'B', text: '反向传播' },
    { letter: 'C', text: '卷积' },
    { letter: 'D', text: '池化' },
  ])
  // second quiz in one reply wins (the pending question)
  assert.equal(quizOptions(`${question}\n答错了,再来:\nA. 选项一\nB. 选项二`).length, 2)
  // lone letters, non-consecutive runs, and single options do not count
  assert.deepEqual(quizOptions('A. 只有一个'), [])
  assert.deepEqual(quizOptions('B. 从B开始\nC. 不连续'), [])
  assert.deepEqual(quizOptions('普通列表:\n- A. 不是选项'), [])
  // the space after the letter punctuation is optional (live 0.14.0 tutor shape)
  assert.deepEqual(quizOptions('Q：哪种搭配？\nA.py 脚本 → jupyter notebook 01.py\nB.ipynb → python 03.ipynb'), [
    { letter: 'A', text: 'py 脚本 → jupyter notebook 01.py' },
    { letter: 'B', text: 'ipynb → python 03.ipynb' },
  ], '"A." without a space still parses (the quiz stays clickable)')
  // markdown-table options parse too (bold/code stripped from the text)
  assert.deepEqual(quizOptions([
    '| 选项 | 搭配 |',
    '| --- | --- |',
    '| **A** | `.py` 脚本 → `jupyter notebook 01.py` |',
    '| **B** | `.ipynb` 笔记本 → `python 03.ipynb` |',
  ].join('\n')), [
    { letter: 'A', text: '.py 脚本 → jupyter notebook 01.py' },
    { letter: 'B', text: '.ipynb 笔记本 → python 03.ipynb' },
  ], 'the tutor drifting into a table still yields clickable options')
})

/** Minimal server payload the poll path accepts. */
function statePayload(mode: StudyState['mode']): StudyState {
  return {
    mode,
    active: true,
    tts: { endpoint: '', lastEngine: null, lastExternalError: null },
    courses: [],
    focusLessonId: null,
    lesson: null,
    dueCount: 0,
    due: [],
    pendingProposals: [],
    appliedProposals: [],
    activeReview: null,
    memory: { global: null, lesson: null, pattern: null },
    lessonSessions: {},
    lessonThreads: {},
    progress: { totalXp: 0, level: 1, levelPct: 0, todayXp: 0, dailyGoal: 30, streak: 0, longestStreak: 0, freezeCount: 0 },
    statePath: 'C:/state.json',
    version: 'test',
    model: null,
    profile: null,
    pendingProfileProposals: [],
  }
}

test('the shared store polls once per cycle and posts write actions to the host routes', async () => {
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; method: string; body: string | null }> = []
  let polls = 0
  let currentMode: StudyState['mode'] = 'guide'
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: string }) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ?? null })
    if ((init?.method ?? 'GET') === 'GET') {
      polls += 1
      return new Response(JSON.stringify(statePayload(currentMode)), { status: 200 })
    }
    currentMode = (JSON.parse(init?.body ?? '{}') as { mode?: StudyState['mode'] }).mode ?? currentMode
    return new Response(JSON.stringify({ ok: true, mode: currentMode }), { status: 200 })
  }) as typeof fetch
  const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 5) })
  let unsubscribe: (() => void) | undefined
  try {
    let pushes = 0
    unsubscribe = studyStore.subscribe(() => { pushes += 1 })
    assert.equal(polls, 1, 'first subscription fires one immediate poll')
    await settle()
    assert.equal(studyStore.getSnapshot()?.mode, 'guide')

    await studyStore.setMode('practice')
    await settle()
    assert.deepEqual(
      calls.find(c => c.method === 'POST'),
      { url: '/lookatstudy/api/mode', method: 'POST', body: JSON.stringify({ mode: 'practice' }) },
      'mode switch posts to the host route',
    )
    assert.equal(studyStore.getSnapshot()?.mode, 'practice', 'refresh after write adopts the new snapshot')
    assert.ok(pushes >= 2, 'subscribers were notified across poll cycles')
    unsubscribe()
    unsubscribe = undefined
    const callsAfterUnsubscribe = calls.length
    await new Promise(resolve => { setTimeout(resolve, 20) })
    assert.equal(calls.length, callsAfterUnsubscribe, 'unsubscribing the last listener stops the poller')
  } finally {
    unsubscribe?.()
    globalThis.fetch = originalFetch
  }
})

test('the stylesheet carries the panel takeover contract (hide-siblings, entry row, ink re-scoping)', () => {
  // The 0.14.0 architecture: a sidebar-entry panel takes over the center
  // column via the stardeck doctrine — the shell view is invisible until the
  // <html> active attribute flips, and the host conversation column's own
  // children hide behind !important so React never fights the takeover.
  assert.match(STUDY_CSS, /html\[data-dsh-lookatstudy-active\] \.lks14-shell-view\{display:flex/,
    'the panel shows only under the html active attribute')
  assert.match(STUDY_CSS, /\[data-pane='conversation'\] > :not\(\[data-dsh-lookatstudy-view\]\)[^{}]*\{display:none !important\}/,
    'host conversation children hide behind the takeover')
  assert.match(STUDY_CSS, /\[class\*='_collapsed'\] \.lks14-sidebar-label\{display:none\}/,
    'the collapsed icon rail keeps just the entry glyph')
  assert.match(STUDY_CSS, /\.lks-root,\.lks-tv,\.lks14\{--lks-warn-ink/,
    'state inks cover the toolview cards (no .lks-root ancestor in the host conversation) and the panel family')
  assert.match(STUDY_CSS, /\.lks14-composer\{[^}]*border-top/,
    'the chat pane owns its composer — the host composer is never involved')
})

test('the upstream v0.28 skin is layered over the panel foundation (P9a)', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // token ladder — verbatim upstream values, scoped to the panel root only
  assert.match(UPSTREAM_CSS, /\.lks-ui\{[^}]*--brand:#58CC01/, 'Duolingo brand green heads the token block')
  assert.match(UPSTREAM_CSS, /--surface-rail:#08090B/, 'the surface ladder starts at the rail black')
  assert.match(UPSTREAM_CSS, /--surface-1:#111114/, 'the chat column sits on surface-1')
  assert.match(UPSTREAM_CSS, /font-family:'DIN Round'/, 'the round display font is declared first')
  // component signatures
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-btn\.primary\{[^}]*box-shadow:0 4px 0 0 var\(--brand-dark\)/, 'primary buttons are 3D push-downs')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-appheader::before\{[^}]*backdrop-filter/, 'the app header floats on blur')
  assert.match(UPSTREAM_CSS, /@keyframes lks-typing-dot/, 'the thinking row uses upstream typing dots')
  // the course rail as a list (2026-09-08 owner pivot — the balloon/physics
  // map is a deliberate deviation; the rail rides the same row language)
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-lessorow\.selected\{[^}]*border-left-color:var\(--brand\)/, 'the focused row is brand-edged')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-lessorow\[aria-disabled='true'\]\{cursor:not-allowed/, 'locked rows keep the aria-disabled contract (focusable, tooltip explains why)')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-lessorow\.st-mastered \.lks-lessorow-glyph svg\{animation:lks-crown-sparkle/, 'the mastered crown still sparkles on its row')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-railsec-head\{/, 'section heads are quiet list toggles')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-lessorow-bar i\{[^}]*transition:transform \.3s var\(--ease-out-expo\)/, 'mastery bars ease on the skin curve')
  // P10a (A-track): island zeroing — the highest-traffic un-skinned surfaces
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-opt\{[^}]*background:rgb\(var\(--ink-rgb\)\/0\.05\)/, 'in-chat quiz options are dark neutral pills')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-starter\{[^}]*border:1px solid var\(--border-faint\)/, 'starter chips ride the dark border scale')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-quote-btn\{[^}]*box-shadow:0 4px 12px -2px/, 'the selection popover is a surface-0 card with shadow-pop')
  assert.match(UPSTREAM_CSS, /\.lks-ui ::-webkit-scrollbar-thumb\{[^}]*background:var\(--border\)/, 'scrollbars inside the panel are dark, not host-light')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-prose a,\.lks-ui \.lks-note-text a\{[^}]*rgb\(var\(--accent-rgb\)\)/, 'prose links are accent, not UA blue')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-prose img\{[^}]*max-width:100%/, 'teach prose images clamp to the column (0.23.1 — remote markdown art overflowed the notebook)')
  // 0.24.0: the host-style thinking disclosure (ReasoningRow port) — sweep
  // animation while running, tertiary summary line, quiet expanded body
  assert.match(UPSTREAM_CSS, /@keyframes lks-reasoning-sweep/, 'the running thinking row carries the host sweep animation')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-reasoning\[data-state='running'\]/, 'the thinking row states its running variant')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-reasoning\.open \.lks14-reasoning-body/, 'the expanded thinking body reads the tertiary tier')
  // 0.24.0: the teach-tab 原文/对照/译文 segmented control
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-langview/, 'the language-view segmented control is skinned')
  assert.match(UPSTREAM_CSS, /@keyframes lks-crown-sparkle/, 'the mastered crown sparkles (upstream 1.6s)')
  assert.match(UPSTREAM_CSS, /@keyframes lks-answer-wrong/, 'wrong answers shake (upstream 320ms)')
  assert.match(UPSTREAM_CSS, /--cm-c0-fill:#1C3352/, 'the concept-map palette tokens ride the panel scope')
  assert.match(UPSTREAM_CSS, /--brand-light-rgb:126 217 87/, 'rgb-channel companions complete the token block')
  // the structural wrappers the skin rides on live in the base stylesheet
  assert.match(STUDY_CSS, /\.lks14-righthalf\{flex:1;min-width:0;display:flex;flex-direction:column/, 'the right half is a column under the app header')
  assert.match(STUDY_CSS, /\.lks14-body\[data-pane='rail'\] \.lks14-righthalf\{display:none\}/, 'narrow rail mode hides the whole right half')
})

test('the light token block survives the CSS comment parse (P18 live regression)', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // a stray fragment outside a comment merges into the next rule's prelude and
  // silently DROPS it — this killed the whole light theme once (2026-09-08,
  // caught by the critique run: light hosts got a dark panel with light-only
  // shiki/scrollbar fragments applied on top)
  const stripped = UPSTREAM_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(stripped, /\.lks-ui\[data-lks-theme='light'\]\{\s*--surface-rail:#F1F2F4/, 'the light token ladder opens as a live rule once comments are stripped')
  assert.match(stripped, /\.lks-ui\[data-lks-theme='light'\] \.lks14-railhead\{/, 'the light chrome sweep rides a live rule too')
  assert.equal((UPSTREAM_CSS.match(/\/\*/g) ?? []).length, (UPSTREAM_CSS.match(/\*\//g) ?? []).length, 'comment delimiters stay balanced')
})

test('the audit gate script exists with an exit-code contract', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../scripts/audit-ui.mjs', import.meta.url), 'utf8')
  assert.match(src, /suspectCount === 0 && follows \? 0 : 1/, 'exit 0 iff zero suspects AND the panel followed the host theme (P16 dual-theme gate)')
  assert.match(src, /borderStyle !== 'none'/, 'border flags skip border-style:none false positives')
  assert.match(src, /sat\(/, 'saturated brand hues are exempt by design')
})

test('the B-track skeleton: floating rail chrome, swapped widths, de-carded assistant (P10b)', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // the rail frame: floating topbar over sliding panes, sky on the rail itself
  // (v0.29 pane-resize: the 300px default now rides the var fallback — drag
  // commits publish --lks-rail-w on the body; unset = the pinned default)
  assert.match(STUDY_CSS, /\.lks14-rail\{flex:0 0 var\(--lks-rail-w,300px\)/, 'the rail is upstream 300px (var fallback) with its own panes')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-railtop\{position:absolute/, 'the tab capsule + title card float over the scrolling map')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-railtrack\{[^}]*width:200%/, 'map/import panes slide horizontally')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-railscroll\{[^}]*padding:112px/, 'the scroller reserves the single-card chrome (0.19: 196 -> 112px)')
  assert.doesNotMatch(STUDY_CSS, /\.lks14-colhead\{/, 'the 课程/导师/黑板 column header rows are gone (upstream has none)')
  // B3: the width logic swap (v0.29 pane-resize: clamp rides the var fallback).
  // Budgeted since 2026-11-26: the clamp is capped at (row − 446) so the
  // notebook keeps its 440 BEFORE the chat gets its 480, and the floor drops
  // to the hard 320 only when the notebook must give way — the unbudgeted
  // clamp + the notebook's hard 440 floor summed past the container in the
  // 960–1232px band and pushed the notebook off-screen.
  assert.match(STUDY_CSS, /\.lks14-chat\{flex:0 0 auto;width:var\(--lks-chat-w,clamp\(320px,min\(clamp\(480px,45%,800px\),calc\(100% - 446px\)\),800px\)\)/, 'chat is the clamp column (row-relative %, fixed, never squeezed) — capped at what leaves the notebook its 440 plus the pane handle')
  assert.match(STUDY_CSS, /\.lks14-note\{flex:1 1 auto;min-width:0;padding:0;overflow-y:auto\}/, 'the notebook takes the remaining width with NO hard floor — a min-width is the one thing flex cannot honor, and it is what pushed the column off-screen')
  // …and the numbers are pane-resize.ts's: tests/pane-resize.test.ts pins the two sources together
  // B6: assistant prose is cardless
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-msg-assistant\{background:none/, 'assistant text is full-width prose, not a bubble card')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-msg-user\{align-self:flex-end;max-width:85%\}/, 'user bubbles right-align at 85%')
  // B5: the reading column — 0.25.3 owner directive retired the centered
  // 960px cap; the notebook fills the whole right column
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-notebody\{margin:0;width:100%/, 'notebook content fills the column width (owner 0.25.3)')
})

test('the phone form (2026-11-26): notebook floor, header compaction, touch sizes, starter chips and 16px fields stay scoped', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // a top-level block's body: from its opening brace to the first line that is only a closing brace
  const block = (css: string, head: string): string => {
    const m = new RegExp(`${head.replace(/[(){}[\]/.]/g, '\\$&')}\\{([\\s\\S]*?)\\n\\}`).exec(css)
    return m === null ? '' : m[1]!
  }
  const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1
  // the sheet with every coarse-pointer block stripped: what a mouse sees
  const fineOf = (css: string): string => css.replace(/@media \(pointer: coarse\)\{[\s\S]*?\n\}/g, '')

  // F2 — the narrow-mode pane IS the column (the phone-form fix: on a
  // 390–430px viewport any floor clipped 10–50px off every line's right end)
  const narrow = block(STUDY_CSS, '@container (max-width: 960px)')
  assert.match(narrow, /\.lks14-note\{flex:1 1 auto;min-height:0;min-width:0\}/, 'the narrow notebook pane IS the column, not a 440px minimum')
  assert.doesNotMatch(STUDY_CSS, /\.lks14-note\{[^}]*min-width:[1-9]/, 'no notebook rule anywhere carries a hard min-width (2026-11-26: the desktop floor is gone too — see the three-column fit test)')

  // F3 — the header compaction rides its own narrow container block, placed
  // after the header's base rule (equal specificity — the later rule wins)
  const compact = block(UPSTREAM_CSS, '@container (max-width: 520px)')
  assert.match(compact, /\.lks-ui \.lks14-appheader\{gap:8px\}/, 'the header gaps tighten')
  assert.match(compact, /\.lks-ui \.lks-hdr-xpbar,\.lks-ui \.lks-hdr-zoom-val\{display:none\}/, 'the XP track and the zoom percentage give their width back to the title')
  // …and the model chip caps (2026-12-12): its label is the thread's REAL model
  // name once the first-open read lands — live at 390px the chip measured 106 /
  // 127 / 150px (glm-5.3-flash / DeepSeek-V4-Pro / the base cap) and the elastic
  // title fell to 74 / 53 / 30px, under the 60px floor. The budget here is the
  // measured one: 102px of title at the 78px placeholder chip, so every pixel
  // the chip gains past 78px comes off the title —
  //   title = 102 − (cap − 78) ≥ 60  ⟹  cap ≤ 120;  112 leaves 68px.
  assert.match(compact, /\.lks-ui \.lks-modelface-chip\{max-width:(\d+)px\}/, 'the model chip caps inside the compact header')
  const chipCap = Number(/\.lks-ui \.lks-modelface-chip\{max-width:(\d+)px\}/.exec(compact)?.[1])
  assert.ok(chipCap <= 120, `the cap keeps the 390px title at or above the 60px floor (cap ${String(chipCap)}px)`)
  assert.ok(chipCap >= 106, `the cap still holds the common short name whole — glm-5.3-flash measures 106px under a finger (cap ${String(chipCap)}px)`)
  assert.ok(UPSTREAM_CSS.indexOf('.lks-ui .lks-modelface-chip{display:flex') > 0 && UPSTREAM_CSS.indexOf('@container (max-width: 520px)') > UPSTREAM_CSS.indexOf('.lks-ui .lks-modelface-chip{display:flex'), 'the cap follows the chip base rule (equal specificity — the later rule wins)')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-modelface-chip\{[^}]*overflow:hidden;text-overflow:ellipsis/, 'the capped label ellipsizes instead of clipping a half glyph')
  assert.ok(!compact.includes('lks-hdr-title'), 'the title is never hidden — it is the elastic item that receives the room')
  // …and ONLY inside that block: a wide column keeps the full header chrome
  assert.equal(count(UPSTREAM_CSS, '.lks-hdr-zoom-val{display:none}'), count(compact, '.lks-hdr-zoom-val{display:none}'), 'the zoom percentage is hidden in the compact header and nowhere else')
  assert.ok(UPSTREAM_CSS.indexOf('@container (max-width: 520px)') > UPSTREAM_CSS.indexOf('.lks-ui .lks14-appheader{position:relative'), 'the compaction follows the header base rule')

  // F6 — touch sizes under coarse pointers only
  const coarseBlocks = [...UPSTREAM_CSS.matchAll(/@media \(pointer: coarse\)\{([\s\S]*?)\n\}/g)].map(m => m[1]!)
  assert.ok(coarseBlocks.length >= 2, 'a touch block and an entry-field block')
  const touch = coarseBlocks.find(b => b.includes('.lks-ui button{')) ?? ''
  assert.match(touch, /\.lks-ui button\{min-width:24px;min-height:24px\}/, "WCAG 2.2's 24×24 target floor covers every button in the panel")
  for (const rule of [
    '.lks-ui .lks14-switch-btn{min-height:36px', '.lks-ui .lks-btn{min-height:36px}',
    '.lks-ui .lks-btn-send{width:44px;height:44px}', '.lks-ui .lks-btn-attach{width:40px;height:40px}',
    '.lks-ui .lks14-ctxring{width:36px;height:36px}', '.lks-ui .lks14-msgaction{width:36px;height:36px',
    '.lks-ui .lks14-pill{min-height:32px', '.lks-ui .lks-hdr-zoom-btn{min-width:36px;min-height:32px',
    '.lks-ui .lks14-starter{min-height:32px}', // a one-line starter chip is ~25px tall
    '.lks-ui .lks14-viewtab,.lks-ui .lks-railtab{min-height:36px}',
    '.lks-ui .lks14-railscroll{padding-top:140px}', // the floating rail chrome grew: so does its reservation
    '.lks-ui .lks14-composertext{resize:none}', // the manual resize grip is a mouse affordance
  ]) assert.ok(touch.includes(rule), `touch rule missing: ${rule}`)

  // the starter row scrolls instead of squeezing (styles.ts: nowrap +
  // overflow-x:auto): without flex:none the chips shrank and their labels
  // broke mid-word at phone width. Unconditional — it is the column's width
  // that squeezes, not the pointer — and it must survive a fine-pointer strip.
  assert.ok(UPSTREAM_CSS.includes('\n.lks-ui .lks14-starter{flex:none}'), 'starter chips keep their natural width at the top level of the sheet')
  assert.ok(fineOf(UPSTREAM_CSS).includes('.lks-ui .lks14-starter{flex:none}'), '…on mouse-driven narrow windows too')

  // F5 — 16px entry fields (iOS Safari focus zoom) under coarse pointers only.
  // :is() is load-bearing — a selector list is scored per matching arm, and a
  // bare `.lks-ui textarea` arm (0,1,1) loses to the skin's
  // `.lks-ui .lks14-composertext` (0,2,0); the live probe caught the composer
  // at 14px under a rule that merely "existed".
  const fields = coarseBlocks.find(b => b.includes('font-size:16px')) ?? ''
  assert.match(fields, /\.lks-ui :is\(input:not\(\[type='file'\]\):not\(\[type='checkbox'\]\):not\(\[type='radio'\]\),textarea\),\.lks-root \.lks-set-input\{font-size:16px\}/, 'every text field steps to the 16px touch size — scored as one :is() so no arm can lose to a skinned field class; the settings page (a .lks-root host surface) included')
  assert.ok(!fields.includes('select'), 'a select opens a picker wheel and never zooms — it keeps its density')
  assert.ok(!/\.(lks-ui|lks-root) (input|textarea)[,{]/.test(fields), 'no bare element arm: an un-wrapped textarea/input arm would score below the skinned field classes')

  // scope pins — nothing touch-sized leaks to fine pointers: a mouse keeps the desktop density
  const fine = fineOf(UPSTREAM_CSS)
  for (const leak of ['.lks-ui button{min-width:24px', 'width:44px;height:44px', 'padding-top:140px', 'min-width:36px;min-height:32px', '.lks14-starter{min-height:32px}', 'resize:none']) {
    assert.ok(!fine.includes(leak), `touch rule leaked outside the coarse block: ${leak}`)
  }
  // order pins — each coarse override follows the base rule it beats at equal specificity
  assert.ok(UPSTREAM_CSS.indexOf('.lks-ui .lks14-msgaction{width:36px') > UPSTREAM_CSS.indexOf('.lks-ui .lks14-msgaction{display:inline-flex'), 'the 36px speak action follows the 28px anatomy')
  assert.ok(UPSTREAM_CSS.indexOf('.lks-ui .lks14-railscroll{padding-top:140px}') > UPSTREAM_CSS.indexOf('.lks-ui .lks14-railscroll{height:100%'), 'the 140px reservation follows the 112px one')
  assert.ok(UPSTREAM_CSS.indexOf('.lks-ui .lks14-composertext{resize:none}') > UPSTREAM_CSS.indexOf('.lks-ui .lks14-composertext{resize:vertical'), 'the touch no-grip rule follows the vertical-grip rule')
})

test('three-column fit (2026-11-26): the zoomed root is the query container, the switch floor is derived, view-tab labels never break', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  const { CHAT_HARD_FLOOR, HANDLE_W, NOTE_MIN, RAIL_DEFAULT, defaultChatWidth } = await import('../src/client/pane-resize.ts')
  // the container: a size container is measured in its OWN px, and the panel
  // root carries the E7 font zoom — so every @container below speaks layout
  // px and each breakpoint follows the zoom the way the px-fixed columns do.
  // On the host-side view (outside the zoom) they read VISUAL px: at zoom 1.1
  // a 1000px column held 909px of layout and no breakpoint moved (measured
  // live — 19 of 48 width×sidebar×zoom combinations clipped the notebook).
  assert.match(STUDY_CSS, /\.lks14\{[^}]*container-type:inline-size/, 'the panel root is the query container')
  assert.doesNotMatch(STUDY_CSS, /\[data-dsh-lookatstudy-view\]\{container-type/, 'the host-side view no longer is — it sits outside the zoom root')
  // the switch floor is DERIVED, not magic: one layout px above it the chat
  // sits on its hard floor and the notebook still holds four one-line view
  // tabs (~320). The old 900 floor left the notebook 269px there. (The row
  // is container − rail − the RAIL's handle; the chat's own handle is inside.)
  const bp = /@container \(max-width: (\d+)px\)\{\n  \.lks14-switch\{display:flex\}/.exec(STUDY_CSS)
  assert.ok(bp !== null, 'the narrow switch block')
  const rowOf = (container: number): number => container - RAIL_DEFAULT - HANDLE_W
  const rowW = rowOf(Number(bp![1]) + 1)
  assert.equal(defaultChatWidth(rowW), CHAT_HARD_FLOOR, 'at the floor the chat sits on its hard floor')
  const note = rowW - HANDLE_W - defaultChatWidth(rowW)
  assert.ok(note >= 320 && note <= 360, `the notebook gets ${String(Math.round(note))}px just above the floor — room for its tabs`)
  // …and the 900 floor would NOT have cleared it: the derivation has teeth
  const at900 = rowOf(901) - HANDLE_W - defaultChatWidth(rowOf(901))
  assert.ok(at900 < 320, `at the old 900 floor the notebook would get ${String(Math.round(at900))}px`)
  // the reservation baked into the chat default is the notebook minimum plus the pane's own handle
  assert.match(STUDY_CSS, new RegExp(`calc\\(100% - ${String(NOTE_MIN + HANDLE_W)}px\\)`), 'NOTE_MIN + HANDLE_W')
  // view tabs: a CJK label may break between any two characters, so the
  // evenly divided tabs (flex:1 1 0, upstream verbatim) read 概/念/图 once the
  // notebook runs under 440 — labels are nowrap, and a row that cannot hold
  // four whole tabs wraps TABS, never words
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-viewtab\{white-space:nowrap\}/, 'a view-tab label never breaks')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-viewtabs\{flex-wrap:wrap\}/, 'the tab row wraps whole tabs')
  assert.ok(UPSTREAM_CSS.indexOf('.lks-ui .lks14-viewtab{white-space:nowrap}') > UPSTREAM_CSS.indexOf('.lks-ui .lks14-viewtab{display:inline-flex'), 'the nowrap follows the evenly-divided rule (equal specificity — the later rule wins)')
})

test('friendlyError maps raw host errors to locale lines; the raw text stays console-only (0.19)', async () => {
  const { friendlyError } = await import('../src/client/views.tsx')
  const raw = new Error('prompt rejected: E_BUSY: the host is thinking')
  const send = friendlyError(raw, 'send')
  assert.ok(!send.includes('prompt rejected') && !send.includes('E_BUSY'), 'no raw internals in the DOM text')
  const action = friendlyError(raw, 'action')
  assert.notEqual(send, action, 'send vs action carry distinct lines')
})

test('humanizeSectionTitle strips episode slugs for display only (0.19)', async () => {
  const { humanizeSectionTitle } = await import('../src/client/views.tsx')
  assert.equal(humanizeSectionTitle('0-course-setup'), 'course setup')
  assert.equal(humanizeSectionTitle('1-Intro'), 'Intro')
  assert.equal(humanizeSectionTitle('2-Symbolic'), 'Symbolic')
  assert.equal(humanizeSectionTitle('X-Extras'), 'X Extras')
  assert.equal(humanizeSectionTitle('seed-practice'), 'seed practice')
  assert.equal(humanizeSectionTitle('12.附录'), '附录', 'dot-separated episode numbers strip too')
  assert.equal(humanizeSectionTitle('第一节'), '第一节', 'CJK titles pass through untouched')
  assert.equal(humanizeSectionTitle('---'), '---', 'a title that humanizes to nothing keeps its raw form')
  assert.equal(humanizeSectionTitle('  3 -Spaced  Out  '), 'Spaced Out', 'runs collapse and trim')
})

test('the C-track interaction folds: sticky-follow, swipe, settle tiers, random due (P11a)', async () => {
  const views = await import('../src/client/views.tsx')
  // sticky-follow: 80px tolerance, chase only near the bottom (distance = h - top - ch)
  assert.equal(views.isStuck(100, 1000, 900), true, 'flush at the bottom = stuck')
  assert.equal(views.isStuck(20, 1000, 900), true, '80px away is still stuck (tolerance edge)')
  assert.equal(views.isStuck(5, 1000, 900), false, '95px away = detached (just over tolerance)')
  assert.equal(views.isStuck(0, 1000, 900), false, '100px away = detached')
  // swipe: dominance rule + neighbor walk + edge clamping
  assert.equal(views.swipePane('rail', -80, 10), 'chat')
  assert.equal(views.swipePane('note', 80, 10), 'chat')
  assert.equal(views.swipePane('chat', 80, 10), 'rail')
  assert.equal(views.swipePane('chat', -80, 10), 'note')
  assert.equal(views.swipePane('rail', 80, 10), null, 'swiping back past the first pane clamps')
  assert.equal(views.swipePane('chat', -40, 0), null, 'under 50px is not a flick')
  assert.equal(views.swipePane('chat', -80, 50), null, 'vertical-dominant movement is scrolling')
  // settle tiers
  assert.equal(views.settleMs(true), 600)
  assert.equal(views.settleMs(false), 250)
  // random due: only members of the list, null on empty
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  for (let i = 0; i < 20; i++) assert.ok(list.includes(views.pickRandomDue(list)!))
  assert.equal(views.pickRandomDue([]), null)
})

test('phone form: swipeEligible only lets a flick through where the drag is not already a scroll or a text selection', async () => {
  const { swipeEligible } = await import('../src/client/views.tsx')
  type N = { name: string, parentElement: N | null }
  const mk = (name: string, parentElement: N | null = null): N => ({ name, parentElement })
  const host = mk('host') // outside the pane body — never consulted
  const body = mk('body', host)
  const stream = mk('stream', body)
  const row = mk('row', stream)
  const code = mk('code', row) // a wide code block: scrolls sideways
  const field = mk('textarea', row) // a drag here selects text
  const plain = mk('p', row)
  const token = mk('span', code)
  const blocked = new Set(['code', 'textarea'])
  const blocks = (n: N): boolean => blocked.has(n.name)

  assert.equal(swipeEligible(plain, body, n => n.parentElement, blocks), true, 'a paragraph in the stream is a pane flick')
  assert.equal(swipeEligible(code, body, n => n.parentElement, blocks), false, 'a wide code block scrolls itself')
  assert.equal(swipeEligible(field, body, n => n.parentElement, blocks), false, 'a drag in a text field selects text')
  assert.equal(swipeEligible(token, body, n => n.parentElement, blocks), false, 'the walk climbs: a token inside the scrolling block is blocked too')
  assert.equal(swipeEligible(body, body, n => n.parentElement, blocks), true, 'the pane root itself is an ordinary start')

  // the boundary ENDS the walk: a blocked node outside the pane body (the
  // host frame's own scroll containers) must not silence every flick
  blocked.add('host')
  assert.equal(swipeEligible(plain, body, n => n.parentElement, blocks), true, 'the host frame sits beyond the pane root')
  // no boundary (the ref is not attached yet): the walk climbs to the root
  assert.equal(swipeEligible(plain, null, n => n.parentElement, blocks), false, 'without a boundary the host frame IS consulted')
  blocked.delete('host')
  assert.equal(swipeEligible(token, undefined, n => n.parentElement, blocks), false, 'the chain is still honored')
  // a missing target blocks nothing — the distance/dominance rule still decides
  assert.equal(swipeEligible(null, body, n => n.parentElement, blocks), true)
})

test('quiz optionTone never leaks correctness before the submit (C5)', async () => {
  const { optionTone } = await import('../src/client/quizcard.tsx')
  // unchosen: pick highlight only — the CORRECT option must look identical to wrong ones
  assert.equal(optionTone(-1, 1, 0, true), '')
  assert.equal(optionTone(-1, 1, 1, true), ' picked')
  assert.equal(optionTone(-1, 1, 1, false), ' picked', 'picked tone is blind to correctness')
  assert.equal(optionTone(-1, null, 0, true), '')
  // committed: the judged pair
  assert.equal(optionTone(1, null, 1, true), ' right')
  assert.equal(optionTone(1, null, 1, false), ' wrong')
  assert.equal(optionTone(1, null, 0, true), ' right dim')
  assert.equal(optionTone(1, null, 2, false), '')
})

test('issue #20: quizWrongSummary names every missed question compactly; all-correct is null', async () => {
  const { quizWrongSummary, optionLabel } = await import('../src/client/quizcard.tsx')
  const card = {
    questions: [
      { prompt: 'q1', options: ['a', 'b', 'c'], answer: 0, explanation: '' },
      { prompt: 'q2', options: ['a', 'b', 'c'], answer: 2, explanation: '' },
      { prompt: 'q3', options: ['a', 'b', 'c', 'd'], answer: 1, explanation: '' },
      { prompt: 'q4', options: ['a', 'b'], answer: 0, explanation: '' },
    ],
  }
  // 1 and 4 right; 2 and 3 wrong — summary lists ONLY the misses, letters keyed to the card
  assert.equal(quizWrongSummary(card, [0, 0, 3, 0]), 'Q2: A→C; Q3: D→B')
  // all correct keeps the legacy hook copy (null branches at the send site)
  assert.equal(quizWrongSummary(card, [0, 2, 1, 0]), null)
  // the -1 arm cannot fire through the hook path (allAnswered gates it) but degrades defensively
  assert.equal(quizWrongSummary(card, [-1, 2, 1, 0]), 'Q1: —→A')
  assert.equal(optionLabel(-1), '—')
  assert.equal(optionLabel(0), 'A')
  assert.equal(optionLabel(25), 'Z', 'a six-option schema never reaches here, but the label is unbounded')
})

test('issue #20: the wrong-summary hook template exists in BOTH dictionaries and carries the slot', async () => {
  const { ZH, EN } = await import('../src/client/locale.ts')
  for (const dict of [ZH, EN]) {
    assert.ok(dict['quiz.hook.wrong'] !== undefined && dict['quiz.hook.wrong'] !== '', 'quiz.hook.wrong exists')
    assert.ok(dict['quiz.hook.wrong']!.includes('{wrong}'), 'carries the {wrong} slot')
    assert.ok(dict['quiz.hook.wrong']!.includes('{correct}') && dict['quiz.hook.wrong']!.includes('{total}'), 'keeps the score slots')
  }
})

test('the C-track chrome freezes: FAB, stop button, code header, decided badges (P11a)', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-scrollfab\{[^}]*position:absolute/, 'the scroll-to-bottom FAB floats over the stream')
  assert.match(UPSTREAM_CSS, /@keyframes lks-fab-pulse/, 'the FAB pulses red while streaming')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-btn-send\.stop\{[^}]*background:var\(--warning\)/, 'stop is the warning-red 3D twin of send')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-qcard-opt\.picked\{[^}]*border-color:var\(--accent\)/, 'the pre-submit pick highlight')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-codehead\{/, 'code blocks carry the lang+copy header')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-propbanner\.decided\.accepted/, 'accepted proposals close the loop')
})

test('the C15 placement folds: tooltip clamps into the viewport, ConfirmCard flips when clipped (P11b)', async () => {
  const { clampTip } = await import('../src/client/tooltip.tsx')
  const { anchorPlacement } = await import('../src/client/confirmcard.tsx')
  // clampTip: interior points pass through, edges clamp with an 8px gutter
  assert.deepEqual(clampTip(100, 100, 120, 40, 1280, 800), { x: 100, y: 100 })
  assert.deepEqual(clampTip(0, 0, 120, 40, 1280, 800), { x: 8, y: 8 })
  assert.deepEqual(clampTip(1200, 780, 120, 40, 1280, 800), { x: 1152, y: 752 }, 'overflow clamps to vw-w-8 / vh-h-8')
  // anchorPlacement: the card hugs the trigger's top-right, 8px below the bottom
  assert.deepEqual(anchorPlacement({ left: 400, top: 300, right: 500, bottom: 340 }, 1280, 800), { left: 280, top: 348 })
  // flips left when the right edge would overflow (right + w + 12 > vw)
  assert.deepEqual(anchorPlacement({ left: 1000, top: 300, right: 1100, bottom: 340 }, 1280, 800), { left: 780, top: 348 })
  // flips up when the bottom would overflow (bottom + h + 12 > vh)
  assert.deepEqual(anchorPlacement({ left: 400, top: 700, right: 500, bottom: 740 }, 1280, 800), { left: 280, top: 596 })
  // never escapes the 8px gutter
  assert.deepEqual(anchorPlacement({ left: 0, top: 0, right: 10, bottom: 10 }, 1280, 800), { left: 8, top: 18 })
})

test('the P11b chrome freezes: reasoning fold, tool chips, karaoke marks, tooltip, confirm card, zone heads (C14/C15/C6)', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-reasoning\{[^}]*border:1px solid var\(--border-faint\)/, 'reasoning rides a collapsible card')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-toolchip\.loading i\{[^}]*animation:lks-typing-dot/, 'loading chips pulse')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-toolchip\.error\{[^}]*color:var\(--warning-light\)/, 'error chips read warning')
  assert.match(UPSTREAM_CSS, /\.lks-ui mark\.lks-reading\{[^}]*rgb\(var\(--accent-rgb\)\/0\.25\)/, 'the karaoke sentence highlight')
  assert.match(UPSTREAM_CSS, /@keyframes lks-flash-fade/, 'the note-locate flash fades out')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-msgaction\{[^}]*width:28px;height:28px/, 'the message speak action rides the host IconActions anatomy (2026-11-06 redesign)')
  assert.match(UPSTREAM_CSS, /\.lks-tip\{[^}]*position:fixed/, 'GlobalTooltip rides above everything')
  assert.match(UPSTREAM_CSS, /\.lks-confirmcard\.danger/, 'ConfirmCard carries the danger variant')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-btn\.danger\{/, 'the destructive confirm button has its red skin')
  {
    // 2026-11-11 audit: the danger prop must actually SWAP the button class —
    // both ternary branches used to read 'lks-btn primary' (destructive
    // confirms rendered green; only the container border changed)
    const { readFileSync: rfs } = await import('node:fs')
    const src = rfs(new URL('../src/client/confirmcard.tsx', import.meta.url), 'utf8')
    assert.match(src, /danger === true \? 'lks-btn danger' : 'lks-btn primary'/, 'the danger variant swaps the confirm button to the red skin')
  }
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-note\.pinned\{[^}]*rgb\(var\(--gold-rgb\)\//, 'pinned notes tint gold')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-note-edit textarea/, 'the inline note editor')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-zoneh\{[^}]*cursor:pointer/, 'zone heads are collapsible buttons')
})

test('the lookatstudy locale dictionaries keep zh/en parity and translate with fallback', async () => {
  const { ZH, EN, makeT } = await import('../src/client/locale.ts')
  const zhKeys = Object.keys(ZH).sort()
  const enKeys = Object.keys(EN).sort()
  assert.deepEqual(enKeys, zhKeys, 'en and zh dictionaries carry the exact same key set')
  assert.ok(zhKeys.length >= 70, `expected a full dictionary, got ${zhKeys.length} keys`)
  for (const key of zhKeys) {
    assert.ok(ZH[key]!.trim() !== '', `zh "${key}" is non-empty`)
    assert.ok(EN[key]!.trim() !== '', `en "${key}" is non-empty`)
  }
  const tEn = makeT('en')
  assert.equal(tEn('tab.label'), 'Study')
  assert.equal(tEn('rail.due', { count: 3 }), '3 due')
  assert.equal(tEn('rail.due.over', { days: 2 }), '2d overdue')
  const tZh = makeT('zh')
  assert.equal(tZh('tab.label'), '学习')
  assert.equal(tZh('quiz.answer', { letter: 'A', text: 'x' }), '选 A:x')
  // Unknown ids fall back to zh; unknown keys surface the key itself (fail-loud).
  assert.equal(makeT('fr')('tab.label'), '学习')
  assert.equal(tEn('no.such.key'), 'no.such.key')
  // Missing params keep the placeholder verbatim (the service's semantics).
  assert.equal(tEn('rail.due'), '{count} due')
})


test('threadAutoTitle (issue #11): first-message titles single-line and truncate', async () => {
  const { threadAutoTitle } = await import('../src/client/views.tsx')
  assert.equal(threadAutoTitle('判别式法\n什么时候失效？'), '判别式法 什么时候失效？', 'newlines collapse to one line')
  const long = 'a'.repeat(120)
  assert.equal(threadAutoTitle(long).length, 80, 'the cap keeps the ellipsis inside 80')
  assert.ok(threadAutoTitle(long).endsWith('…'))
})

test('threadAutoTitle (issue #11): short and messy inputs pass through sanely', async () => {
  const { threadAutoTitle } = await import('../src/client/views.tsx')
  assert.equal(threadAutoTitle('  为什么要有开闭区间？  '), '为什么要有开闭区间？', 'edges trim')
  assert.equal(threadAutoTitle(''), '', 'empty stays empty (the caller falls back)')
  assert.equal(threadAutoTitle('a\n\n\nb'), 'a b', 'blank lines collapse too')
  const cjk = '含参恒成立的第一反应是什么？'
  assert.equal(threadAutoTitle(cjk), cjk, 'short CJK passes verbatim')
})

test("threadGroupPills (issue #11): the current lesson's group, freshest first, active marked", async () => {
  const { threadGroupPills } = await import('../src/client/views.tsx')
  const group = {
    active: 's1',
    threads: [
      { id: 's1', title: '第一条线', lastAt: '2026-09-13T10:00:00Z' },
      { id: 's2', title: '第二条线', lastAt: '2026-09-13T12:00:00Z' },
    ],
  }
  const pills = threadGroupPills(group)
  assert.deepEqual(pills.map(p => p.id), ['s2', 's1'], 'freshest (lastAt) first')
  assert.equal(pills[1]!.current, true, 'the active thread is marked')
  assert.equal(pills[0]!.current, false)
  assert.deepEqual(threadGroupPills(undefined), [], 'no group = no rows (a never-taught lesson)')
})

test('threadGroupPills (issue #11): a cleared pointer marks no pill current; empty groups render nothing', async () => {
  const { threadGroupPills } = await import('../src/client/views.tsx')
  const cleared = {
    active: null,
    threads: [
      { id: 's1', title: '第一条线', lastAt: '2026-09-13T10:00:00Z' },
      { id: 's2', title: '第二条线', lastAt: '2026-09-13T12:00:00Z' },
    ],
  }
  const pills = threadGroupPills(cleared)
  assert.equal(pills.length, 2, 'after the plus-new affordance the sediment stays listed')
  assert.ok(pills.every(p => !p.current), 'nothing is current while the pointer is cleared (a fresh send mints a new thread)')
  assert.deepEqual(threadGroupPills({ active: null, threads: [] }), [], 'an empty group renders no rows')
})

test('threadGroupPills: a stale active pointer at an archived thread marks nothing current', async () => {
  const { threadGroupPills } = await import('../src/client/views.tsx')
  const pills = threadGroupPills({
    active: 's1',
    threads: [
      { id: 's1', title: '一线', lastAt: '2026-09-14T10:00:00Z', status: 'archived' },
      { id: 's2', title: '二线', lastAt: '2026-09-14T11:00:00Z' },
    ],
  })
  assert.deepEqual(pills.map(p => p.current), [false], 'only the live thread lists, unmarked (the state layer never allows this — the fold stays defensive)')
})

test('threadGroupPills (issue #11 management): archived threads leave the list entirely', async () => {
  const { threadGroupPills } = await import('../src/client/views.tsx')
  const group = {
    active: 's2',
    threads: [
      { id: 's1', title: '一线', lastAt: '2026-09-13T10:00:00Z', status: 'archived' },
      { id: 's2', title: '二线', lastAt: '2026-09-13T11:00:00Z' },
      { id: 's3', title: '三线', lastAt: '2026-09-13T12:00:00Z', status: 'active' },
    ],
  }
  const pills = threadGroupPills(group)
  assert.deepEqual(pills.map(p => p.id), ['s3', 's2'], 'only live threads list, freshest first')
  assert.equal(pills.find(p => p.id === 's2')!.current, true, 'the active pointer still marks')
})

test('threadAutoTitle (issue #11): the max cap honors its argument; exactly-at-cap passes verbatim', async () => {
  const { threadAutoTitle } = await import('../src/client/views.tsx')
  assert.equal(threadAutoTitle('0123456789', 10), '0123456789', 'exactly at the cap: no ellipsis')
  assert.equal(threadAutoTitle('0123456789A', 10), '012345678…', 'one over the cap: truncated with the ellipsis inside the cap')
  assert.equal(threadAutoTitle('0123456789A', 10).length, 10, 'the capped title never exceeds max')
})

test('effectiveOpen: the user toggle overrides the frontier default; pickNarrowPane remembers', async () => {
  const { effectiveOpen, pickNarrowPane } = await import('../src/client/views.tsx')
  assert.equal(effectiveOpen('第一章', true, {}), true, 'no override = the default')
  assert.equal(effectiveOpen('第一章', true, { '第一章': false }), false, 'an explicit collapse wins')
  assert.equal(effectiveOpen('第二章', false, { '第一章': true }), false, 'another section override does not leak')
  assert.equal(pickNarrowPane(null), 'chat', 'nothing stored defaults to the tutor chat')
  assert.equal(pickNarrowPane('note'), 'note')
  assert.equal(pickNarrowPane('sidebar'), 'chat', 'junk falls back')
})

test('mergeRailSearch: title hits first, full-text dedup, empty query yields nothing', async () => {
  const { mergeRailSearch } = await import('../src/client/views.tsx')
  const lessons = [
    { id: 'c:0:0', title: '梯度下降', status: 'available', kind: 'study' },
    { id: 'c:0:1', title: '反向传播', status: 'locked', kind: 'study' },
    { id: 'c:0:2', title: '本章测验', status: 'available', kind: 'exam' },
  ]
  const textHits = [
    { lessonId: 'c:0:0', lessonTitle: '梯度下降', snippet: '…沿着负梯度方向…', courseTitle: '深度学习' },
    { lessonId: 'other:1:0', lessonTitle: '别课', snippet: '…梯度下降是一种优化…', courseTitle: '另一门课' },
  ]
  const rows = mergeRailSearch('梯度', lessons, textHits)
  assert.deepEqual(rows.map(r => [r.lessonId, r.fromTitle]), [['c:0:0', true], ['other:1:0', false]], 'title hit first, the text hit deduped, locked/exam never surface')
  assert.equal(rows[0]!.snippet, '', 'title rows carry no snippet')
  assert.match(rows[1]!.snippet, /梯度下降是一种优化/)
  assert.deepEqual(mergeRailSearch('', lessons, textHits), [])
  assert.deepEqual(mergeRailSearch('  ', lessons, textHits), [])
  assert.deepEqual(mergeRailSearch('不存在的词', lessons, []), [], 'no hits = no panel')
})

test('the pure projections translate through an injected translator', async () => {
  const { makeT } = await import('../src/client/locale.ts')
  const tEn = makeT('en')
  assert.match(statusTitle('exam', 'locked', tEn), /Section exam/)
})

test('the dock pill projection renders due/streak/level segments, muted when zero', async () => {
  const { dockSegments } = await import('../src/client/dock.tsx')
  const segs = dockSegments({ dueCount: 2, streak: 4, level: 3 })
  assert.deepEqual(segs.map(s => [s.text, s.muted]), [['2', false], ['4天', false], ['Lv3', false]])
  const zeros = dockSegments({ dueCount: 0, streak: 0, level: 0 })
  assert.deepEqual(zeros.map(s => s.muted), [true, true, false], 'zero due/streak must not wear the warning/success tones')
})

test('normalizeStoredVoice allowlists the stored preference; junk falls back to 晓晓', async () => {
  const { normalizeStoredVoice, TTS_VOICES } = await import('../src/client/data.ts')
  assert.equal(normalizeStoredVoice(null), TTS_VOICES[0]!.id)
  assert.equal(normalizeStoredVoice('zh-CN-YunxiNeural'), 'zh-CN-YunxiNeural')
  assert.equal(normalizeStoredVoice('injected-voice'), TTS_VOICES[0]!.id, 'arbitrary stored strings never reach the synth route')
})

test('sessionKnown treats an unhydrated list as known and a hydrated list as the truth', async () => {
  const { sessionKnown } = await import('../src/client/panel.tsx')
  const ctxOf = (byId?: Record<string, unknown>) => ({ sessions: { list: byId === undefined ? undefined : { getSnapshot: () => ({ byId }) } } }) as never
  assert.equal(sessionKnown(ctxOf(undefined), 's1'), true, 'no list service at all: assume known (the open surfaces real errors)')
  assert.equal(sessionKnown(ctxOf({}), 's1'), true, 'empty byId = not hydrated yet: assume known')
  assert.equal(sessionKnown(ctxOf({ s2: {} }), 's1'), false, 'a hydrated list without the id = a restart dropped the thread (re-mint on send)')
  assert.equal(sessionKnown(ctxOf({ s1: {} }), 's1'), true)
})

test('examStars reads the attempt from the card meta; the exam view carries a failure line', async () => {
  const { examStars } = await import('../src/client/toolviews.tsx')
  assert.deepEqual(examStars({ meta: ['2★'] }), { stars: 2, best: 2 })
  assert.deepEqual(examStars({ meta: ['0★', '掌握度 40%'] }), { stars: 0, best: 0 }, '0★ is readable, not treated as absent')
  assert.equal(examStars({ meta: ['掌握度 40%'] }), null)
  assert.equal(examStars({ content: [{ type: 'text', text: 'Exam result: 3★ (best 3★, attempt 1).' }] }), null,
    'render text is not mistaken for meta')
})

test('the toolview projections parse answer args and meta lines', async () => {
  const { answerTone, metaLines } = await import('../src/client/toolviews.tsx')
  const tone = answerTone('{"lessonId":"x","correct":true,"concept":"链式法则"}')
  assert.deepEqual(tone, { correct: true, concept: '链式法则' })
  assert.equal(answerTone('not json'), null)
  assert.equal(answerTone(undefined), null)
  assert.deepEqual(
    metaLines({ meta: ['🔁 2 due', '  ⏰ 优化器 [lessonId course:0:2] — 深度学习入门'] }),
    ['🔁 2 due', '  ⏰ 优化器 [lessonId course:0:2] — 深度学习入门'],
  )
  assert.deepEqual(
    metaLines({ content: [{ type: 'text', text: 'line one\nline two' }] }),
    ['line one', 'line two'],
  )
  assert.deepEqual(metaLines({}), [])
})

// --- upstream v0.26.0 port: markmap retired (ELK concept map covers it) ---

test('markmap is fully retired: zero residue across src/ (view, CDN, vendor, locale)', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const hits: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) { walk(p); continue }
      if (!/\.(ts|tsx)$/.test(name)) continue
      if (/markmap|mindmap/i.test(readFileSync(p, 'utf8'))) hits.push(p)
    }
  }
  walk(join(import.meta.dirname, '..', 'src'))
  assert.deepEqual(hits, [], 'markmap/mindmap must not appear anywhere in src/ (retired upstream v0.26.0; the ELK concept map is the surviving diagram view)')
})

// ——— P17: the host-capability replacement folds ———

test('E1/E6: the workbench state carries the budget flag; the surface directive rides the snapshot', async () => {
  const { workbenchState } = await import('../src/dashboard.ts')
  const { snapshotSectionText } = await import('../src/surface.ts')
  const { emptyState, importCourse } = await import('../src/state.ts')
  const state = emptyState()
  state.active = true
  importCourse(state, { title: '预算测试', sections: [{ title: '一', anchor: '一', lessons: [{ title: '甲', anchor: '甲', body: '正文' }] }] }, 'markdown', 'test:budget')
  state.focus = { lessonId: state.courses[0]!.sections[0]!.lessons[0]!.id }
  assert.equal(workbenchState(state, new Date()).historyBudget, false, 'absent flag reads false')
  state.historyBudget = true
  assert.ok(snapshotSectionText(state).includes('历史预算已开启'), 'the directive rides the snapshot tail when on')
  state.historyBudget = false
  assert.ok(!snapshotSectionText(state).includes('历史预算'), 'off → no directive')
})

test('the context ring helpers: fmtTokens compacts, ctxSegments proportions the breakdown', () => {
  assert.equal(fmtTokens(42), '42')
  assert.equal(fmtTokens(2072), '2.1K')
  assert.equal(fmtTokens(15856), '15.9K')
  assert.equal(fmtTokens(128000), '128K')
  assert.equal(fmtTokens(1_572_864), '1.6M')
  assert.deepEqual(ctxSegments(0, { systemTokens: 100, toolsTokens: 100, messageTokens: 100 }), [])
  assert.deepEqual(ctxSegments(23, null), [{ key: 'total', cls: '', width: 23 }])
  const segs = ctxSegments(50, { systemTokens: 300, toolsTokens: 100, messageTokens: 100 })
  assert.deepEqual(segs, [
    { key: 'sys', cls: 'sys', width: 30 },
    { key: 'tools', cls: 'tools', width: 10 },
    { key: 'msgs', cls: 'msgs', width: 10 },
  ])
  // zero-width parts drop instead of rendering a hairline over empty context
  assert.deepEqual(ctxSegments(50, { systemTokens: 500, toolsTokens: 0, messageTokens: 0 }), [{ key: 'sys', cls: 'sys', width: 50 }])
})

// ——— 0.24.1: the dedicated import session's host-list title ———

test('importSessionTitle: flat label + date, fallback to the locale prefix, capped', async () => {
  const { importSessionTitle } = await import('../src/client/views.tsx')
  const now = new Date(2026, 8, 16)
  assert.equal(importSessionTitle('URL', now), 'URL · 26.09.16')
  assert.equal(importSessionTitle('Markdown 文稿', now), 'Markdown 文稿 · 26.09.16')
  assert.equal(importSessionTitle('', now), '课程导入 · 26.09.16', 'an empty label falls back to the locale prefix')
  assert.equal(importSessionTitle('multi\nline\nlabel', now), 'multi line label · 26.09.16', 'control characters flatten to one line')
  assert.ok(importSessionTitle('x'.repeat(100), now).startsWith(`${'x'.repeat(24)} · `), 'the label caps at 24 chars')
})

// 0.24.1 (owner round 3): the rail scroll containers computed content-box —
// height:100% + 112/16 padding made the box 128px taller than the rail, the
// overflow:hidden clip ate the tail at ANY window height (the unreachable
// rail bottom). The fix rides the house per-element border-box convention.
test('rail scroll containers are border-box (the unreachable rail-bottom fix)', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-railscroll\{[^}]*box-sizing:border-box/, 'the map-pane scroller counts its 112px chrome padding inside height:100%')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-railpane-import\{[^}]*box-sizing:border-box/, 'the import-pane scroller likewise (64px chrome padding)')
})

// 0.25.3 (owner round): the view tabs pin to the note column's top, the
// notebook fills the column width, and the karaoke highlight carries both
// the Highlight-API pseudo and the fallback span styling.
test('notebook: sticky viewtabs, full column width, karaoke highlight styles', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-viewtabs\{[^}]*position:sticky[^}]*top:0/, 'the tab bar pins flush at the scroller top')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-viewtab\{[^}]*flex:1 1 0/, '0.25.4: the four tabs divide the full column width evenly (owner)')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-notebody\{[^}]*width:100%/, 'the notebook fills the column width (max-width cap retired)')
  assert.doesNotMatch(UPSTREAM_CSS, /lks14-notebody\{margin:0 auto;max-width:960px/, 'the centered 960px cap is gone')
  assert.match(UPSTREAM_CSS, /::highlight\(lks-reading\)/, 'the CSS Custom Highlight API pseudo styles the speaking sentence')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-reading-mark\{/, 'the no-Highlight-API fallback span carries the same skin')
})


test('unwrapRemoteValue serves every host generation (issue #15: rc.3 Remote envelope)', () => {
  // bare value (hosts before 0.2.1-rc.3): passthrough, same reference
  const bare = { groups: [{ id: 'p', name: 'P', models: [] }] }
  assert.equal(unwrapRemoteValue(bare), bare)
  assert.equal(unwrapRemoteValue(null), null)
  assert.equal(unwrapRemoteValue(undefined), undefined)
  // rc.3 envelope: ok:true unwraps the value
  assert.deepEqual(unwrapRemoteValue({ ok: true, value: bare }), bare)
  // ok:false throws code + message so callers land in their rejection path
  assert.throws(() => unwrapRemoteValue({ ok: false, error: { code: 'E_X', message: 'boom' } }), /E_X: boom/)
  assert.throws(() => unwrapRemoteValue({ ok: false, error: { message: 'no code' } }), /unknown: no code/)
  assert.throws(() => unwrapRemoteValue({ ok: false }), /unknown: remote call failed/)
  // a truthy-but-not-boolean ok is NOT an envelope — passthrough, never guess
  const notEnvelope = { ok: 'yes', value: 1 }
  assert.equal(unwrapRemoteValue(notEnvelope), notEnvelope)
})

test('modelCatalogGroups folds both catalog shapes into chip groups (issue #15)', () => {
  const raw = {
    groups: [
      { id: 'deepseek', name: 'DeepSeek', models: [
        { id: 'deepseek-flash', name: 'Flash', reasoning: { defaultEffort: 'max', efforts: [{ id: 'low' }, { id: 'max' }] } },
        { id: 'deepseek-chat', reasoning: { efforts: [{ id: 'low' }] } }, // no name, no defaultEffort
        { name: 'no-id' }, // no id — '?' fallback, no reasoning at all
      ] },
      { models: undefined }, // whole-group fallbacks
    ],
  }
  const expect = [
    { id: 'deepseek', name: 'DeepSeek', models: [
      { id: 'deepseek-flash', name: 'Flash', effort: 'max' },
      { id: 'deepseek-chat', name: 'deepseek-chat', effort: 'low' },
      { id: '?', name: 'no-id', effort: undefined },
    ] },
    { id: '?', name: '?', models: [] },
  ]
  // bare shape (rc.2 and earlier)
  assert.deepEqual(modelCatalogGroups(raw), expect)
  // rc.3 Remote envelope — same fold through the wrapper
  assert.deepEqual(modelCatalogGroups({ ok: true, value: raw }), expect)
  // enveloped failure throws instead of silently rendering an empty panel
  assert.throws(() => modelCatalogGroups({ ok: false, error: { code: 'E_CAT', message: 'gone' } }), /E_CAT: gone/)
  // degenerate inputs stay []
  assert.deepEqual(modelCatalogGroups({}), [])
  assert.deepEqual(modelCatalogGroups({ groups: [] }), [])
  assert.deepEqual(modelCatalogGroups(null), [])
})

test('resolveModelCatalogFace reads the catalog off the namespace this host has (dsh 0.2.3-a3 models-remote)', async () => {
  const calls: string[] = []
  const session = {
    selectModel(req: Record<string, unknown>) { calls.push(`session.selectModel@${this === session ? 'session' : 'detached'}:${String(req.model)}`); return Promise.resolve({ ok: true }) },
    modelCatalog() { calls.push('session.modelCatalog'); return Promise.resolve({ groups: [] }) },
  }
  // 0.2.3-a3+: the session namespace carries selectModel only; the reader is the
  // one apply() arms through its RUNTIME inject of 'remote.models'. Faces are
  // called ON their receiver (a detached host method throws inside the service).
  const newerOnly = {
    selectModel(req: Record<string, unknown>) { calls.push(`session.selectModel@${this === newerOnly ? 'session' : 'detached'}:${String(req.model)}`); return Promise.resolve({ ok: true }) },
  }
  const armed = () => { calls.push('armed catalog'); return Promise.resolve({ groups: [] }) }
  const modern = resolveModelCatalogFace({ session: newerOnly }, armed)
  assert.ok(modern !== undefined)
  assert.deepEqual(await modern.catalog(), { groups: [] })
  await modern.selectModel({ sessionId: 's', provider: 'p', model: 'm' })
  assert.deepEqual(calls, ['armed catalog', 'session.selectModel@session:m'])
  // no armed reader, no session catalog → undefined, never a half face
  assert.equal(resolveModelCatalogFace({ session: newerOnly }), undefined)
  // earlier hosts: no models namespace, the reader is never armed — the session-namespace read serves
  calls.length = 0
  const legacy = resolveModelCatalogFace({ session })
  assert.ok(legacy !== undefined)
  await legacy.catalog()
  assert.deepEqual(calls, ['session.modelCatalog'])
  // both present: the armed reader wins, the session catalog is never asked
  calls.length = 0
  await resolveModelCatalogFace({ session }, armed)!.catalog()
  assert.deepEqual(calls, ['armed catalog'])
  // selectModel missing → read-only chip, whatever the catalog side offers
  assert.equal(resolveModelCatalogFace({ session: { modelCatalog: session.modelCatalog } }, armed), undefined, 'no selectModel')
  assert.equal(resolveModelCatalogFace(undefined, armed), undefined)
  assert.equal(resolveModelCatalogFace(null), undefined)
  assert.equal(resolveModelCatalogFace({}), undefined)
})

test('cordis reflect: the models namespace is reached only through its runtime inject key (never read off the remote object)', async () => {
  const { readFileSync } = await import('node:fs')
  // Comments tell the story; only CODE is pinned.
  const code = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const index = code('../src/client/index.ts')
  const views = code('../src/client/views.tsx')
  const panel = code('../src/client/panel.tsx')
  // `remote.models` read off the injected `remote` service THROWS on a host that
  // publishes the namespace ("cannot get property ... without inject" — the key
  // is tracked separately and this plugin does not inject it statically because
  // it is absent on earlier hosts). The one legal door is the runtime inject.
  // Naming-independent: in the fold and the panel, the ONLY `.models` property
  // read is the catalog GROUP's (`g.models`); any other receiver is a regression.
  const receivers = (src: string): string[] => [...src.matchAll(/(\w+)\?*\.models\b/g)].map(m => m[1]!)
  assert.deepEqual(receivers(views).filter(r => r !== 'g'), [], 'views: no `.models` read besides the catalog group')
  assert.deepEqual(receivers(panel).filter(r => r !== 'g'), [], 'panel: no `.models` read besides the catalog group')
  // index names the namespace only as a quoted KEY — never as a dotted access
  assert.deepEqual(receivers(index.replace(/'[^'\n]*'/g, "''")), [], 'index: no dotted remote.models access')
  assert.match(index, /injectFace\.call\(ctx, \['remote\.models'\]/, 'index arms the reader through the runtime inject of the nested key')
  assert.match(index, /\['remote\.models'\]/, 'the scoped context is read by its nested KEY')
  // the nested key never rides the static inject list — it would gate activation on every earlier host
  const staticInject = /^export const inject = (\[.*\])$/m.exec(index)?.[1] ?? ''
  assert.doesNotMatch(staticInject, /remote\.models/, staticInject)
  assert.match(staticInject, /'remote\.session'/, 'the session namespace stays statically injected on every generation')
})

test('fresh-open placeholder (dsh 0.3.0 round): both projection effects re-run once the thread is staged', async () => {
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  // E1 (contextPressure) and E6 (modelSelection) read `ctx.sessions.scope(boundId)`.
  // On a fresh page the thread is NOT staged when the binding changes — the
  // feed effect below them is what stages it, one commit later — so an effect
  // keyed on boundId alone finds no scope and never runs again. Live-caught on
  // both host generations: a lesson with a history opened on a fresh page kept
  // the chip's placeholder label (and the meter its estimate) until the learner
  // switched threads; one switch and the real model appeared. The staged signal
  // is the feed's own attach — no timer, no second staging path.
  const depsOf = (key: string): string => {
    const at = panel.indexOf(`faceOf('${key}')`)
    assert.ok(at >= 0, `${key}: the projection read is present`)
    const end = panel.indexOf('}, [boundId', at)
    assert.ok(end >= 0 && end - at < 2500, `${key}: its effect's dependency list follows the read`)
    return panel.slice(end, panel.indexOf('])', end) + 2)
  }
  for (const key of ['contextPressure', 'modelSelection']) {
    assert.match(depsOf(key), /\bfeedAttached\b/, `${key}: re-reads when the feed attaches (the thread is staged by then)`)
  }
  // the signal is raised by the feed's attach alone (never by a timer elsewhere)
  assert.equal([...panel.matchAll(/setFeedAttached\(true\)/g)].length, 1, 'exactly one attach signal')
  const attachAt = panel.indexOf('setFeedAttached(true)')
  assert.match(panel.slice(attachAt, attachAt + 520), /source\.subscribe\(\(\) => \{ queueMicrotask\(update\) \}\)/, '…raised inside the feed\'s attach, where its subscription goes live')
})

test('issue #16: the ecosystem-theme bridge and the _markdown_ scope hook', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // the opt-in bridge (settings 跟随宿主主题色 → data-lks-follow-host='on'):
  // the FLAT neutral ladder resolves through the host --dsw-alias-* tokens
  // that theme plugins (dsh-markdown-xyy &c.) override, falling back to the
  // upstream verbatim values. The -rgb channel companions stay upstream (CSS
  // can't decompose a resolved color into a channel triplet).
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-follow-host='on'\]\{[^}]*--surface-1:var\(--dsw-alias-bg-layer-1,#111114\)/,
    'surface-1 bridges to the host card-layer alias with the verbatim fallback')
  assert.match(UPSTREAM_CSS, /--ink:var\(--dsw-alias-label-primary,#F1F2F4\)/, 'the ink ladder bridges to the label aliases')
  assert.match(UPSTREAM_CSS, /--border:var\(--dsw-alias-border-l1,#252629\)/, 'borders bridge to the border aliases')
  assert.doesNotMatch(UPSTREAM_CSS, /--brand:var\(--dsw-alias/, 'brand never bridges — the green identity is the panel\'s own')
  // the bridge sits AFTER the light block at equal specificity, so it wins in
  // both lks themes (the aliases themselves flip with the host theme)
  const lightAt = UPSTREAM_CSS.indexOf(".lks-ui[data-lks-theme='light']{")
  const bridgeAt = UPSTREAM_CSS.indexOf(".lks-ui[data-lks-follow-host='on']{")
  assert.ok(lightAt >= 0 && bridgeAt > lightAt, 'the bridge block follows the light block in the cascade')
  // every markdown-bearing container opts into the ecosystem markdown
  // convention ([class*="_markdown_"]) — inert without a theme plugin
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  assert.match(src, /'lks14-msg lks14-msg-user _markdown_lks'/, 'user messages carry the markdown scope')
  assert.match(src, /'lks14-msg lks14-msg-assistant _markdown_lks'/, 'assistant messages carry the markdown scope')
  assert.match(src, /'lks14-prose _markdown_lks'/, 'teach prose carries the markdown scope')
  assert.match(src, /'lks-note-text _markdown_lks'/, 'notes carry the markdown scope')
  assert.match(src, /data-lks-follow-host/, 'the panel root carries the bridge attribute')
})

test('issue #18: reading-column tiers, the composer grip, and the chat-selection surface', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // the reading-column ladder: 80ch default (upstream verbatim), stepping up
  // only when the learner widened the pane — container queries, zero JS
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-chat\{container-type:inline-size;container-name:lkschat\}/, 'the chat pane is the query container')
  assert.match(UPSTREAM_CSS, /@container lkschat \(min-width:960px\)\{\s*\.lks-ui \.lks14-msg-assistant\{max-width:88ch\}/, 'tier 2 at 960px')
  assert.match(UPSTREAM_CSS, /@container lkschat \(min-width:1040px\)\{\s*\.lks-ui \.lks14-msg-assistant\{max-width:96ch;margin-inline:auto\}/, 'tier 3 caps at 96ch and centers — 1040 < CHAT_MAX(1100), the tier must sit INSIDE the drag-reachable range (a 1200px tier was dead CSS, caught while auditing the budget system)')
  // the composer: a manual vertical grip + the shared 40vh cap (grow-only JS)
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-composertext\{resize:vertical;max-height:40vh\}/)
  // the chat quote popover anchors inside the scrolling stream
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-stream\{position:relative\}/)
  // the stacking companion (live-caught): the positioned stream paints above
  // the thread menu's z:60 inside the container-query context, so the lesson
  // row must ride higher — dropping this rule re-breaks the ＋新建 row and
  // ONLY the probes catch it; this pin lets CI catch it too
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-lessonrow\{position:relative;z-index:70\}/)
  // the chat-selection engine: rows carry the stable msg anchor, the popover
  // exists, and the immediate mark rides the shared registry
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  assert.match(src, /'data-msg-id': row\.key/, 'message rows carry the feed row key as the anchor')
  assert.match(src, /\[data-msg-id="\$\{msgId\}"\]/, 'the persistent-mark redraw scopes to one row')
  assert.match(src, /data-testid': 'chat-quote-btn'/, 'the chat quote popover renders with a probe hook')
  assert.match(src, /root\.scrollTop/, 'the popover folds scrollTop into its stream coordinates')
})

test('the 0.30 settings layout: two-column rows, one switch control, every testid survives', async () => {
  const { renderToString } = await import('react-dom/server')
  const { createElement } = await import('react')
  const { StudySettingsSection } = await import('../src/client/settings.tsx')
  // localStorage shim (the voice + follow-host prefs read the global)
  const glob = globalThis as { localStorage?: Storage }
  const shim = new Map<string, string>()
  const hadOwn = 'localStorage' in glob
  const prev = glob.localStorage
  glob.localStorage = {
    getItem: (k: string) => shim.get(k) ?? null,
    setItem: (k: string, v: string) => { shim.set(k, v) },
    removeItem: (k: string) => { shim.delete(k) },
  } as Storage
  try {
    const html = renderToString(createElement(StudySettingsSection))
    // every control testid survives the layout pass (probes + future tests ride them)
    for (const id of ['budget-toggle', 'follow-host-toggle', 'tts-endpoint-input', 'tts-endpoint-save', 'tts-engine-test', 'tts-engine-status', 'profile-section', 'profile-save', 'profile-name', 'profile-mbti']) {
      assert.ok(html.includes(`data-testid="${id}"`), `${id} present`)
    }
    // the boolean rows are real switches now (role=switch + aria-checked), one visual for all three
    assert.equal((html.match(/role="switch"/g) ?? []).length, 3, '学习模式/历史预算/跟随主题色 share the switch control')
    // section order: 学习 (mode/studyMode/budget) → 朗读 (voice/engine) → 外观 (followHost) → stats → profile → about → stateFile
    const order = ['settings.mode', 'studyMode', 'budget', 'voice', 'ttsEngine', 'followHost', 'profile', 'stateFile']
      .map(key => html.indexOf(key === 'settings.mode' ? '教学风格' : key === 'studyMode' ? '学习模式' : key === 'budget' ? '历史预算' : key === 'voice' ? '朗读语音' : key === 'ttsEngine' ? '朗读引擎' : key === 'followHost' ? '跟随宿主主题色' : key === 'profile' ? '学习者画像' : '状态文件'))
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the sections read in the grouped order')
  } finally {
    if (hadOwn) glob.localStorage = prev
    else delete glob.localStorage
  }
  // CSS pins: the row grid, the switch, and the responsive collapse
  const { STUDY_CSS } = await import('../src/client/styles.ts')
  assert.match(STUDY_CSS, /\.lks-set-row\{display:grid;grid-template-columns:minmax\(0,1fr\) auto/, 'two-column rows (label left, control right)')
  assert.match(STUDY_CSS, /\.lks-set-switch\{[^}]*width:38px/, 'the boolean switch control')
  assert.match(STUDY_CSS, /\.lks-set-switch\.on\{[^}]*--dsw-alias-state-business-primary/, 'the switch rides the host business hue')
  assert.match(STUDY_CSS, /\.lks-set-switch i\{[^}]*--dsw-alias-switch-thumb/, 'the off thumb rides the host switch-thumb token (a near-black ball read as broken)')
  assert.match(STUDY_CSS, /\.lks-set-select\{height:32px\}/, 'the select aligns with the sibling input height')
  assert.match(STUDY_CSS, /@media \(max-width:600px\)\{[^}]*\.lks-set-row\{grid-template-columns:minmax\(0,1fr\)\}/, 'narrow panes stack the rows')
  assert.match(STUDY_CSS, /\.lks-profile-grid\{display:grid;grid-template-columns:repeat\(auto-fill,minmax\(250px,1fr\)\)/, 'the profile editor is a responsive grid')
})

test('the dormant empty card carries its own wake CTA (the copy promises one)', async () => {
  // caught 2026-11-05: the dormant title said 点「开始学习」唤醒导师 while the
  // button rendered only `!dormant` AND the dormant composer is disabled —
  // the panel had NO in-panel wake path. send() activates the dormant
  // surface itself, so the CTA now renders unconditionally.
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  assert.ok(!/!dormant\s*\?\s*createElement\('button'[\s\S]{0,200}chat\.start/.test(src), 'the 开始学习 CTA no longer keys on !dormant')
  assert.match(src, /data-testid': 'chat-start-cta'/, 'the CTA carries a probe hook')
})

test('the profile pill strips unanchor inside the grid (live-screenshot regression)', async () => {
  // caught 2026-11-05 by screenshot: the global .lks-pills is a fixed 28px
  // single-lane strip; seven CJK motive pills in a ~250px grid cell exploded
  // into vertical text and overlapped the save button below. The grid-scoped
  // overrides let strips wrap, pills hug their text, rows grow with content.
  const { STUDY_CSS } = await import('../src/client/styles.ts')
  assert.match(STUDY_CSS, /\.lks-profile-grid \.lks-pills\{display:flex;flex-wrap:wrap;height:auto;gap:6px\}/, 'the strips wrap and lose the height lock')
  assert.match(STUDY_CSS, /\.lks-profile-grid \.lks-pill\{height:auto;padding:4px 11px;white-space:nowrap;flex:none\}/, 'pills hug text, never break mid-word')
})

test('stripDuplicateAsk removes only a recognizable trailing ask block (critique P1)', async () => {
  const { stripDuplicateAsk } = await import('../src/client/views.tsx')
  const labels = ['🔬 深入这点', '💡 举个例子', '📝 考考我', '🤔 我没太懂']
  const body = '变量提升是引擎在执行前先登记声明的过程。\n\n核心在于「登记」而非「赋值」。\n\n你可以：'
  const full = `${body}\n🔬 深入这点\n💡 举个例子\n📝 考考我\n🤔 我没太懂`
  // the full duplicated ask block strips clean, trailing blank lines included
  assert.equal(stripDuplicateAsk(full, labels), body)
  // emoji-less tutor spelling still matches (normalization)
  assert.equal(stripDuplicateAsk(`${body}\n深入这点\n举个例子\n考考我\n我没太懂`, labels), body)
  // a blank line between prose and the ask block also goes
  assert.equal(stripDuplicateAsk(`${body}\n\n🔬 深入这点\n💡 举个例子`, labels), body)
  // <2 matching lines: untouched (could be legitimate prose)
  assert.equal(stripDuplicateAsk(`${body}\n🔬 深入这点`, labels), `${body}\n🔬 深入这点`)
  assert.equal(stripDuplicateAsk(`${body}\n深挖一下这个概念`, labels), `${body}\n深挖一下这个概念`)
  // mid-message mentions never strip (only the very end)
  assert.equal(stripDuplicateAsk('先 🔬 深入这点，然后我们继续', labels), '先 🔬 深入这点，然后我们继续')
  // would-be-empty message stays intact
  assert.equal(stripDuplicateAsk('🔬 深入这点\n💡 举个例子', labels), '🔬 深入这点\n💡 举个例子')
  // no labels → no-op
  assert.equal(stripDuplicateAsk(full, []), full)
  // live-caught shape: a short parenthetical tail AFTER the ask block strips together
  // (the tutor appends 「（课文正在右侧黑板栏，随时可对照。）」-style notes)
  assert.equal(stripDuplicateAsk(`${body}
🔬 深入这点
💡 举个例子
📝 考考我
🤔 我没太懂

（课文正在右侧黑板栏，随时可对照。）`, labels), body)
  // real content after the block (2 lines) also strips — but 3+ lines means real prose: untouched
  const tail2 = stripDuplicateAsk(`${body}
🔬 深入这点
💡 举个例子
（先看黑板）
（有问题随时问）`, labels)
  assert.equal(tail2, body)
  const withLongTail = `${body}
🔬 深入这点
💡 举个例子
另外还要注意提升的报错行为。
这一点在面试里经常出现。
最后补充一个历史背景。`
  assert.equal(stripDuplicateAsk(withLongTail, labels), withLongTail, '3+ tail lines = real prose, keep everything')
})

test('critique fixes: contrast sweep, notes empty state, review hierarchy, AT exposure', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // P1 contrast sweep pins (light block overrides, detector-evidenced pairs)
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-theme='light'\] \.lks-railsec-num\{color:var\(--brand-dark\)\}/, 'railsec num → brand-dark (3.7:1 → ≈8:1)')
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-theme='light'\] \.lks-railsec-count\{font-size:11\.5px;color:var\(--ink-muted\)\}/, 'counts 10.5px faint → 11.5px muted')
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-theme='light'\] \.lks14-lessonrow\{opacity:1;color:var\(--ink-muted\)\}/, 'lesson row drops the .75 opacity gray')
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-theme='light'\] \.lks14-pill\.on\{color:var\(--accent-dark\)\}/, 'selected pill 3.0:1 → accent-dark')
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-theme='light'\] \.lks14-composertext::placeholder\{color:var\(--ink-muted\)\}/, 'placeholder 4.17:1 over the gradient → muted (faint was not enough)')
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-theme='light'\] \.lks14-prose code,\.lks-ui\[data-lks-theme='light'\] \.lks-note-text code\{color:var\(--accent-dark\)\}/, 'inline code 3.8:1 → accent-dark')
  // review hierarchy
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks14-reviewstack\{display:flex;flex-direction:column/, 'one primary entry + muted secondary line')
  // P2 AT exposure pins (source level)
  const { readFileSync } = await import('node:fs')
  const rail = readFileSync(new URL('../src/client/maprail.tsx', import.meta.url), 'utf8')
  assert.match(rail, /'aria-current': lesson\.focus \? 'true' : undefined/, 'the selected lesson row announces itself')
  assert.match(rail, /role: 'meter'[^}]*'aria-valuenow': pct/, 'the mastery hairline is a labeled meter')
  const panel = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /'data-tooltip': tr\('rail\.delete'\),\n[^}]*'aria-label': tr\('rail\.delete'\)/, 'the delete icon button has a reachable name')
  assert.match(panel, /data-testid': 'notes-empty'/, 'the notes empty state is the teaching card')
  assert.ok(!panel.includes("tab !== 'notes'\n        ? createElement('div', { className: 'lks14-lessonhead' }"), 'the lesson head no longer hides on the notes tab')
})

test('the read-aloud toggle rides the quiet weight class (critique minor, owner-fired)', async () => {
  // the 朗读本课 button wore the 3D ghost shadow — the heaviest header treatment,
  // outweighing the mode toggle and tabs it serves; pause/stop were twin text
  // buttons. Now: one quiet icon toggle (lks-readtoggle, viewtab weight) and a
  // small icon-only stop that only exists while a reading is active.
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-readtoggle\{[^}]*font-size:12px/, 'quiet pill, not the 3D ghost')
  assert.match(UPSTREAM_CSS, /\.lks-ui \.lks-readstop\{[^}]*width:22px/, 'stop demoted to a small icon button')
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  assert.ok(!panel.includes("className: 'lks-btn ghost',\n              style: { padding: '3px 8px', fontSize: '12.5px', flex: 'none' }"), 'the old twin ghost buttons are gone')
  assert.match(panel, /IconPauseOutline16/, 'the toggle swaps to the pause glyph while speaking')
  assert.match(panel, /IconStopFill16/, 'stop is the small filled square icon')
  assert.match(panel, /'data-testid': 'read-toggle'/, 'probe hook on the new toggle')
})

test('quizOptions splits a one-line option run (critique round)', async () => {
  const { quizOptions } = await import('../src/client/views.tsx')
  // the tutor jams options on one line — old parser matched a run of 1, nothing tappable
  const oneLine = quizOptions('为什么会过拟合？A. 模型容量不够，欠拟合 B. 模型记住了训练集噪声 C. 学习率太大')
  assert.deepEqual(oneLine.map(o => o.letter), ['A', 'B', 'C'])
  assert.equal(oneLine[0]!.text, '模型容量不够，欠拟合', 'the prose prefix is discarded, options start at their markers')
  assert.equal(oneLine[1]!.text, '模型记住了训练集噪声')
  assert.equal(oneLine[2]!.text, '学习率太大')
  assert.ok(oneLine[1]!.text.includes('噪声'))
  // non-consecutive letters are NOT a quiz run — stays unparsed
  assert.deepEqual(quizOptions('A. 选项一 C. 选项三'), [])
  // D-continuation works too
  const four = quizOptions('A. 甲 B. 乙 C. 丙 D. 丁')
  assert.deepEqual(four.map(o => o.letter), ['A', 'B', 'C', 'D'])
  // legacy multi-line parsing untouched
  const multi = quizOptions('选出正确答案：\nA. 第一项\nB. 第二项')
  assert.deepEqual(multi.map(o => o.letter), ['A', 'B'])
  assert.equal(multi[0]!.text, '第一项')
})

test('threadAutoTitle collapses study_* machinery tokens (critique round)', async () => {
  const { threadAutoTitle } = await import('../src/client/views.tsx')
  const titled = threadAutoTitle('导入课程：用 study_import_url 抓取这篇文章')
  assert.ok(!titled.includes('study_import_url'), 'machinery name must not surface in the switcher')
  assert.ok(titled.includes('工具调用'))
  // no tokens → text unchanged apart from flattening; cap still applies
  assert.equal(threadAutoTitle('讲讲递归'), '讲讲递归')
  assert.ok(threadAutoTitle('长'.repeat(120)).length <= 81)
})

test('reasoningSummaryLine pre-truncates at a word boundary (critique round)', async () => {
  const { reasoningSummaryLine } = await import('../src/client/views.tsx')
  const long = 'I am analyzing the underlying structure of the recursive algorithm carefully using. '.repeat(3)
  const out = reasoningSummaryLine(long, false)
  assert.ok(out.length <= 91, `capped, got ${String(out.length)}`)
  assert.ok(out.endsWith('…'))
  // the cut lands on a complete word (the trailing partial word is stripped,
  // leaving "I am" whole) — deterministic exact output
  assert.equal(out, 'I am analyzing the underlying structure of the recursive algorithm carefully using. I am…')
  // CJK has no spaces — the clamp still caps the length (cutting any CJK char is normal)
  const cjk = reasoningSummaryLine('析'.repeat(200), false)
  assert.ok(cjk.length <= 91 && cjk.endsWith('…'))
  // short text untouched, ** markers still stripped
  assert.equal(reasoningSummaryLine('**分析中**', true), '分析中')
})

test('retryPromptOf walks back to the turn\'s user row (critique round)', async () => {
  const { retryPromptOf } = await import('../src/client/views.tsx')
  const rows = [
    { role: 'user', text: '讲一下贝叶斯' },
    { role: 'tool', text: 'study_lesson' },
    { role: 'tool', text: '出错了' },
  ]
  assert.equal(retryPromptOf(rows, 2), '讲一下贝叶斯')
  // assistant prose of the FAILING turn (user → assistant → tool error) must
  // not terminate the walk — the nearest user row is still this turn's prompt
  const twoTurns = [
    { role: 'user', text: '第一轮' },
    { role: 'assistant', text: '回答' },
    { role: 'user', text: '第二轮' },
    { role: 'assistant', text: '回答' },
    { role: 'tool', text: '出错了' },
  ]
  assert.equal(retryPromptOf(twoTurns, 4), '第二轮')
  assert.equal(retryPromptOf([{ role: 'tool', text: '错' }], 0), null)
})

test('reading-width preference: store default, set, subscribe (critique round C13)', async () => {
  const glob = globalThis as { localStorage?: Storage }
  const hadOwn = 'localStorage' in glob
  const prev = glob.localStorage
  const backing = new Map<string, string>()
  glob.localStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => { backing.set(k, v) },
    removeItem: (k: string) => { backing.delete(k) },
    clear: () => backing.clear(),
    key: () => null, length: 0,
  } as Storage
  try {
    const { readingWidthPref, setReadingWidthPref, subscribeReadingWidth } = await import('../src/client/theme.ts')
    assert.equal(readingWidthPref(), 'tiers', 'default = the researched ladder')
    let fired = 0
    const off = subscribeReadingWidth(() => { fired++ })
    setReadingWidthPref('free')
    assert.equal(readingWidthPref(), 'free')
    assert.equal(fired, 1, 'subscribers notify on change')
    off()
    setReadingWidthPref('tiers')
    assert.equal(readingWidthPref(), 'tiers')
    assert.equal(fired, 1, 'unsubscribed listener stays quiet')
    assert.ok(!backing.has('dsh-plugin-lookatstudy:reading-width'), 'tiers removes the key (default needs no sediment)')
  } finally {
    if (hadOwn) glob.localStorage = prev
    else delete glob.localStorage
  }
})

test('critique round: paperclip attach, toolretry, exam rule line, readwidth CSS, ctx hover', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  assert.match(UPSTREAM_CSS, /\.lks14-toolretry\{/, 'the error chip retry is styled')
  assert.match(UPSTREAM_CSS, /\.lks-lessorow-rule\{/, 'the exam gate rule renders inline, not tooltip-only')
  assert.match(UPSTREAM_CSS, /\.lks-ui\[data-lks-readwidth='free'\] \.lks14-msg-assistant\{max-width:none/, 'full-width reading mode drops the 80ch cap')
  assert.match(UPSTREAM_CSS, /\.lks14-ctxring:hover \.track,\.lks-ui \.lks14-ctxring:focus-visible \.track\{stroke:rgb\(var\(--ink-rgb\)\/0\.38\)\}/, 'the context ring brightens on hover/focus')
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /IconPaperclipOutline16, \{ size: 14 \}/, 'the attach affordance is a paperclip, not a pin')
  assert.match(panel, /'data-lks-readwidth': 'free'/, 'the panel root carries the reading-width attribute')
  assert.match(panel, /retryPromptOf\(rowsForRender, i\)/, 'retry resends the turn\'s own user row')
  assert.match(panel, /lks14-toolretry.*tr\('chat\.retry'\)/s, 'the retry button uses the locale key')
  const rail = readFileSync(new URL('../src/client/maprail.tsx', import.meta.url), 'utf8')
  assert.match(rail, /lks-lessorow-rule/, 'the exam-locked row carries the inline rule')
  const settings = readFileSync(new URL('../src/client/settings.tsx', import.meta.url), 'utf8')
  assert.match(settings, /read-width-pills/, 'the settings row exposes the probe/testid hook')
})

test('the message speak action rides the host IconActions anatomy (owner redesign 2026-11-06)', async () => {
  const { readFileSync } = await import('node:fs')
  const panel = readFileSync(new URL('../src/client/panel.tsx', import.meta.url), 'utf8')
  // the ghost text button is gone; the host anatomy replaces it
  assert.ok(!panel.includes("lks-btn ghost lks-audio-toggle"), 'the old ghost text button is dead')
  assert.match(panel, /lks14-msgactions/, 'an IconActions-style row under each assistant message')
  assert.match(panel, /'data-testid': 'msg-speak-toggle'/, 'probe hook on the new icon button')
  assert.match(panel, /tail: i === lastAssistant/, 'the turn tail is marked (its action stays visible)')
  assert.match(panel, /audio\.playing\s*\n\s*\?\s*createElement\(IconPauseOutline16/, 'playing swaps the glyph to pause')
  assert.match(panel, /lks14-playing/, 'playing rows carry a wrapper class (never hide)')
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // host token first, lks fallback — matches the host row visually on every host
  assert.match(UPSTREAM_CSS, /\.lks14-msgaction\{[^}]*color:var\(--dsw-alias-label-tertiary,var\(--ink-faint\)\)/, 'resting color = the host tertiary tier')
  assert.match(UPSTREAM_CSS, /\.lks14-msgaction:hover\{background:var\(--dsw-alias-interactive-bg-hover/, 'hover glow = the host interactive bg')
  assert.match(UPSTREAM_CSS, /@media \(hover:hover\)\{[^}]*\.lks14-msgwrap:not\(\.lks14-msgtail\):not\(\.lks14-playing\) \.lks14-msgactions\{opacity:0\}/, 'earlier rows reveal on hover; tail and playing rows never hide')
  assert.ok(!UPSTREAM_CSS.includes('.lks14-msgaudio'), 'the old strip CSS is dead')
})

test('the board tab capsule is scoped to the fill mode (owner: 黑板标签混乱, 2026-11-06)', async () => {
  const { UPSTREAM_CSS } = await import('../src/client/upstream-theme.ts')
  // the capsule rule must NOT leak onto every tab: unscoped it corrupted the
  // sticky full-bleed bar AND on the board tab itself shrank the row to
  // content width, compressing the four tabs until 概念图 wrapped to two lines
  assert.ok(!/\.lks-ui \.lks14-viewtabs\{[^}]*align-self/.test(UPSTREAM_CSS), 'no unscoped capsule rule on the tab bar')
  assert.match(UPSTREAM_CSS, /\.lks14-notebody-fill \.lks14-viewtabs\{[^}]*align-self:flex-start/, 'the capsule is a fill-mode-only rule')
  assert.match(UPSTREAM_CSS, /\.lks14-notebody-fill \.lks14-viewtab\{flex:0 0 auto;white-space:nowrap\}/, 'capsule buttons hug their labels and never wrap')
})
