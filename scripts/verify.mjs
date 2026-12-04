/**
 * The one-command verification gate (VERIFICATION.md §6: "reproducible by one
 * command, no human screen-watching"). Every step checks the child's exit
 * code explicitly — piping a build through grep once shipped a stale bundle
 * as a fake release, so this script trusts nothing but exit codes and
 * asserted bundle content. Prints a GATE line per step; any failure exits 1.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'

const failed = []

/** Run one step, GATE-declare it, and record pass/fail with evidence. */
function gate(name, run) {
  const evidence = run()
  const ok = evidence.exit === 0 && evidence.checks.every(c => c.ok)
  console.log(`GATE ${name}: ${ok ? 'DONE' : 'FAILED'}`)
  console.log(`- exit: ${evidence.exit}`)
  for (const check of evidence.checks) console.log(`- ${check.ok ? 'ok' : 'FAIL'}: ${check.label}`)
  if (!ok) failed.push(name)
  return ok
}

/** Spawn a command, inheriting stdio; returns its exit code. */
function sh(command, args) {
  const res = spawnSync(command, args, { stdio: 'inherit', shell: process.platform === 'win32' })
  return res.status ?? 1
}

gate('tests', () => {
  const res = spawnSync('node', ['--import', 'tsx', '--test', 'tests/*.test.ts'], { encoding: 'utf8', shell: process.platform === 'win32' })
  // Run captured, then echoed — same visible stream as stdio:inherit, but the
  // gate can read the summary: a glob that suddenly matches nothing must not
  // report PASS with zero tests executed.
  if (res.stdout !== null && res.stdout !== '') process.stdout.write(res.stdout)
  if (res.stderr !== null && res.stderr !== '') process.stderr.write(res.stderr)
  const m = /[ℹ]?\s*tests (\d+)\s*$/m.exec(res.stdout ?? '')
  const count = m === null ? -1 : Number(m[1])
  const FLOOR = 400
  return {
    exit: res.status ?? 1,
    checks: [
      { ok: res.status === 0, label: 'node:test suite (the runner expands the glob)' },
      { ok: count >= FLOOR, label: `tests executed: ${count >= 0 ? String(count) : 'summary not found'} ≥ floor ${FLOOR}` },
    ],
  }
})

gate('typecheck', () => {
  // Audit C23, owner decision 2026-09-14 (option A): the 34-tool schema
  // surface was rewritten onto dsh-tools' own literal DSL with
  // as-const-satisfies inference (NOT schemastery — dsh-tools ships no
  // schemastery constructor; the framing in the parked note was wrong), and
  // the whole tree (src + tests) was driven to ZERO strict errors. The
  // ratchet is now a hard gate: any new error fails verify.
  const BUDGET = 0
  const res = spawnSync('pnpm', ['exec', 'tsc', '--noEmit'], { encoding: 'utf8', shell: process.platform === 'win32' })
  const errors = ((res.stdout ?? '') + (res.stderr ?? '')).split('\n').filter(l => l.includes(': error TS')).length
  // The child's exit code is load-bearing too: config-level failures (TS18003,
  // a tsconfig JSON error) and a dead `pnpm exec tsc` emit NO `: error TS`
  // lines — counting diagnostics alone let the ratchet go green while tsc
  // itself failed (the exact pipe-trap class this script exists to close).
  const childFailed = res.status === null || res.status !== 0
  return {
    exit: childFailed || errors > BUDGET ? 1 : 0,
    checks: [{ ok: !childFailed && errors <= BUDGET, label: `tsc exit ${String(res.status)}, strict errors: ${errors} ≤ frozen budget ${BUDGET} (C23 hard gate since the schema rewrite)` }],
  }
})

