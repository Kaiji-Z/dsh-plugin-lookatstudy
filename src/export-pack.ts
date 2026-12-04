/**
 * Course-pack export (upstream exportPack alignment): serialize one course
 * into a self-contained, re-importable artifact. Two shapes from one pass:
 *
 *   - the JSON pack — machine-readable, the exact round-trip vehicle: it
 *     carries everything markdown cannot (languageTarget, exam kinds), and
 *     `packToParsedCourse` rebuilds a ParsedCourse that importCourse accepts,
 *     restoring the course (title tree + verbatim bodies) deterministically —
 *     pass its attached `languageTarget` back as importCourse's 5th argument
 *     (ParsedCourse itself has no such field).
 *   - the markdown rendering — `# course / ## section / ### lesson` + bodies,
 *     the zero-LLM parser's own format: paste-importable everywhere (this
 *     panel's md/pack tabs, upstream LookatStudy, any markdown tool).
 *
 * Upstream refuses to export folder-imported courses (their plan store embeds
 * private machine paths); this plugin keeps every lesson body in state.json,
 * so ALL sources export. Lesson bodies cannot contain H1-H3 by construction
 * (they were parsed from between heading markers), so the markdown tree never
 * corrupts; code fences ride the parser's fence state machine verbatim.
 * @module dsh-plugin-lookatstudy/export-pack
 */

import type { CourseState, LearningState } from './state.ts'
import type { ParsedCourse, ParsedSection } from './vendor/markdown-course.ts'
import { titleToAnchor } from './vendor/markdown-course.ts'

interface CoursePack {
  kind: 'lookatstudy-course-pack'
  version: 1
  exportedAt: string
  course: {
    title: string
    languageTarget: string | null
    sections: Array<{ title: string; lessons: Array<{ title: string; kind: string; body: string }> }>
  }
}

/** Find the course for export; null when the id is unknown. */
export function findCourseForPack(state: LearningState, courseId: string): CourseState | null {
  return state.courses.find(c => c.id === courseId) ?? null
}

/** The machine-readable pack: everything needed to restore the course. */
export function coursePackOf(course: CourseState, now: Date = new Date()): CoursePack {
  return {
    kind: 'lookatstudy-course-pack',
    version: 1,
    exportedAt: now.toISOString(),
    course: {
      title: course.title,
      languageTarget: course.languageTarget ?? null,
      // exam nodes are DERIVED structure — importCourse re-injects one per
      // section on re-import, so packing them would duplicate on the way back
      sections: course.sections.map(s => ({
        title: s.title,
        lessons: s.lessons.filter(l => l.kind !== 'exam').map(l => ({ title: l.title, kind: l.kind, body: l.body })),
      })),
    },
  }
}

/** The markdown rendering — the zero-LLM parser's own format. */
export function coursePackMarkdown(course: CourseState): string {
  const out: string[] = [`# ${course.title}`, '']
  for (const section of course.sections) {
    out.push(`## ${section.title}`, '')
    for (const lesson of section.lessons) {
      if (lesson.kind === 'exam') continue
      out.push(`### ${lesson.title}`, '')
      // Audit B12: design-imported bodies BEGIN at their anchor heading and
      // carry their own H2/H3 lines — escape those so the pack re-parses into
      // the SAME tree instead of spawning phantom sections (and silently
      // dropping the prose before the first phantom ###). The parser's heading
      // match requires the line to open with #, so a leading backslash defuses
      // it; readers un-escape with the documented ^\\(#{1,3}) form.
      // Fence-blind (2026-11-11 audit): inside a code fence the parser keeps
      // lines VERBATIM (its fence state machine runs before heading detection),
      // so escaping there is both unnecessary and corrupting — a bash `# deps`
      // comment round-tripped as `\# deps`.
      let inFence = false
      const body = lesson.body
        .replace(/\s+$/, '')
        .split('\n')
        .map((line) => {
          if (/^(\s*)(```|~~~)/.test(line)) inFence = !inFence
          if (inFence || /^(\s*)(```|~~~)/.test(line)) return line
          return /^#{1,3}(\s|$)/.test(line) ? `\\${line}` : line
        })
        .join('\n')
      if (body !== '') out.push(body, '')
    }
  }
  return `${out.join('\n')}\n`
}

/** Pack → ParsedCourse for importCourse: the exact round-trip path. The
 *  returned object additionally carries `languageTarget` — pass it as
 *  importCourse's 5th argument (`importCourse(state, packToParsedCourse(pack),
 *  'markdown', name, pack.course.languageTarget)`), or the language-course
 *  axis silently drops and the 【语言教学姿态】 block never renders again. */
export function packToParsedCourse(pack: CoursePack): ParsedCourse & { languageTarget: string | null } {
  const sections: ParsedSection[] = pack.course.sections.map(s => ({
    title: s.title,
    anchor: titleToAnchor(s.title),
    lessons: s.lessons.map(l => ({ title: l.title, anchor: titleToAnchor(l.title), body: l.body })),
  }))
  return { title: pack.course.title, sections, languageTarget: pack.course.languageTarget }
}

/** Upstream's naming: sanitized title, `.lookatstudy-pack.md` suffix. */
export function packFileName(course: CourseState): string {
  const base = course.title.replace(/[/\\:*?"<>|#\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return `${base !== '' ? base : 'course'}.lookatstudy-pack.md`
}

/** JSON pack file name (the machine shape's own suffix). */
export function packJsonFileName(course: CourseState): string {
  return packFileName(course).replace(/\.md$/, '.json')
}

/**
 * Parse + structurally validate a JSON pack (the import route's gate). The
 * route answers 400 for anything that is not exactly a version-1 pack —
 * half-valid shapes must never import half a course.
 * @returns the parsed pack, or null when the shape is wrong anywhere.
 */
export function parseCoursePack(value: unknown): CoursePack | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (v.kind !== 'lookatstudy-course-pack' || v.version !== 1) return null
  const course = v.course
  if (typeof course !== 'object' || course === null) return null
  const c = course as Record<string, unknown>
  if (typeof c.title !== 'string' || c.title.trim() === '') return null
  if (c.languageTarget !== null && typeof c.languageTarget !== 'string') return null
  if (!Array.isArray(c.sections)) return null
  const sections: CoursePack['course']['sections'] = []
  for (const s of c.sections) {
    if (typeof s !== 'object' || s === null) return null
    const sec = s as Record<string, unknown>
    if (typeof sec.title !== 'string' || !Array.isArray(sec.lessons)) return null
    const lessons: CoursePack['course']['sections'][number]['lessons'] = []
    for (const l of sec.lessons) {
      if (typeof l !== 'object' || l === null) return null
      const les = l as Record<string, unknown>
      if (typeof les.title !== 'string' || typeof les.body !== 'string') return null
      lessons.push({ title: les.title, kind: typeof les.kind === 'string' ? les.kind : 'study', body: les.body })
    }
    sections.push({ title: sec.title, lessons })
  }
  return {
    kind: 'lookatstudy-course-pack',
    version: 1,
    exportedAt: typeof v.exportedAt === 'string' ? v.exportedAt : '',
    course: { title: c.title, languageTarget: typeof c.languageTarget === 'string' ? c.languageTarget : null, sections },
  }
}
