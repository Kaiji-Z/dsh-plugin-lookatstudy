/**
 * Audit B6 (2026-09-14): the article/subtitle fetch paths take tutor- and
 * user-supplied URLs, and the host process runs with the user's full network
 * reach — an unguarded GET is an SSRF primitive against the local (formerly
 * unauthenticated) dashboard, cloud metadata, and LAN devices. Three guards:
 *   1. literal private/loopback addresses are refused (DNS names are NOT
 *      resolved — documented boundary: a public DNS name pointing inward
 *      still passes): private IPv4 ranges in every notation, IPv6
 *      link-local/unique-local, and IPv6 literals that EMBED a private IPv4 —
 *      IPv4-mapped ::ffff:0:0/96 above all, since the URL parser hands this
 *      guard [::ffff:127.0.0.1] as [::ffff:7f00:1] (2026-12: that mapped
 *      spelling had walked straight through since B6);
 *   2. redirects are followed MANUALLY with a per-hop re-check (a public URL
 *      302-ing to 169.254.169.254 must not be followed blindly);
 *   3. response bodies are stream-read under a hard byte cap before they
 *      enter memory as text.
 * @module dsh-plugin-lookatstudy/net-guard
 */

/** Private/loopback IPv4 literal? */
function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m === null) return false
  const octets = m.slice(1).map(Number)
  if (octets.some(o => o > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // carrier-grade NAT
  return false
}

/** Expand an IPv6 literal into its eight 16-bit groups; null when the text is
 *  not one. Accepts the URL parser's serialization (`::ffff:7f00:1`) AND the
 *  dotted tail a raw caller may hand in (`::ffff:127.0.0.1`). */
function ipv6Groups(host: string): number[] | null {
  let text = host
  let tail: number[] = []
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (dotted !== null) {
    const octets = [Number(dotted[1]), Number(dotted[2]), Number(dotted[3]), Number(dotted[4])]
    if (octets.some(o => o > 255)) return null
    tail = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!]
    // `::ffff:127.0.0.1` → `::ffff`; `::127.0.0.1` → `::` (both colons stay)
    text = text.slice(0, dotted.index)
    if (text.endsWith(':') && !text.endsWith('::')) text = text.slice(0, -1)
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const parse = (part: string): number[] | null => {
    if (part === '') return []
    const out: number[] = []
    for (const piece of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return null
      out.push(Number.parseInt(piece, 16))
    }
    return out
  }
  const head = parse(halves[0] ?? '')
  const rear = parse(halves[1] ?? '')
  if (head === null || rear === null) return null
  if (halves.length === 2) {
    const missing = 8 - head.length - rear.length - tail.length
    if (missing < 1) return null // `::` must stand for at least one group
    return [...head, ...new Array<number>(missing).fill(0), ...rear, ...tail]
  }
  const groups = [...head, ...tail]
  return groups.length === 8 ? groups : null
}

/** The IPv4 address an IPv6 literal embeds, for the prefix families that
 *  route to it: ::ffff:0:0/96 (IPv4-mapped — the dual-stack spelling of an
 *  IPv4 address), ::/96 (IPv4-compatible, deprecated but still parsed),
 *  64:ff9b::/96 (RFC 6052 NAT64 well-known prefix) and 2002::/16 (6to4). */
function embeddedIPv4(g: number[]): number[] | null {
  const last = () => [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff]
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) return last()
  if (g.slice(0, 6).every(x => x === 0)) return last()
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return last()
  if (g[0] === 0x2002) return [g[1]! >> 8, g[1]! & 0xff, g[2]! >> 8, g[2]! & 0xff]
  return null
}