gate('build', () => {
  const buildExit = sh('pnpm', ['run', 'build'])
  const checks = [
    { ok: existsSync('lib/index.mjs'), label: 'lib/index.mjs exists' },
    { ok: existsSync('lib/client.js'), label: 'lib/client.js exists' },
    { ok: existsSync('lib/index.d.mts'), label: 'lib/index.d.mts exists (the exports map types target — audit D36)' },
  ]
  if (buildExit === 0 && existsSync('lib')) {
    // Audit B10: the SHIPPED lib/ is gate surface — clean:true ended the stale
    // hash-suffixed chunk accumulation (three epub-parser-* variants once
    // shipped in local pnpm pack tarballs uninspected); this check holds it.
    const code = readdirSync('lib').map(String).filter(f => !f.endsWith('.map'))
    const bases = new Map()
    for (const f of code) {
      const base = f.replace(/-[A-Za-z0-9_$-]{8}\.(mjs|js)$/, '.$1')
      bases.set(base, (bases.get(base) ?? 0) + 1)
    }
    const dupes = [...bases].filter(([, n]) => n > 1).map(([b, n]) => `${b}×${n}`)
    checks.push({ ok: dupes.length === 0, label: dupes.length === 0 ? `lib/ carries no stale chunk variants (${code.length} code files)` : `stale chunk variants in lib/: ${dupes.join(', ')}` })
  }
  return { exit: buildExit, checks }
})

