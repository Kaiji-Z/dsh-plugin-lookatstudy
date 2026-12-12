# dsh-plugin-lookatstudy

**English** | [简体中文](README.zh-CN.md)

Turn any markdown document, local folder, or GitHub learning repository into a guided course inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) — your dsh agent becomes a full AI tutor with the interaction design of [LookatStudy](https://github.com/Kaiji-Z/LookatStudy): per-concept knowledge tracking, mastery-driven progression, spaced repetition, mastery proposals, friction awareness, learner memory, a Cornell notebook, an in-chat proposal card, exam mode with star grades, XP & streak, bilingual lessons, read-aloud (Edge TTS with a system-voice fallback), and a rich blackboard (KaTeX math, syntax-highlighted code, mermaid diagrams, concept-map views). Learning engine modules are vendored from LookatStudy (MIT).

## Screenshots

<p align="center">
  <img src="docs/media/overview.png" alt="The three-column study panel (light theme)" width="100%">
</p>
<p align="center"><b>The 学习 panel</b> — LookatStudy's UI 1:1 in the host's light theme (the panel follows the host's dark/light switch live): the floating XP/streak app header, the three-column surface ladder (rail / chat / notebook, depth by color step), 3D push-down buttons, and the chat's typing dots; opened from the sidebar's 学习 row.</p>

<table>
  <tr><th width="46%" align="left">图</th><th align="left">说明</th></tr>
  <tr>
    <td><img src="docs/media/course-rail.png" width="100%" alt="Course rail list"></td>
    <td valign="top"><b>课程栏</b> — the course tree as a quiet list (a deliberate deviation from upstream's gamified map): collapsible section heads with done/total counts, lesson rows carrying the status glyph (locked / available / in-progress / mastered crown / purple exam), inline mastery bars, due badges, streaming spinners, and hover tooltips that explain every state; the focused row is brand-edged.</td>
  </tr>
  <tr>
    <td><img src="docs/media/blackboard-lesson.png" width="100%" alt="讲解 lesson page"></td>
    <td valign="top"><b>讲解</b> — server-sanitized markdown rendered rich on demand: KaTeX formulas, syntax-highlighted code (shared copy-to-clipboard blocks), mermaid diagrams with a zoomable canvas stage (CDN loaders, silent degrade offline), and the bilingual interleave when a translation exists.</td>
  </tr>
  <tr>
    <td><img src="docs/media/concept-map.png" width="100%" alt="Concept map"></td>
    <td valign="top"><b>🕸 概念图</b> — the lesson's knowledge components laid out as a draw.io-style concept graph (bundled ELK layout, no external service); weak concepts (mastery &lt;70%) glow amber.</td>
  </tr>
</table>

## Install

```sh
dsh plugin add dsh-plugin-lookatstudy        # from npm
# or from a tarball:
dsh plugin add ./dsh-plugin-lookatstudy-0.2.1.tgz
```

Works with any profile. In the `web` profile the plugin additionally serves the study panel's HTTP API and loads its browser half; headless profiles get the plain tool surface.

## Upgrade

```sh
dsh plugin remove dsh-plugin-lookatstudy
dsh plugin add dsh-plugin-lookatstudy        # resolves the latest version
```

Re-running `dsh plugin add` with the same version silently keeps the old copy — the remove + add pair is what forces the switch. Restart the host afterwards so the new bundle loads. Your learning data (courses, notes, review history) lives in the profile's `state.json`, outside the package — upgrading never touches it.

## The two surfaces

**1. The tutor (chat).** Talk to the agent: *"import https://github.com/microsoft/AI-For-Beginners and teach me lesson 1"*, *"what reviews are due today?"*. The tutor persona (stable core + one of three souls — `guide` 引导 / `direct` 直讲 / `practice` 实战) drives the full LookatStudy loop:

- **Knowledge components (KC)** — on first teaching a lesson the tutor derives 2–7 concepts (`study_define_concepts`); every graded answer is attributed (`study_record_answer` with `concept`); per-concept BKT runs and **lesson mastery is the weakest concept** — quizzes target ⚡weak ones first.
- **Mastery-driven progression** — ≥50% unlocks the next lesson early; ≥90% graduates and schedules the first SM-2 review; answers also nudge the review schedule.
- **Mastery proposals (propose → apply)** — at ≥85% plus a convincing Feynman-style explanation the tutor proposes early graduation and **waits for the learner's yes/no**; only the explicit decision applies it.
- **Friction awareness** — confusion/blocks/frustration are silently logged (`study_report_friction`) and surface as ⚡😣 weak spots.
- **Learner memory** — three slots (global style / per-course pattern / per-lesson gap), read-merge-write (`study_remember`).
- A dynamic **learner snapshot** (focus, strategy band, weak concepts, friction, memory, due count, pending proposal) is injected as runtime context every turn.

**2. The study panel (`dsh.client`).** A 「学习」 row in the dsh sidebar (below 新会话, alongside other plugin entries) opens a full-takeover panel arranged like upstream LookatStudy's own app — three columns wearing the upstream v0.28 skin (LookatStudy's verbatim token ladder under `.lks-ui`, riding the host's `--dsw-*` tokens for host-chrome surfaces) and following the host's dark/light theme live; closing it (or navigating to any session) hands the center column straight back to the host:

| Column | What you get |
|---|---|
| 左 · 课程 | Course picker, progress, due box with one-click review kickoff, lesson tree (gating, mastery bars, ⚡😣 weak spots, clickable focus), one-click demo import when empty |
| 中 · 导师 | The tutor conversation with its OWN composer — the panel never touches dsh's host composer. Sending (or tapping a starter) is the single entry into a lesson thread: the panel activates the study surface if dormant, creates the lesson's session on the host, and prompts through the host's session face; replies stream back from the session's event window and render through the plugin's markdown pipeline. Soul pills (直讲/引导/实战) ride the column head; the tutor's quiz options (A–D) render as clickable answer buttons under the latest reply |
| 右 · 黑板 | The focus lesson's 讲解 (server-sanitized markdown, rendered rich on demand: KaTeX / syntax highlighting / mermaid), a 🕸 concept-map view of the same lesson, the Cornell 笔记 three zones (each note deletable with an armed confirm), and the read-aloud bar — 朗读本课 speaks the lesson sentence-by-sentence through Microsoft's Edge neural voices (host-side synthesis, disk-cached; falls back to the browser's system voice offline) with the current sentence highlighted |

Clicking a lesson in the rail only FOCUSES it — progress updates, the blackboard switches, zero model traffic (upstream's exact interaction). The tutor engages only when you send. Every course-tree glyph, tag, and mastery bar carries a hover tooltip explaining its meaning.

**The 0.16–0.18 alignment round** brought the rest of upstream's surface 1:1: celebration particles anchored to the card that earned them, exam-v2's five-state flow (generating → ready → answering with a per-question timer + KC chips → star settlement with KC breakdown and review → retry; a leave guard intercepts mid-exam navigation), in-stream artifact cards you can answer inline, a tabbed import pane with an installer-style progress screen, selection-to-note anchors with 回到原文 locate, the review surface, full-text search with world switching, ErrorBoundary-guarded markdown with shared copyable code blocks, per-message read-aloud with sentence karaoke (n/total), attachments (paperclip/paste → study workspace → the tutor cites them), a context meter + model chip on the composer, Cmd+K lesson palette, a thread switcher for open lesson threads, A−/A+ zoom tiers, and the C1 scroll contract (sticky follow, back-to-bottom FAB with the streaming pulse, stop button mid-turn).

**The 0.20 revision round** answered a full-panel critique: the companion creature was removed entirely (owner decision), section exams moved into the center column at full column width, the unlabeled thread-pill strip became ONE labeled chip (「{n} 条对话」) opening a current-marked menu, tooltips track the cursor exactly under the A−/A+ zoom tiers, and the context meter became the host's own arrangement — a hover ring beside send whose maximum reads the REAL model capacity resolved host-side (the composition's default model → the provider catalog), with a click-open figures panel breaking usage down into system/tools/messages.

**The upstream-catch-up arc (0.21–0.27)** followed LookatStudy's own evolution: drag-resizable columns with double-click reset; a thread GROUP per lesson (upstream v0.5's settled model — every lesson owns many named threads behind one chip, and 0.23.0's optional course scope runs one continuous thread across the whole course, with the progression-boundary terms honed per granularity); the tutor's thinking streams in live; translations read as a three-state switcher in the blackboard (structure-first slicing, interface-language pairing); imports run in a dedicated course-less session (the funnel watches only its own window, and a fresh install with zero courses can import); the learner profile arrived (style dims, MBTI shortcut, motive stage — AI suggestions resolve in settings) together with upstream v0.35's anti-farming spine (finishing a lesson always raises a proposal — the tutor never graduates you directly; AI-written mastery caps at 0.85 until a human grades; answer spam is rate-limited); and upstream v0.39/v0.41 closed the loop: per-lesson review sessions (a recall-first review posture, the 3-key fallback strip, an honest SM-2 close-out with weak-point continuity) and the undo strip that reverts an applied proposal system-side. The JSON course pack also gained a real import route: export `.json` from the rail, re-import it through the pack tab — deterministic, zero tutor turn.

**The 0.28–0.31 polish rounds**: an opt-in ecosystem-theme bridge (the panel's palette can follow host theme plugins), the sidebar self-heal observer gated off the hot path (a thousand-event session can no longer freeze the host), chat selection (select text in the stream → 提问这段 quotes it into the composer, 加笔记 writes an anchored note; marks redraw through the CSS Highlight API), the composer grows with its draft, a read-aloud engine row (bring your own external TTS endpoint — the settings status names which engine actually answered), and the quiz completion hook tells the tutor WHICH questions were missed.

**Phones and narrow windows.** dsh 0.2.2 ships a phone posture — below 768px the sidebar becomes a modal drawer and the center column is the whole screen — and the panel follows it. On a phone the 「学习」 row lives in that drawer; tapping it opens the panel and closes the drawer behind it, the three columns fold into a 课程 / 对话 / 黑板 switch (swipe between panes), the blackboard gives up its desktop minimum width, the header drops what does not fit, text fields step to 16px (no iOS focus zoom) and the controls grow to thumb size. The same narrow layout serves a desktop window too narrow for the column trio (below ~960px of panel width), and the trio itself now flexes instead of clipping down to that floor. Verified under Chromium touch emulation at phone and tablet viewports (`scripts/probe-phone.mjs`), not on physical devices; the on-screen keyboard has not been tested.

**Every host generation.** One bundle serves the whole dsh line, verified against host releases from 0.1.1-rc through 0.3.0-alpha.1: the panel feature-detects each face it uses instead of assuming one host shape — session staging, the drawer toggle, and the model catalog, which dsh 0.2.3-a3 moved to its own Remote namespace. A newer host may hand the panel only the tail of a long conversation; the panel pages it back. The header's model chip names the thread's actual model from the first open (it used to show a placeholder until you switched threads) and, on a phone, caps its own width so a long model name never squeezes the course title.

All study state comes from one shared 3 s poll over `/lookatstudy/api/state`. The host is exactly the conversation-model + agent-turn engine; the panel owns the UI, the host owns the loop.

## dsh-native surfaces

Beyond the tab, the plugin rides the host's own integration points:

- **Bilingual UI** — the whole client half registers a `lookatstudy` locale namespace (zh/en, key parity enforced); switch the host language and the study panel follows.
- **Settings page** — a `settings.section` entry in the host settings shell: the learner-profile editor (style dims, MBTI shortcut, motive stage) + the AI-suggestion consumer, teaching style, study mode on/off, follow-host-theme toggle, the read-aloud engine row (external endpoint / Edge / fallback status), read-only stats (courses/XP/streak) and the state-file path.
- **`/study` command** — bare `/study` activates a dormant install and queues the kickoff prompt; `/study <text>` queues that request. Works wherever slash commands do.
- **Composer dock pill** — `conversation.composer.dock` entry showing ⚡due · 🔥streak · Lv while active (renders nothing while dormant).
- **Tool cards in the conversation tab** — keyed `tool.call.toolview` entries for `study_record_answer` (✓/✗ + concept), `study_lesson`, `study_due_reviews`, `study_exam_result`.
- **Boot-tier prefetch** — `dsh.client.immediately: true`, so the sidebar 学习 row renders on first paint with no bundle fetch.

## Tool surface (34)

Import: `study_import_markdown` / `study_import_folder` (12 doc formats incl. EPUB/DOCX/PPTX/PDF text) / `study_import_github` (jsDelivr CDN, works where github.com is unreachable) / `study_import_url` (articles, arXiv, B站 CC subtitles) + `study_apply_design` (the tutor-designed structure protocol)
Learn: `study_courses` (progress + full-text search), `study_map`, `study_lesson`
Progress: `study_define_concepts`, `study_record_answer`, `study_complete_lesson`, `study_exam_result` (star grades), `study_exam_bank_apply` (the tutor-authored exam bank)
Artifacts (0.15.0): `study_generate_quiz` (interactive practice card), `study_pose_guess`, `study_compare_table`, `study_draw_diagram` (mermaid), `study_code_walkthrough` — each renders as an in-panel card and settles into the notebook
Memory: `study_consolidate`, `study_translate_lesson` (bilingual lessons), `study_export` (course pack markdown)
Proposals: `study_propose_mastery`, `study_resolve_proposal`, `study_update_profile` (learner-profile suggestions)
Reviews: `study_due_reviews`, `study_record_review`, `study_end_review_session` (the v0.39 SM-2 close-out)
Awareness: `study_report_friction`, `study_remember`, `study_notes`, `study_note_save`
Misc: `study_set_mode`, `study_delete_course`, `study_restore_course`

## Configuration (cordis.yml patch layer)

```yaml
- id: lookatstudy
  name: dsh-plugin-lookatstudy
  config:
    mode: guide          # direct | guide | practice — initial soul; persists in state afterwards
    statePath: ''        # default: $DSH_HOME/lookatstudy-plugin/state.json
```

## What is intentionally not restored

The companion creature is NOT ported (a minimal DOM port shipped in 0.15.0 and was removed on owner decision after 0.19.0). Persistent text highlighting is ported through text-search anchors (selection → 提问这段/加到笔记, quotes restore as marks). Read-aloud itself IS ported (0.13.0) — Edge neural voices synthesized host-side with the browser's speechSynthesis as fallback. Everything else — engine, contracts, data models, exam mode with star grades, XP & streak, bilingual translation, image inlining, math/code/diagram rendering — is ported (diagram renderers load from CDN on demand and degrade silently offline).

## Development

```sh
pnpm exec tsdown        # build lib/ (host + client entries, peers external)
pnpm test               # node:test cases over the real source (no key needed)

# iterate against a live dsh (needs a deepseek-harness checkout):
pnpm dsh web --patch ../dsh-plugin-lookatstudy/cordis.dev.yml   # run from the harness checkout
# then open the served URL and click the 学习 row in the sidebar
```

Layout: persona + snapshot context in `src/index.ts`, tools in `src/tools.ts`, state transitions in `src/state.ts`, the study panel's HTTP API in `src/dashboard.ts`, sanitized markdown in `src/markdown.ts` (shared by the host routes and the client bundle), the browser half in `src/client/` (`index.ts` registrations, `shell-entry.ts` the DOM sidebar row + center-column takeover, `panel.tsx` the upstream-arranged three columns, `session-feed.ts` the session-event-window → chat-rows fold, `data.ts` shared poll store, `styles.ts` injected `--dsw-*` stylesheet), UI card projections in `src/cards.ts`, vendored zero-dependency engine in `src/vendor/` (see each file's provenance header; every plugin-side patch is documented there).

Publishing note: `exports` must keep `"./package.json": "./package.json"` — the web bundle's client-module scanner resolves it to discover the `dsh.client` browser half. When re-installing a rebuilt tarball into a profile, remove the old one first or bump the version (pnpm reuses same-spec tarballs).

## License

MIT. Engine modules vendored from LookatStudy (MIT).