/** Private/loopback hostname? Literal IPs and localhost only (no DNS resolution). */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return true
  if (host.includes(':')) {
    if (host === '::1' || host === '::') return true
    // 2026-12: the URL parser serializes an IPv4-mapped address as hex
    // (`[::ffff:127.0.0.1]` → `[::ffff:7f00:1]`), so the dotted-tail regex
    // that used to stand here never matched a parsed hostname — the mapped
    // spelling of ANY IPv4 address walked straight through. Decide on the
    // expanded groups instead: the prefix families that embed an IPv4 are
    // judged by that embedded address.
    const groups = ipv6Groups(host)
    if (groups !== null) {
      const first = groups[0]!
      if ((first & 0xffc0) === 0xfe80) return true // IPv6 link-local fe80::/10
      if ((first & 0xfe00) === 0xfc00) return true // IPv6 unique-local fc00::/7
      const embedded = embeddedIPv4(groups)
      if (embedded !== null && isPrivateIPv4(embedded.join('.'))) return true
      return false
    }
    const first = host.split(':')[0] ?? ''
    if (/^fe[89ab]/.test(first)) return true // IPv6 link-local fe80::/10
    if (/^f[cd]/.test(first)) return true // IPv6 unique-local fc00::/7
    return false
  }
  if (isPrivateIPv4(host)) return true
  // Non-dotted IPv4 literal forms (`2130706433` = 127.0.0.1 decimal, `0x7f000001`
  // hex, `127.1` short dotted): legacy inet_aton semantics resolve them to the
  // encoded address on many resolvers — the classic SSRF bypass past a
  // dotted-only check. The guard's documented boundary is "literal private /
  // loopback addresses are refused", so these refusals ARE the contract; a
  // legit public site never uses a numeric-only hostname.
  if (/^\d+$/.test(host)) return true
  if (/^0[x0-9a-f]+$/.test(host) && Number.isInteger(Number(host))) return true
  const parts = host.split('.')
  if (parts.length > 0 && parts.length <= 3 && parts.every(p => p !== '' && /^\d+$/.test(p))) return true
  // Per-part hex/octal spellings (`0x7f.0.0.1`, `0177.0.0.1`, `0251.0376.1.1` =
  // 169.254.1.1) carry four dotted parts, so no rule above sees them. The
  // WHATWG URL parser — the resolver fetch actually goes through — folds every
  // IPv4 notation into dotted-decimal; canonicalize through it and re-check
  // rather than chase notations by hand. (assertPublicHttpUrl hands this
  // function an already-parsed hostname, so the real fetch path never needed
  // this — it is the exported helper's own contract.)
  if (/^[0-9a-fx.]+$/.test(host)) {
    try {
      const canonical = new URL(`http://${host}/`).hostname
      if (canonical !== host && isPrivateHostname(canonical)) return true
    } catch { /* not a URL host at all: nothing more to learn */ }
  }
  return false
}

/** Parse and refuse non-public fetch targets; returns the parsed URL. */
export function assertPublicHttpUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`lookatstudy-plugin: not a valid URL: ${JSON.stringify(url)}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`lookatstudy-plugin: refusing non-http(s) fetch target ${JSON.stringify(url)}`)
  }
  if (isPrivateHostname(parsed.hostname)) {
    throw new Error(`lookatstudy-plugin: refusing to fetch a private/loopback address (SSRF guard): ${parsed.hostname}`)
  }
  return parsed
}

export interface GuardedFetchDeps {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  headers?: Record<string, string>
  /** Hard body ceiling; defaults to 2 MiB. */
  maxBytes?: number
  /** Manual-redirect hop ceiling; defaults to 5. */
  maxRedirects?: number
}

/**
 * Fetch one URL as text under the guards: manual redirects re-checked per
 * hop, declared content-length pre-check, stream-read truncated at the cap.
 * Non-2xx (after the redirect hops) throws, matching the article path's
 * honest-failure contract.
 */
export async function guardedFetchText(url: string, deps: GuardedFetchDeps = {}): Promise<string> {
  const doFetch = deps.fetchImpl ?? fetch
  const maxBytes = deps.maxBytes ?? 2 * 1024 * 1024
  const maxRedirects = deps.maxRedirects ?? 5
  let current = assertPublicHttpUrl(url).toString()
  for (let hop = 0; ; hop++) {
    const resp = await doFetch(current, { headers: deps.headers, redirect: 'manual', signal: deps.signal })
    if (resp.status === 301 || resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308) {
      const location = resp.headers.get('location')
      if (location === null) throw new Error(`lookatstudy-plugin: redirect without a Location header (HTTP ${resp.status})`)
      if (hop >= maxRedirects) throw new Error('lookatstudy-plugin: too many redirects')
      current = assertPublicHttpUrl(new URL(location, current).toString()).toString()
      continue
    }
    if (!resp.ok) throw new Error(`lookatstudy-plugin: page fetch failed (HTTP ${resp.status}): ${current}`)
    const declaredRaw = resp.headers.get('content-length')
    if (declaredRaw !== null && /^\d+$/.test(declaredRaw) && Number(declaredRaw) > maxBytes) {
      throw new Error(`lookatstudy-plugin: response declares ${declaredRaw} bytes, over the ${maxBytes} byte cap: ${current}`)
    }
    const reader = resp.body?.getReader()
    if (reader === undefined) return await resp.text()
    const chunks: Uint8Array[] = []
    let total = 0
    let capped = false
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.length
      if (total > maxBytes) { capped = true; break }
    }
    if (capped) await reader.cancel().catch(() => { /* the cap decision is made */ })
    const bytes = new Uint8Array(Math.min(total, maxBytes))
    let off = 0
    for (const chunk of chunks) {
      if (off >= bytes.length) break
      const take = Math.min(chunk.length, bytes.length - off)
      bytes.set(chunk.subarray(0, take), off)
      off += take
    }
    return new TextDecoder('utf-8').decode(bytes)
  }
}