gate('bundle', () => {
  if (!existsSync('lib/client.js')) return { exit: 1, checks: [{ ok: false, label: 'client bundle missing' }] }
  const client = readFileSync('lib/client.js', 'utf8')
  const host = existsSync('lib/index.mjs') ? readFileSync('lib/index.mjs', 'utf8') : ''
  const required = [
    // 0.14.0 panel architecture: sidebar-entry center takeover (stardeck doctrine)
    [client, 'mountStudyShell', 'shell entry mounted'],
    [client, 'data-dsh-lookatstudy-entry', 'sidebar entry row attribute'],
    [client, 'data-dsh-lookatstudy-active', 'center-takeover html attribute'],
    [client, 'lks14-shell-view', 'panel container class'],
    [client, 'lks14-sidebar-row', 'entry row styles'],
    [client, 'dsh-panel-activate', 'sibling-panel mutual eviction'],
    [client, 'suppressHandBack', 'internal session opens do not close the panel'],
    [client, 'feedRows', 'event-window → chat-rows fold (session-feed)'],
    [client, 'lesson-session', 'per-lesson thread binding'],
    [host, 'bindLessonThread', 'thread-group binding (issue #11: many sessions per lesson, one active)'],
    [host, 'lesson-thread', 'the thread-management route (rename/archive/delete, issue #11 gear trio)'],
    [host, 'course-pack', 'course-pack export route (upstream exportPack alignment)'],
    [host, 'encWbi', 'bilibili wbi signing rides the CC subtitle path'],
    [host, 'study_import_url', 'the auto-routing URL import tool (github/arXiv/article/B站)'],
    [client, 'lks14-threadmenu-gear', 'the gear affordance on thread pills'],
    [client, 'thread-rename-input', 'the inline rename editor'],
    [client, 'course-export', 'the rail export-pack button'],
    [host, 'lessonThreads', 'thread groups ride the state feed and migration'],
    [client, 'threadAutoTitle', 'first-message thread auto-naming'],
    [client, 'lks14-threadmenu-plus', 'the plus-new thread row in the switcher'],
    [client, '/lookatstudy/api/active', 'activation route wired into the client'],
    [client, 'flex:0 0 var(--lks-rail-w,300px)', 'upstream 300px rail column (var fallback since the v0.29 pane-resize port)'],
    [client, 'clamp(480px,45%,800px)', 'upstream chat clamp column (row-relative)'],
    // the three-column fit (2026-11-26): the chat default is budgeted against
    // the notebook's 440, the switch floor sits on the trio's real minimum, and
    // the notebook's view tabs never break a label (the notebook has no hard
    // floor any more — it flexes in the 960–1100px band)
    [client, 'clamp(320px,min(clamp(480px,45%,800px),calc(100% - 446px)),800px)', 'three-column fit: the budgeted chat default'],
    [client, '@container (max-width: 960px)', 'three-column fit: the narrow switch floor'],
    [client, 'lks14-viewtab{white-space:nowrap}', 'three-column fit: view-tab labels never break'],
    [client, 'lks14-composer', 'the chat pane owns its composer (host composer untouched)'],
    [client, 'M2 3.2C3.2', 'sidebar entry icon (open-book glyph)'],
    // rail/tree contracts that survived the refactor
    [client, '章节测验', 'exam nodes'],
    [client, 'lks14-quiz', 'interactive quiz options'],
    [client, 'lks14-opt', 'quiz answer buttons'],
    [client, '课时掌握度', 'glyph tooltips'],
    [client, 'aria-disabled', 'lesson rows are real buttons (keyboard reach)'],
    [client, 'sectionDefaultOpen', 'rail sections collapse off the frontier'],
    [client, 'aria-expanded', 'section heads announce their collapse state'],
    [client, 'lks-btn-send stop', 'busy = the 3D stop twin (spinner retired from send per upstream; returns with exam-generating in P12)'],
    [client, 'lks-spin', 'spinner animation class'],
    [client, 'business-tertiary', 'soul-pill active tint stays positive'],
    // read-aloud dual-track (0.13.0, restored through the panel)
    [client, 'lks-readbar', 'read-aloud bar'],
    [client, 'read.engine.system', 'read-aloud degradation notice'],
    [client, 'speechSentencesOf', 'sentence splitter rides the client bundle'],
    [client, 'speechSynthesis', 'system-voice fallback engine'],
    [client, 'prewarm', 'next-sentence synthesis prefetch'],
    [host, 'attemptLesson', 'attempt-unlock host path'],
    [host, 'in_progress', 'four-state machine'],
    [host, 'createStudySurface', 'activation-gated tool surface'],
    [host, 'data.jsdelivr.com', 'jsdelivr data API tree fallback (upstream 2026-08-16 port)'],
    [host, 'deadlineMs', 'httpsGet hard deadline plumbing'],
    [host, "learner's own language", 'output-language directive'],
    [host, 'study_apply_design', 'tutor-design apply tool'],
    [host, 'design_required', 'import design protocol status'],
    [host, '3000-8000', 'lesson pacing rule rides the brief and prompt'],
    [client, 'esm.sh/shiki', 'shiki CDN loader (Phase 2 rendering, zero-dep bundle)'],
    [client, 'esm.sh/mermaid', 'mermaid CDN loader'],
    [client, 'esm.sh/elkjs', 'elkjs CDN loader (concept map layout)'],
    [client, 'cdn.jsdelivr.net/npm/katex', 'KaTeX CDN loader'],
    [host, 'normalizeMathNotation', 'math notation normalization rides the lesson pipeline'],
    [host, '/lookatstudy/api/tts', 'tts route (0.13.0)'],
    [host, 'Sec-MS-GEC', 'edge tts DRM token (0.13.0)'],
    [host, 'speechText', 'lesson speech text rides the state feed (0.13.0)'],
    [host, 'api/note/delete', 'note delete route (0.12.5)'],
    [client, 'settings.section', 'plugin settings page (dsh-native round)'],
    [client, 'conversation.composer.dock', 'composer dock status pill'],
    [client, 'tool.call.toolview', 'conversation-tab tool cards'],
    [client, 'lks-dockpill', 'dock pill styles'],
    [client, 'registerStudyLocale', 'locale namespace registration'],
    // 0.15.0 P1: the artifact channel (upstream artifacts/canvas port)
    [host, 'study_generate_quiz', 'practice card tool'],
    [host, 'recordArtifact', 'idempotent artifact recording'],
    [host, 'sanitizeQuiz', 'quiz artifact sanitization'],
    [client, 'QuizCard', 'interactive practice card'],
    [client, 'getPostQuizActions', 'post-quiz exits (never fewer than two)'],
    [client, 'quizProgressKey', 'quiz progress persistence'],
    [host, 'study_compare_table', 'compare-table artifact tool'],
    [host, 'study_code_walkthrough', 'code-walkthrough artifact tool'],
    [host, 'study_draw_diagram', 'diagram artifact tool'],
    [host, 'study_pose_guess', 'opening guess tool'],
    [client, 'ArtifactCard', 'artifact card dispatch (table/walkthrough/diagram/guess)'],
    [client, 'unseenArtifacts', 'notebook badge + sediment tracking'],
    [host, 'api/note/user', 'selection-to-note route (P2)'],
    [client, 'locateInModel', 'text-search highlight anchors (upstream v0.3.3 scheme)'],
    [client, 'applyHighlights', 'persisted highlight rendering'],
    [client, 'lks-quote-btn', 'the selection popover'],
    [host, 'api/review', 'SM-2 self-rating route (P3)'],
    [client, 'lks-ratecard', 'the review self-rating card'],
    [client, 'review.nudge', 'the due nudge toast'],
    [client, 'mergeRailSearch', 'the full-text search results panel (P4)'],
    [client, 'lks14-searchpanel', 'search panel styles'],
    [client, 'lks-propbanner', 'mastery proposal banner (P5)'],
    [client, 'lks14-thinking', 'the pre-text thinking row'],
    [client, 'lks14-switch', 'the narrow-mode pane switcher'],
    [client, 'effectiveOpen', 'user section-collapse overrides'],
    // 0.15.0 P6: the panel toast stack (upstream Toast port)
    [client, 'showStudyToast', 'toast entry point'],
    [client, 'SEVERITY_DURATION', 'per-severity toast durations'],
    [client, 'lks-toast', 'toast capsule styles'],
    // 0.16.0 P9a: the upstream v0.28 skin (1:1 UI port)
    [client, 'UPSTREAM_CSS', 'the upstream token+component skin layer'],
    [client, 'lks-ui', 'the skin scope class on the panel root'],
    [client, 'lks14-appheader', 'the floating XP/streak app header'],
    [client, 'lks14-righthalf', 'the header-over-row structural wrapper'],
    // 0.16.0 P9b → 2026-09-08 pivot: the course rail as a list (the balloon/
    // physics map is a deliberate deviation — quiet course tree instead)
    [client, 'ListSectionView', 'the list section renderer (head + lesson rows)'],
    [client, 'lks-raillist', 'the rail list wrapper'],
    [client, 'lks-lessorow', 'the lesson row (glyph + bar + badges)'],
    [client, 'lks-railsec-head', 'the quiet section toggle'],
    // 0.17.0 P10a (A-track): island zeroing + the audit gate
    [client, '.lks-ui .lks14-starter', 'starter chips ride the dark skin'],
    [client, 'lks-crown-sparkle', 'upstream feedback animations'],
    [client, '::-webkit-scrollbar', 'scoped dark scrollbar'],
    [client, '--cm-c0-fill', 'concept-map palette tokens'],
    [client, 'IconArrowUpFill16', 'SVG send glyph (emoji retired)'],
    // 0.17.0 P10b (B-track): the upstream rail frame + column skeletons
    [client, 'lks14-railtrack', 'map/import sliding panes'],
    [client, 'lks14-railtop', 'floating tab capsule + glass title card'],
    [client, 'lks14-emptycard', 'the empty-state card with 3D CTA'],
    [client, 'lks14-soulrow', 'mode pills ride the composer capsule'],
    [client, 'lks14-railcourse', 'course rows in the import pane'],
    // the phone form (2026-11-26): dsh 0.2.2's modal-drawer posture — the
    // entry row shuts the drawer it opened from; the pane-swipe guard and the
    // coarse-pointer block (touch sizes + 16px entry fields) ride the bundle
    [client, 'data-sidebar-drawer', 'phone form: drawer-mode detection (opening the panel shuts the drawer)'],
    [client, 'data-sidebar-mask', 'phone form: the drawer-mask fallback closer'],
    [client, 'swipeEligible', 'phone form: the pane-swipe guard'],
    [client, '@media (pointer: coarse)', 'phone form: touch sizes + 16px entry fields'],
    [client, '@container (max-width: 520px)', 'phone form: the compact app header'],
    [client, 'min-height:0;min-width:0', 'phone form: the narrow notebook lifts the 440px floor'],
    [client, '.lks14-starter{flex:none}', 'phone form: the starter row scrolls, its chips never squeeze'],
    [client, '.lks14-composertext{resize:none}', 'phone form: no resize grip under a finger'],
    // 0.18.0 P11a (C-track quick wins)
    [client, 'lks14-scrollfab', 'the scroll-to-bottom FAB'],
    [client, 'lks-btn-send stop', 'the stop twin of send'],
    [client, 'isStuck', 'sticky-follow fold'],
    [client, 'swipePane', 'touch pane swipe'],
    [client, 'pickRandomDue', 'interleaved random review'],
    [client, 'optionTone', 'select-then-submit quiz tone'],
    [client, 'attachCodeHeader', 'code block lang+copy header'],
    // 0.18.0 P11b (C-track closure)
    [client, 'lks14-reasoning', 'the streaming reasoning fold'],
    [client, 'lks14-toolchip', 'three-state tool call chips'],
    [client, 'lks-tip', 'GlobalTooltip portal'],
    [client, 'lks-confirmcard', 'ConfirmCard popover'],
    [client, 'data-row-key', 'per-message audio row anchor'],
    [client, 'lks-reading', 'karaoke sentence highlight'],
    [client, 'lks-flash-fade', 'note-locate flash'],
    [client, 'note/edit', 'note editing write route'],
    [client, 'note/pin', 'note pin write route'],
    // 0.18.0 P12 (D1): the exam-v2 surface
    [client, 'lks14-examstage', 'the exam five-state stage'],
    [client, 'lks14-examans', 'the answering layout'],
    [client, 'lks14-examresult', 'the settlement page'],
    [client, 'lks14-examleave', 'the leave-guard modal'],
    [client, 'buildAttemptShuffle', 'the attempt shuffle rides the bundle'],
    [client, 'exam/start', 'exam attempt start route'],
    [client, 'exam/submit', 'exam submit route'],
    [client, 'lookatstudy-exam-generate', 'the tutor bank prompt event'],
    // 0.18.0 P13 (D2): the celebration layer
    [client, 'lks14-celfx-canvas', 'the celebration canvas'],
    [client, 'lks14-celfx-reduced', 'the reduced-motion static layer'],
    [client, 'seedBurst', 'the pure burst seeder'],
    [client, 'stepParticle', 'the particle physics step'],
    [client, 'energy-full', 'the energy-full celebration kind'],
    // 0.18.0 P14 (D3): the canvas stage + the board tab
    [client, 'lks14-stage-tools', 'the zoom toolbar'],
    [client, 'canvas-zoom-fit', 'the fit button'],
    [client, 'zoomAtClamped', 'the vendored pan/zoom math'],
    [client, 'lks14-board', 'the board tab layout'],
    [client, 'board-canvas-stage', 'the board canvas stage'],
    [client, 'diagram-modal-stage', 'the mermaid modal stage'],
    [client, 'cmap-modal-stage', 'the concept-map modal stage'],
    [client, 'data-node-id', 'focus row anchor'],
    // 0.18.0 P15 (D5) removed 2026-09-08: the physics map retired with the map
    [client, 'rowStateClass', 'the lesson-row state fold'],
    [client, 'rowMasteryPct', 'the row mastery-bar fold'],
    // 0.18.0 D4: in-stream artifact hydration + the sediment backlog
    [client, 'hydrateArtifactRows', 'the artifact row hydrator'],
    [client, 'sedimentBacklog', 'the sediment backlog fold'],
    [client, 'lks14-inline-artifact', 'the inline artifact wrapper'],
    [client, 'ARTIFACT_TOOLS', 'the artifact tool map'],
    // 0.18.0 D6 → 2026-09-08: world switcher + streaming row spinner stay;
    // the env-* seasonal filters retired with the map
    [client, 'sectionWorldOf', 'the section world derivation'],
    [client, 'lks-lessorow-spin', 'the streaming row spinner badge'],
    [client, 'lks-worldswitch', 'the two-world switcher'],
    [client, 'lks-stream-note', 'the rail streaming notice'],
    // 0.18.0 D7: the import pane tabs + installer progress screen
    [client, 'importProgressOf', 'the import tool-chip fold'],
    [client, 'epubFolderPath', 'the epub tab path fold'],
    [client, 'lks14-importcta', 'the import CTA toggle'],
    [client, 'lks14-importprog', 'the installer progress screen'],
    [client, 'import-tab-', 'the five source tabs'],
    // 0.18.0 D8: the shared CodeBlock + the danger-zone boundaries
    [client, 'lks-codeblock', 'the shared code block card'],
    [client, 'wireCodeBlockCopy', 'the delegated copy wire'],
    [client, 'lks-renderfail', 'the boundary fallback surfaces'],
    [client, 'ContentBoundary', 'the content-zone boundary wrapper'],
    [client, 'md-codeblock', 'the codeblock testid'],
    [host, 'lks-codeblock', 'the pipeline emits the card host-side too'],
    // 0.18.0 P16: dual light/dark theme following the host
    [client, 'wirePanelTheme', 'the host-theme follow machinery'],
    [client, 'mermaidThemeVariables', 'the live mermaid palette'],
    [client, "data-lks-theme='light'", 'the light token override block'],
    [client, '--shiki-light', 'the shiki light flip'],
    [client, "data-lks-theme='light'] .lks14-railhead", 'the light chrome sweep'],
    // 0.18.0 P17: host-capability replacements
    [client, 'lks14-ctxring', 'the context ring + figures panel'],
    [client, 'lks14-threadchip', 'the thread switcher chip + menu'],
    [client, 'lks14-palette', 'the command palette'],
    [client, 'lks-modelface', 'the model face chip'],
    [client, 'lks-hdr-zoom', 'the font-scale pair'],
    [client, 'lks-btn-attach', 'the composer attach button'],
    // issue #3: the chat feed's enhance pass (KaTeX/code/diagram cards on
    // finalized assistant rows) + the raw-text speech source
    [client, 'lksFeedEnhanced', "the feed's enhance marker"],
    [host, '29360128', 'the attachment route\u2019s lifted 28 MiB body cap (issue #4)'],
    // upstream v0.33 language-course axis: taught-language flag + posture block
    [host, 'languageTarget', 'the language-course flag (import protocol + course state)'],
    [host, '语言教学姿态', 'the language-teaching posture block in the snapshot'],
    // v0.29 pane-resize port: the drag handles + the container-var width model
    [client, 'lks14-panehandle', 'the pane-resize drag handles'],
    [client, '--lks-rail-w', 'the container-level pane width vars'],
    [host, 'historyBudget', 'the budget flag + directive host-side'],
    [host, 'registerStudyCommand', '/study slash command'],
    // issue #14: the quiz fold bar (FoldableQuizCard rides the shared fold
    // store — backlog starts folded) + the persisted completion-hook receipt
    [client, 'FoldableQuizCard', 'the quiz card fold wrapper'],
    [client, 'hooked', 'the completion-hook receipt field'],
  ]
  const forbidden = [
    [client, 'agentReady', 'stale agentReady gate (removed in 0.4.1)'],
    [client, '📚', 'emoji icon on starter/import buttons (replaced by ic_ds glyphs in 0.7.1)'],
    [client, 'markmap', 'retired mind-map view + its CDN trio (upstream v0.26.0 port)'],
    [client, 'conversation.view', 'the conversation.view tab (removed in 0.14.0 — the study surface is a sidebar-entry panel)'],
    [client, 'conversation-composer-overlay', 'the tab-era composer overlay mode (0.14.0 removed the host-composer coupling)'],
  ]
  const checks = [
    ...required.map(([src, needle, label]) => ({ ok: src.includes(needle), label: `bundle contains ${label} (${JSON.stringify(needle)})` })),
    ...forbidden.map(([src, needle, label]) => ({ ok: !src.includes(needle), label: `bundle free of ${label}` })),
    // The dsh.client manifest must keep the boot-tier prefetch flag (the study
    // tab's first open would otherwise pay a bundle fetch) and the locale edge.
    (() => {
      const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
      const decl = pkg.dsh?.client ?? {}
      return {
        ok: decl.immediately === true && Array.isArray(decl.inject) && decl.inject.includes('locale'),
        label: 'dsh.client manifest: immediately:true + locale inject edge',
      }
    })(),
  ]
  return { exit: 0, checks }
})

