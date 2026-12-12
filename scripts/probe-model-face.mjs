/**
 * Model-face probe (the dsh 0.2.3-a3 models-remote round): the header's model
 * chip reads the catalog off whichever Remote namespace the host publishes —
 * `remote.models.catalog()` from 0.2.3-a3, `remote.session.modelCatalog()`
 * on every earlier host — so the picker must open with providers on EVERY
 * generation. Five checks, run AFTER probe-alpha-staging on the same seed
 * (it needs the seeded lesson's BOUND thread; a fresh seed has none):
 *  1. the chip is enabled on a lesson with a bound thread (both faces resolved)
 *  2. the chip NAMES the thread's model on a fresh open — the placeholder used
 *     to survive it (the projection effects read before the feed staged the
 *     thread; caught on both generations this round)
 *  3. clicking it lists at least one provider group with a model — the read
 *     reached the namespace this host has, without 'remote.models' in the
 *     plugin's static inject list (that key is absent on earlier hosts)
 *  4. the WRITE path: re-picking the thread's CURRENT model (the popover's
 *     `on` row — a no-op selection, the thread keeps its model) lands the
 *     success toast. `selectModel` never left `remote.session`, but this
 *     host's response envelope has to unwrap; a real switch is never made.
 *     (The host re-saves the deployment's default selection in the background
 *     — the same model the probe thread was minted with.)
 *  5. zero page errors and zero React console errors (the client runs React 19
 *     from 0.2.3-a2 — a removed-API use surfaces here), across the whole run
 * READ-ONLY for learner state beyond the seeded course's own focus (the seed
 * is restored by the round's close-out); the only host write is the no-op
 * re-selection on the probe-born thread. The context locale is PINNED zh-CN
 * (the panel's mount effect posts the host interface language to /api/prefs).
 * Usage: node scripts/probe-model-face.mjs <token> [--url http://127.0.0.1:3081]
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const token = process.argv[2]
if (token === undefined || token === '') {
  console.error('usage: probe-model-face.mjs <token> [--url base]')
  process.exit(2)
}
const baseIdx = process.argv.indexOf('--url')
const base = baseIdx > 0 ? process.argv[baseIdx + 1] : 'http://127.0.0.1:3081'

const require = createRequire('D:/Users/kaiji/vibecodingKJ/clones/deepseek-ai/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/package.json')
const { chromium } = require('playwright')

const STATE_PATH = 'D:/Users/kaiji/.dsh/lookatstudy-plugin/state.json'
const seeded = () => {
  const course = JSON.parse(readFileSync(STATE_PATH, 'utf8')).courses.find(c => c.title === '跨代舞台探针课')
  return { courseId: course?.id ?? null, lessonId: (course?.sections[0]?.lessons ?? []).find(l => l.kind === 'study')?.id ?? null }
}

const results = []
const probe = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ executablePath: 'C:/Users/kaiji/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe' })
const page = await browser.newPage({ viewport: { width: 1560, height: 940 }, locale: 'zh-CN' })
const pageErrors = []
const consoleErrors = []
page.on('pageerror', e => { pageErrors.push(String(e)) })
page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()) })

await page.goto(`${base}/?token=${token}`, { waitUntil: 'domcontentloaded' })
// the host's fresh-profile notice modal (0.2.0-rc+) — dispatched, never clicked
const dismissHostNotice = () => page.evaluate(() => {
  for (const modal of document.querySelectorAll('div[role="presentation"]')) {
    const button = [...modal.querySelectorAll('button')]
      .find(b => (b.textContent ?? '').trim() !== '' && b.closest('.lks14-shell-view') === null)
    if (button === undefined) continue
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    return true
  }
  return false
})
if (await dismissHostNotice()) await page.waitForTimeout(1000)
const release = await page.evaluate(() => {
  const boot = window.__DSH_BOOT__
  return boot === undefined ? null : { version: boot.release?.version ?? null, commit: boot.release?.commit ?? null }
})
console.log(`  (boot release: ${JSON.stringify(release)})`)

await page.waitForSelector('[data-dsh-lookatstudy-entry]', { timeout: 45000 })
await page.click('[data-dsh-lookatstudy-entry]')
await page.waitForSelector('.lks14-shell-view', { timeout: 45000 })
const { courseId, lessonId } = seeded()
if (courseId === null || lessonId === null) throw new Error('seeded course not found — run probe-alpha-staging-seed + probe-alpha-staging first')
await page.selectOption('.lks-set-select', courseId)
await page.waitForTimeout(800)
await page.click(`[data-node-id="${lessonId}"]`)

// —— 1. the chip is enabled: both faces resolved on this host ——
let enabled = false
try {
  await page.waitForSelector('[data-testid="model-face-chip"]:not([disabled])', { timeout: 45000 })
  enabled = true
} catch { /* stays false — the diag below says why */ }
const chipDiag = await page.evaluate(() => {
  const chip = document.querySelector('[data-testid="model-face-chip"]')
  return chip === null ? 'chip absent' : `disabled=${String(chip.disabled)} text="${(chip.textContent ?? '').trim()}"`
})
probe('1 model chip enabled on a lesson with a bound thread', enabled, chipDiag)

