/**
 * Shared test helpers — one copy instead of one per file. The tool-runner is
 * the shape every tool-level test file used to duplicate: look the tool up
 * (failing loud with its name when absent), execute with a live-signal
 * context, return whatever the tool returns (the structural conformance gate
 * lives in tools.test.ts, not here).
 * @module dsh-plugin-lookatstudy/tests/helpers
 */
import assert from 'node:assert/strict'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

const exec = { signal: new AbortController().signal } as unknown as ToolRunContext

/** Look up + execute one study tool. `args` defaults to {} (read-only tools). */
export async function runTool(byName: Map<string, ToolDefinition>, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const tool = byName.get(name)
  assert.ok(tool, `tool ${name} registered`)
  return tool.execute(args, exec)
}