gate('secrets', () => {
  // "The key never enters the public repo" as a machine gate, not a promise.
  // Scans every git-tracked file AND every built lib/ artifact (audit B10: the
  // tarball bytes — what `pnpm pack` actually ships — were never scanned
  // before) for (a) KEY=value assignments, (b) well-known token value shapes,
  // (c) the actual Z_AI_API_KEY value when present in this shell's env (CI has
  // no key → (c) self-skips there; wiring it into CI secrets is an owner
  // decision — the env-only red line stands). Hits report file + kind only,
  // never the matched text — the gate must not become the leak.
  // PUBLIC_PROTOCOL_CONSTANTS are allowlisted by exact literal before scanning:
  // Microsoft's Edge read-aloud client token ships inside the public Edge
  // extension bundle and every public edge-tts implementation — it is a wire
  // protocol constant, not a credential. Nothing else is exempt.
  const PUBLIC_PROTOCOL_CONSTANTS = ['6A5AA1D4EAFF4E9FB37E23D68491D6F4']
  const ls = spawnSync('git', ['ls-files'], { encoding: 'utf8' })
  if (ls.status !== 0) return { exit: 1, checks: [{ ok: false, label: `git ls-files failed: ${ls.stderr?.trim()}` }] }
  const tracked = ls.stdout.split('\n').map(s => s.trim()).filter(Boolean)
  const libArtifacts = existsSync('lib') ? readdirSync('lib').map(f => `lib/${String(f)}`) : []
  const ASSIGNMENT = /(API_KEY|SECRET|TOKEN|PASSWORD)[ \t]*=[ \t]*['"]?[A-Za-z0-9_\-+/=]{8,}/
  // Audit C25: config-shaped leaks (YAML/JSON `token: "..."`, camelCase keys)
  // and well-known token value prefixes the old patterns missed entirely.
  const CONFIG_LEAK = /(api[_-]?key|secret|token|password|passwd|credential)[ \t]*[:=][ \t]*['"][A-Za-z0-9_\-+/=.]{16,}['"]/i
  const TOKEN = /sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_\-]{30,}/
  const live = process.env.Z_AI_API_KEY
  const scan = (f) => {
    let body
    try { body = readFileSync(f, 'utf8') } catch { return null }
    for (const c of PUBLIC_PROTOCOL_CONSTANTS) body = body.replaceAll(c, '<public-protocol-constant>')
    const kinds = []
    if (ASSIGNMENT.test(body)) kinds.push('key-assignment')
    if (CONFIG_LEAK.test(body)) kinds.push('config-leak')
    if (TOKEN.test(body)) kinds.push('token-pattern')
    if (live && live.length >= 8 && body.includes(live)) kinds.push('live-key-value')
    return kinds.length > 0 ? `${f} (${kinds.join(', ')})` : null
  }
  const hits = [...tracked, ...libArtifacts].map(scan).filter(Boolean)
  const artifacts = ['livetest-output.md', 'livetest-judge-output.md', 'livetest-design-output.md', 'livetest-design-state.json', 'livetest-design-err.log']
  const trackedLive = artifacts.filter(a => tracked.includes(a))
  return {
    exit: 0,
    checks: [
      { ok: hits.length === 0, label: hits.length === 0 ? `scanned ${tracked.length} tracked + ${libArtifacts.length} built files — no key assignments, no token patterns${live ? ', live key value absent' : ''}` : `LEAK: ${hits.join(' | ')}` },
      { ok: trackedLive.length === 0, label: trackedLive.length === 0 ? 'live artifacts (livetest/judge outputs, state) stay untracked' : `tracked live artifacts: ${trackedLive.join(', ')}` },
    ],
  }
})

if (failed.length > 0) {
  console.log(`\nVERIFY: FAILED at ${failed.join(', ')}`)
  process.exit(1)
}
console.log('\nVERIFY: PASS — tests, build, and bundle assertions all green (machine-checked).')