// —— 2. the chip NAMES the thread's model on a fresh open ——
// The placeholder (model.unknown) used to survive a fresh open: the
// projection effects read before the feed staged the thread and never ran
// again (caught on both generations this round) — only a thread switch
// revealed the model. Resolves one attach later than the enabled state.
let named = false
let namedDetail = 'chip never enabled (check 1)'
if (enabled) {
  const PLACEHOLDERS = new Set(['当前模型', 'Current model'])
  let state = null
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    state = await page.evaluate(() => {
      const chip = document.querySelector('[data-testid="model-face-chip"]')
      return { tooltip: chip?.getAttribute('data-tooltip') ?? '', label: (chip?.textContent ?? '').trim() }
    })
    if (!PLACEHOLDERS.has(state.label) && state.tooltip.includes(' / ')) break
    await page.waitForTimeout(500)
  }
  named = state !== null && !PLACEHOLDERS.has(state.label) && state.tooltip.includes(' / ')
  namedDetail = `label="${state?.label ?? ''}" tooltip="${state?.tooltip ?? ''}"`
}
probe('2 the chip names the thread\'s model on a fresh open (not the placeholder)', named, namedDetail)

// —— 3. the picker lists providers ——
let groups = 0
let models = 0
if (enabled) {
  await page.click('[data-testid="model-face-chip"]')
  try {
    await page.waitForSelector('[data-testid="model-face-pop"] .lks-modelface-model', { timeout: 30000 })
  } catch { /* counted below */ }
  ;({ groups, models } = await page.evaluate(() => ({
    groups: document.querySelectorAll('[data-testid="model-face-pop"] .lks-modelface-group').length,
    models: document.querySelectorAll('[data-testid="model-face-pop"] .lks-modelface-model').length,
  })))
  // close WITHOUT picking: the popover unmounts on the next chip toggle
  if (await page.evaluate(() => document.querySelector('[data-testid="model-face-pop"]') !== null)) await page.click('[data-testid="model-face-chip"]')
}
probe('3 the catalog read lists providers on this host generation', groups >= 1 && models >= 1, `groups=${String(groups)} models=${String(models)}`)

// —— 4. the write path: re-pick the CURRENT model (a no-op selection) ——
// The popover's `on` row is the thread's own model; picking it sends the same
// provider/model again, so nothing about the thread changes — but the request
// crosses this host's Remote channel and its answer has to unwrap.
let pickOk = false
let pickDetail = 'the picker listed nothing (check 3)'
if (groups >= 1 && models >= 1) {
  const chipState = () => page.evaluate(() => {
    const chip = document.querySelector('[data-testid="model-face-chip"]')
    return { tooltip: chip?.getAttribute('data-tooltip') ?? '', label: (chip?.textContent ?? '').trim() }
  })
  const before = await chipState()
  // let earlier toasts (the review nudge fires once per panel open, 5s) leave
  // first — best effort; whatever is still on screen is remembered below
  await page.waitForFunction(() => document.querySelector('.lks-toast') === null, null, { timeout: 8000 }).catch(() => {})
  // toasts already on screen are not this pick's
  const stale = new Set(await page.evaluate(() => [...document.querySelectorAll('.lks-toast')].map(t => (t.textContent ?? '').trim())))
    await page.click('[data-testid="model-face-chip"]')
    // the popover refetches the catalog on every open — wait for the rows
    // before looking for the current one (counting at once raced the remote
    // round trip on the rc.5 host and read an empty popover)
    await page.waitForSelector('[data-testid="model-face-pop"] .lks-modelface-model', { timeout: 30000 }).catch(() => {})
    const hasCurrent = await page.locator('[data-testid="model-face-pop"] .lks-modelface-model.on').count()
  if (hasCurrent < 1) {
    pickDetail = `no 'on' row — the thread's current model (${before.tooltip}) is not in the catalog, the write path went unexercised`
    if (await page.evaluate(() => document.querySelector('[data-testid="model-face-pop"]') !== null)) await page.click('[data-testid="model-face-chip"]')
  } else {
    const t0 = Date.now()
    await page.click('[data-testid="model-face-pop"] .lks-modelface-model.on')
    const clickMs = Date.now() - t0
    // poll the DOM for a toast that was NOT on screen before the pick. A
    // selector wait latches onto the first match — an older toast leaving at
    // that moment detaches under the read and reads as "no toast" (live catch).
    let toast = null
    for (let i = 0; i < 100 && toast === null; i++) {
      const seen = await page.evaluate(() => [...document.querySelectorAll('.lks-toast')].map(t => ({ severity: t.getAttribute('data-severity'), text: (t.textContent ?? '').trim() })))
      toast = seen.find(t => !stale.has(t.text)) ?? null
      if (toast === null) await page.waitForTimeout(200)
    }
    const after = await chipState()
    const popoverClosed = await page.evaluate(() => document.querySelector('[data-testid="model-face-pop"]') === null)
    pickOk = toast !== null && toast.severity === 'success' && after.tooltip === before.tooltip && popoverClosed
    pickDetail = `re-picked "${before.tooltip}" — toast ${toast === null ? 'NONE within 20s' : `${String(toast.severity)} "${toast.text}"`} · click ${String(clickMs)}ms · label "${before.label}" → "${after.label}" · popover ${popoverClosed ? 'closed' : 'still open'}`
  }
}
probe('4 re-picking the current model lands the success toast (the selectModel write path, a no-op selection)', pickOk, pickDetail)

// —— 5. zero errors ——
await page.waitForTimeout(1500)
const reactErrors = consoleErrors.filter(t => /react/i.test(t))
probe('5 zero page errors across the run', pageErrors.length === 0, pageErrors[0]?.slice(0, 120) ?? '')
probe('5 zero React console errors (React 19 client runtime)', reactErrors.length === 0, reactErrors[0]?.slice(0, 160) ?? '')
for (const t of consoleErrors) console.log(`  (console.error: ${t.slice(0, 160)})`)

await browser.close()
const failed = results.filter(r => !r.ok)
console.log(failed.length === 0 ? `ALL ${String(results.length)} PASS` : `${String(failed.length)}/${String(results.length)} FAIL`)
process.exit(failed.length === 0 ? 0 : 1)
