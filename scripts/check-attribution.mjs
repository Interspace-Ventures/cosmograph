#!/usr/bin/env node
// check:attribution. Nothing is credited to Samir without his words.
//
// Fleet rule (docs/fleet/COMMANDMENTS.md, "Attribution"): a choice, request, approval or statement is
// credited to Samir only with his verbatim quote AND the id of the message he said it in. Calls made
// by Overwatch, Hark or a ship are labelled as theirs. Why: on 2026-12-18 two things were credited to
// him that he never decided ("Turn it to the spine", and the BC16 re-date, an Overwatch call).
//
// What this check can and cannot do: it finds credit phrases and looks for evidence next to them.
// It cannot tell whether a quote is really his or an id really holds those words; reviewers check
// that against the verbatim file. It FAILS a credit with no evidence at all (no quote and no message
// id), and REPORTS (does not fail) a credit with only one of the two.
//
// What it scans (every Base, from config/attribution/check.json):
//   - tracked and untracked (not ignored) text files matching the config's `scan` globs and
//     `extensions`: in exo, all markdown (docs/**, docs/bases/<base>/**, apps/**, handoffs,
//     changelogs, templates), config/feature-manifests/* (JSON, by string value)
//   - every mission list named in config/missions.sources.json that exists in the repo
//   - commit messages since the config's baseline commit
// What it flags: an attribution phrase about the subject ("picked by Samir", "Samir chose",
// "Samir decided (to ...)", "per Samir", "Samir's call", ...) with no quote and no message reference
// (msg:<id>, a Hark message id, or a configured reference such as an I42 S-log cite) in the same
// sentence or on the line right
// after it. Text is read as paragraphs, so a phrase wrapped over two lines is seen; table rows are
// read cell by cell and never borrow evidence from another row. Not credits: negated mentions ("not
// Samir's call"), decisions still owed or conditional ("needs Samir's yes", "is Samir's call", "if
// Samir wants"), present-tense role verbs ("Samir approves production"), and code (fenced or inline).
//
// Findings that existed at the baseline (config/attribution/baseline.json, per file: fingerprint ->
// occurrences) are REPORTED, never failed; an extra occurrence of the same sentence is new. A new
// finding fails unless config/attribution/exemptions.json lists it with a reason and an expiry at most
// 30 days out (an expired exemption allows nothing; a malformed one fails the check). Git or file
// errors fail the check (exit 2); it never reports an unread repo as clean.
//
// Usage: check-attribution [--root <repo>] [--config <path>] [--json] [--verbose] [--update-baseline]
// Exit 0 = no new finding, 1 = new finding or bad exemption, 2 = could not run.
// Generic: any Interspace repo can run it; with no config it scans docs/** and *.md for "Samir".
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CONFIG_FILE = 'config/attribution/check.json'
export const MAX_EXEMPT_DAYS = 30

/** Defaults used when a repo has no config file (the generic entry point). */
export const DEFAULT_CONFIG = {
  subject: 'Samir',
  scan: ['docs/**', '**/*.md', 'config/feature-manifests/**'],
  exclude: ['**/node_modules/**'],
  extensions: ['.md', '.mdx', '.txt', '.json', '.yml', '.yaml'],
  missionSources: 'config/missions.sources.json',
  references: [],
  baselineCommit: null,
  baselineDate: null,
  baselineFile: 'config/attribution/baseline.json',
  exemptionsFile: 'config/attribution/exemptions.json',
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// "via samir@interspace.ventures", "per samir.xyz": an address or a domain, not the person
const NOT_ADDRESS = '(?![@.][A-Za-z0-9])'

/** Glob (`**`, `*`, `?`) to an anchored RegExp over a repo-relative path. */
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      i++
      if (glob[i + 1] === '/') {
        i++
        re += '(?:.*/)?'
      } else re += '.*'
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += esc(c)
  }
  return new RegExp(`^${re}$`)
}

/**
 * The phrase patterns for one subject. Each returns the matches that credit the subject.
 * @param {string} subject
 */
export function attributionPatterns(subject) {
  const S = esc(subject)
  const verbs =
    // past tense = a credit; present "approves/picks/decides" describes his role in a process, not a credit
    'picked|chose|decided|asked for|approved|said|says|wants|wanted|requested|signed off'
  return [
    // picked by Samir, decided by Samir, approved by Samir ...
    new RegExp(`\\b(?:picked|chosen|decided|approved|requested|asked for|wanted|said|signed off)\\s+by\\s+${S}\\b${NOT_ADDRESS}`, 'gi'),
    // Samir chose, Samir [S064] chose, Samir (2026-12-18) approved, Samir, in chat, said, Samir explicitly asked for ...
    new RegExp(`\\b${S}(?:\\s*\\[[^\\]]{0,40}\\])?(?:\\s*\\([^)]{0,80}\\))?(?:,[^,.;]{0,60},)?\\s+(?:[a-z]+ly\\s+)?(?:${verbs})\\b`, 'gi'),
    // Samir decided, Samir decided to ..., Samir has/had/then/already decided: a decision credited to him
    // (named on its own so an auxiliary or adverb between the name and "decided" is still caught)
    new RegExp(`\\b${S}${NOT_ADDRESS}(?:\\s+(?:has|had|then|already|also|finally|just|now|eventually|ultimately))*\\s+decided\\b`, 'gi'),
    // per Samir, via Samir
    new RegExp(`\\b(?:per|via)\\s+${S}\\b${NOT_ADDRESS}`, 'gi'),
    // Samir's call / pick / yes / choice / decision / ask / request / approval
    new RegExp(`\\b${S}['\u2019]s\\s+(?:call|pick|yes|choice|decision|ask|request|approval)\\b`, 'gi'),
  ]
}

// "not Samir's call", "never per Samir", "isn't Samir's pick": the word right before the phrase
const NEGATED = /(?:\bnot|\bnever|n['\u2019]t|\bnor|\bwithout)\s+$/i
// a decision still owed or a condition, for any phrase: "needs Samir's yes", "if Samir wants",
// "pending Samir's pick", "unless Samir says otherwise"
const OWED =
  /(?:\bneeds?|\bneeding|\brequires?|\brequiring|\bawaits?|\bawaiting|\bwait(?:s|ing)?\s+(?:on|for)|\bpending|\buntil|\bask(?:s|ed|ing)?\s+for|\bto\s+get|\bonly\s+(?:with|on|after|if)|\bif|\bunless|\bwhether)\s+(?:(?:a|an|the|his|explicit)\s+)?(?:\w+\s+(?:and|or)\s+)?$/i
// only for the possessive form "Samir's call/pick/yes": "is Samir's call", "after Samir's pick",
// "for Samir's yes" describe a decision that is his to make, not one he made
const OWED_POSSESSIVE = /(?:\bis|\bare|\bstays?|\bremains?|\bafter|\bbefore|\bfor|\bwhen|\bonce)\s+(?:(?:a|an|the|his|explicit)\s+)?$/i
// "Samir's yes needed", "Samir's approval first", "Samir's yes/no"
const OWED_AFTER = /^(?:\s*(?:\(?\s*)?(?:needed|required|first|pending|is needed|is required)\b|\s*(?:\/\s*no|or no)\b)/i
// "with/on Samir's yes" is a condition when the sentence says what must or will happen
const CONDITION_BEFORE = /(?:\bwith|\bon|\bat)\s+(?:(?:a|an|the|his|explicit)\s+)?$/i
const MODAL = /\b(?:only|needs?|needed|must|will|would|each|every|until|before|can|may|should|requires?)\b/i
// only for "Samir (has/had) decided": "once/when/after/before Samir has decided" is a time clause about
// a decision still to come or not yet made, not a credit (until/if/whether are already in OWED)
const DECIDED_TIME_CLAUSE = /(?:\bonce|\bwhen|\bafter|\bbefore)\s+$/i

// a closed quote, or a quote that opens and runs to the end of the text (wrapped markdown)
const QUOTE =
  /"[^"\n]*[A-Za-z][^"\n]*"|\u201C[^\u201D\n]*[A-Za-z][^\u201D\n]*\u201D|["\u201C][^"\u201D\n]*[A-Za-z]{2,}[^"\u201D\n]*\s\S+[^"\u201D\n]*$/
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
const MSG_REF = /\bmsg:[A-Za-z0-9_-]{6,}/

/** Is there a quote in the text (the rule's first half)? */
export const hasQuote = (text) => QUOTE.test(text)
/** Is there a message reference in the text (msg:<id>, a Hark message id, or a configured pattern)? */
export const hasRef = (text, refs = []) => UUID.test(text) || MSG_REF.test(text) || refs.some((r) => r.test(text))

/**
 * Does this text carry evidence: a quote, msg:<id>, a Hark message id (uuid), or a configured
 * reference pattern? The check fails only when there is none; the fleet rule asks for both a quote
 * and its message id, and a credit with only one of them is reported (see `partial`).
 * @param {string} text
 * @param {RegExp[]} refs
 * @param {{ blockquote?: boolean }} [opts]
 */
export function hasEvidence(text, refs = [], opts = {}) {
  if (opts.blockquote && /^\s*>/.test(text)) return true
  return hasQuote(text) || hasRef(text, refs)
}

/**
 * Split text into sentences, never inside a quotation ("Yes. Go ahead." stays one sentence).
 * Returns [start, end) offsets.
 * @param {string} text
 */
export function sentenceSpans(text) {
  const spans = []
  let start = 0
  let inStraight = false
  let curly = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') inStraight = !inStraight
    else if (c === '\u201C') curly++
    else if (c === '\u201D') curly = Math.max(0, curly - 1)
    else if ((c === '.' || c === '!' || c === '?') && !inStraight && curly === 0) {
      const rest = text.slice(i + 1)
      const m = rest.match(/^\s+(?=[A-Z\u201C"([])/)
      if (m) {
        spans.push([start, i + 1])
        start = i + 1 + m[0].length
        i = start - 1
      }
    }
  }
  if (start < text.length) spans.push([start, text.length])
  return spans
}

/** Split one line into the units the rule talks about: table cells, then sentences. */
export function segments(line) {
  const cells = /^\s*\|/.test(line) ? line.split(/(?<!\\)\|/) : [line]
  return cells.flatMap((cell) => sentenceSpans(cell).map(([a, b]) => cell.slice(a, b)))
}

/**
 * Credits to the subject in one segment that are not negated, owed or conditional.
 * @param {string} seg
 * @param {RegExp[]} patterns (from attributionPatterns; the last one is the possessive form)
 */
export function creditsIn(seg, patterns) {
  const hits = []
  patterns.forEach((p, k) => {
    const possessive = k === patterns.length - 1
    const decidedForm = k === 2
    p.lastIndex = 0
    for (const m of seg.matchAll(p)) {
      const before = seg.slice(Math.max(0, m.index - 40), m.index)
      const after = seg.slice(m.index + m[0].length)
      if (NEGATED.test(before) || OWED.test(before)) continue
      if (decidedForm && DECIDED_TIME_CLAUSE.test(before)) continue
      if (possessive && (OWED_POSSESSIVE.test(before) || OWED_AFTER.test(after))) continue
      if (possessive && CONDITION_BEFORE.test(before) && MODAL.test(seg)) continue
      hits.push(m[0])
    }
  })
  return hits
}

/**
 * Scan one text. Markdown fenced code and inline code spans are skipped (they show examples).
 * JSON files are scanned by string value. Returns findings with 1-based line numbers.
 * @param {string} name file name (decides JSON vs text)
 * @param {string} text
 * @param {{ subject?: string, references?: RegExp[] }} [opts]
 * @returns {{ file: string, line: number, phrase: string, text: string, partial?: boolean }[]}
 */
export function scanText(name, text, opts = {}) {
  const patterns = attributionPatterns(opts.subject ?? 'Samir')
  const refs = opts.references ?? []
  if (/\.json$/i.test(name)) {
    let data
    try {
      data = JSON.parse(text)
    } catch {
      return scanLines(name, text, patterns, refs)
    }
    const out = []
    const walk = (v, path) => {
      if (typeof v === 'string') {
        for (const f of scanLines(`${name}#${path || '/'}`, v, patterns, refs)) out.push(f)
      } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}/${k}`)
    }
    walk(data, '')
    return out
  }
  return scanLines(name, text, patterns, refs)
}

const isTableRow = (l) => /^\s*\|/.test(l)
// a line that starts a new block, so it is never joined onto the line above
const startsBlock = (l) => isTableRow(l) || /^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|<)/.test(l)

/**
 * Scan text as paragraphs, so a phrase wrapped over two lines ("picked by\nSamir") is still seen.
 * Table rows are their own unit (cells split, no evidence borrowed from another row). A finding
 * passes with evidence in its sentence or on the line right after the sentence ends.
 */
function scanLines(name, text, patterns, refs) {
  const raw = text.split('\n')
  let fence = null
  const lines = raw.map((l) => {
    const f = l.match(/^\s*(```+|~~~+)/)
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null
      return ''
    }
    if (f) {
      fence = f[1]
      return ''
    }
    return l.replace(/(`+)[^`]*?\1/g, '')
  })
  const nextNonBlank = (j) => {
    for (let k = j; k < lines.length; k++) if (lines[k].trim()) return lines[k]
    return ''
  }
  const out = []
  const report = (line, phrase, seg, partial) =>
    out.push({ file: name, line: line + 1, phrase, text: seg.trim().replace(/\s+/g, ' '), ...(partial ? { partial: true } : {}) })
  let i = 0
  while (i < lines.length) {
    if (!lines[i].trim()) {
      i++
      continue
    }
    if (isTableRow(lines[i])) {
      for (const seg of segments(lines[i])) {
        const hits = creditsIn(seg, patterns)
        if (!hits.length) continue
        if (!hasEvidence(seg, refs)) report(i, hits[0], seg, false)
        else if (!(hasQuote(seg) && hasRef(seg, refs))) report(i, hits[0], seg, true)
      }
      i++
      continue
    }
    // a paragraph: this line plus following lines that continue it
    const first = i
    const parts = [lines[i]]
    i++
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) parts.push(lines[i++])
    const offsets = []
    let para = ''
    parts.forEach((p, k) => {
      offsets.push(para.length)
      para += (k ? ' ' : '') + p
    })
    const lineAt = (pos) => {
      let k = 0
      while (k + 1 < offsets.length && offsets[k + 1] <= pos) k++
      return first + k
    }
    for (const [a, b] of sentenceSpans(para)) {
      const seg = para.slice(a, b)
      const hits = creditsIn(seg, patterns)
      if (!hits.length) continue
      const endLine = lineAt(Math.max(a, b - 1))
      const next = nextNonBlank(endLine + 1)
      const nextOk = next && !isTableRow(next) && hasEvidence(next, refs, { blockquote: true })
      if (!hasEvidence(seg, refs) && !nextOk) {
        report(lineAt(a), hits[0], seg, false)
        continue
      }
      const quote = hasQuote(seg) || (nextOk && (hasQuote(next) || /^\s*>/.test(next)))
      const ref = hasRef(seg, refs) || (nextOk && hasRef(next, refs))
      if (!(quote && ref)) report(lineAt(a), hits[0], seg, true)
    }
  }
  return out
}

/** Stable id of a finding: file + normalised sentence, so moving a line keeps it. */
export function fingerprint(f) {
  const file = f.file.replace(/#.*$/, '')
  const norm = f.text.toLowerCase().replace(/\s+/g, ' ').trim()
  return createHash('sha1').update(`${file}\0${norm}`).digest('hex').slice(0, 12)
}

const isDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/**
 * Parse the exemptions file, the removal guard's way: a malformed entry or one dated more than
 * MAX_EXEMPT_DAYS ahead is a problem (fails the check); an expired entry allows nothing (warning).
 * Entry: { file: "<path>" | "commit:<sha prefix>", match: "<text in the flagged sentence>",
 *          reason: "<why, 10+ chars>", expires: "YYYY-MM-DD" }
 * @param {unknown} raw
 * @param {Date} now
 */
export function parseExemptions(raw, now) {
  const entries = []
  const problems = []
  const warnings = []
  const list = raw && typeof raw === 'object' ? /** @type {any} */ (raw).exemptions : undefined
  if (!Array.isArray(list)) return { entries, problems: ['exemptions: expected an "exemptions" array'], warnings }
  const today = now.toISOString().slice(0, 10)
  const latest = new Date(now.getTime() + MAX_EXEMPT_DAYS * 86_400_000).toISOString().slice(0, 10)
  list.forEach((e, i) => {
    const where = `exemptions[${i}]`
    const { file, match, reason, expires } = /** @type {any} */ (e ?? {})
    if (typeof file !== 'string' || !file.trim()) return void problems.push(`${where}: "file" is required`)
    if (file.startsWith('commit:') && !/^commit:[0-9a-f]{7,40}$/.test(file))
      return void problems.push(`${where}: a commit exemption is "commit:<7-40 hex characters of the sha>"`)
    if (typeof match !== 'string' || match.trim().length < 12)
      return void problems.push(`${where}: "match" must quote the flagged sentence (12+ characters)`)
    if (typeof reason !== 'string' || reason.trim().length < 10)
      return void problems.push(`${where}: "reason" must say why (10 characters or more)`)
    if (!isDate(expires)) return void problems.push(`${where}: "expires" must be a real YYYY-MM-DD date`)
    if (expires < today) return void warnings.push(`${where}: expired on ${expires}, allows nothing (${file})`)
    if (expires > latest)
      return void problems.push(`${where}: expires ${expires}, more than ${MAX_EXEMPT_DAYS} days ahead (${file})`)
    entries.push({ file, match, reason: reason.trim(), expires })
  })
  return { entries, problems, warnings }
}

const exempted = (f, entries) =>
  entries.some((e) => {
    const file = f.file.replace(/#.*$/, '')
    // a commit finding is named commit:<12 hex>; the entry names 7-40 hex of the same sha
    const fileOk = e.file.startsWith('commit:') ? file.startsWith(e.file) || e.file.startsWith(file) : file === e.file
    return fileOk && f.text.includes(e.match)
  })

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** Load config: repo file merged over defaults. */
export function loadConfig(root, path) {
  const p = resolve(root, path ?? CONFIG_FILE)
  const cfg = { ...DEFAULT_CONFIG }
  if (existsSync(p)) Object.assign(cfg, JSON.parse(readFileSync(p, 'utf8')))
  return cfg
}

/** Repo files to scan: tracked (+ untracked, not ignored) files matching scan globs and extensions. */
export function filesToScan(root, cfg) {
  // fails closed: a repo whose files cannot be listed is not reported as clean
  const all = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean)
  const inc = cfg.scan.map(globToRegExp)
  const exc = cfg.exclude.map(globToRegExp)
  const ext = cfg.extensions.map((e) => e.toLowerCase())
  const picked = new Set(
    all.filter((f) => inc.some((r) => r.test(f)) && !exc.some((r) => r.test(f)) && ext.some((e) => f.toLowerCase().endsWith(e))),
  )
  // every Base's mission list, wherever it lives
  const src = cfg.missionSources && resolve(root, cfg.missionSources)
  if (src && existsSync(src)) {
    const j = JSON.parse(readFileSync(src, 'utf8'))
    for (const b of j.bases ?? []) if (typeof b.missions === 'string' && existsSync(resolve(root, b.missions))) picked.add(b.missions)
  }
  return [...picked].filter((f) => existsSync(join(root, f))).sort()
}

/**
 * Commit messages since the baseline: `<baseline>..HEAD` when the baseline is in the clone, else
 * (shallow CI clone) every commit present that is newer than the baseline date.
 */
export function commitsSince(root, cfg) {
  if (!cfg.baselineCommit) return { mode: 'none (no baselineCommit configured)', commits: [] }
  let range
  let mode
  try {
    git(root, ['cat-file', '-e', `${cfg.baselineCommit}^{commit}`])
    range = [`${cfg.baselineCommit}..HEAD`]
    mode = `range ${cfg.baselineCommit.slice(0, 8)}..HEAD`
  } catch {
    if (!cfg.baselineDate) throw new Error('baseline commit is not in this clone and no baselineDate is configured')
    range = [`--since=${cfg.baselineDate}`, 'HEAD']
    mode = `shallow clone: commits since ${cfg.baselineDate}`
  }
  const out = git(root, ['log', '--format=%H%x00%B%x1e', ...range]) // fails closed
  const commits = out
    .split('\x1e')
    .map((s) => s.replace(/^\n/, ''))
    .filter((s) => s.includes('\0'))
    .map((s) => {
      const [sha, body] = s.split('\0')
      return { sha, body }
    })
  return { mode, commits }
}

/**
 * Run the whole check. Never throws for content problems; returns the report.
 * @param {{ root: string, config?: string, now?: Date }} o
 */
export function run(o) {
  const root = resolve(o.root)
  const now = o.now ?? new Date()
  const cfg = loadConfig(root, o.config)
  const refs = (cfg.references ?? []).map((r) => new RegExp(r))
  const opts = { subject: cfg.subject, references: refs }
  const findings = []
  const files = filesToScan(root, cfg)
  for (const f of files) {
    let text
    text = readFileSync(join(root, f), 'utf8')
    findings.push(...scanText(f, text, opts))
  }
  const { mode, commits } = commitsSince(root, cfg)
  for (const c of commits) {
    for (const f of scanText(`commit:${c.sha}`, c.body, opts)) findings.push({ ...f, file: `commit:${c.sha.slice(0, 12)}` })
  }
  const basePath = resolve(root, cfg.baselineFile)
  const baseline = existsSync(basePath) ? JSON.parse(readFileSync(basePath, 'utf8')) : { findings: {} }
  // baseline: { file: { fingerprint: occurrences } }; occurrences beyond the recorded count are new
  /** @type {Map<string, number>} */
  const known = new Map()
  for (const byFp of Object.values(baseline.findings ?? {}))
    for (const [fp, n] of Object.entries(/** @type {Record<string, number>} */ (byFp))) known.set(fp, (known.get(fp) ?? 0) + n)
  const left = new Map(known)
  const exPath = resolve(root, cfg.exemptionsFile)
  const ex = existsSync(exPath) ? parseExemptions(JSON.parse(readFileSync(exPath, 'utf8')), now) : { entries: [], problems: [], warnings: [] }
  const baselined = []
  const exempt = []
  const fresh = []
  const partial = []
  for (const f of findings) {
    const fp = fingerprint(f)
    const g = { ...f, fp }
    if (f.partial) partial.push(g)
    else if (!f.file.startsWith('commit:') && (left.get(fp) ?? 0) > 0) {
      left.set(fp, /** @type {number} */ (left.get(fp)) - 1)
      baselined.push(g)
    } else if (exempted(f, ex.entries)) exempt.push(g)
    else fresh.push(g)
  }
  const baselineCount = [...known.values()].reduce((n, x) => n + x, 0)
  const resolved = [...left.values()].reduce((n, x) => n + x, 0)
  return {
    ok: fresh.length === 0 && ex.problems.length === 0,
    subject: cfg.subject,
    filesScanned: files.length,
    commitScan: mode,
    commitsScanned: commits.length,
    baselineCount,
    baselined,
    resolvedSinceBaseline: resolved,
    exempt,
    fresh,
    partial,
    problems: ex.problems,
    warnings: ex.warnings,
    _all: findings,
    _cfg: cfg,
  }
}

/** Write the baseline from the current tree (file findings only; commits are covered by the range). */
export function writeBaseline(root, report) {
  const cfg = report._cfg
  const byFile = {}
  for (const f of report._all) {
    if (f.file.startsWith('commit:') || f.partial) continue
    const file = f.file.replace(/#.*$/, '')
    const fp = fingerprint(f)
    const m = (byFile[file] ??= {})
    m[fp] = (m[fp] ?? 0) + 1
  }
  const sorted = Object.fromEntries(
    Object.keys(byFile)
      .sort()
      .map((k) => [k, Object.fromEntries(Object.entries(byFile[k]).sort(([a], [b]) => a.localeCompare(b)))]),
  )
  const count = Object.values(sorted).reduce((n, m) => n + Object.values(m).reduce((x, y) => x + y, 0), 0)
  const out = {
    $comment:
      'Attribution findings that already existed when check:attribution was introduced, as { file: { fingerprint: occurrences } }. They are REPORTED by `pnpm check:attribution`, never failed. Fix them over time (the count goes down); never add to this file by hand. Regenerate only with --update-baseline, in its own reviewed commit.',
    baselineCommit: cfg.baselineCommit,
    count,
    findings: sorted,
  }
  const p = resolve(root, cfg.baselineFile)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, `${JSON.stringify(out, null, 2)}\n`)
  return count
}

export function main(argv = process.argv.slice(2)) {
  const arg = (k) => {
    const i = argv.indexOf(k)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const root = resolve(arg('--root') ?? process.cwd())
  let report
  try {
    report = run({ root, config: arg('--config') })
  } catch (e) {
    console.error(`check:attribution could not run: ${e instanceof Error ? e.message : e}`)
    return 2
  }
  if (argv.includes('--update-baseline')) {
    const n = writeBaseline(root, report)
    console.log(`check:attribution: baseline written, ${n} existing findings`)
    return 0
  }
  if (argv.includes('--json')) {
    const rest = Object.fromEntries(Object.entries(report).filter(([k]) => k !== '_all' && k !== '_cfg'))
    console.log(JSON.stringify(rest, null, 1))
    return report.ok ? 0 : 1
  }
  const show = (f) => `  ${f.file}:${f.line}  "${f.phrase}"  ${f.text.slice(0, 240)}`
  console.log(
    `check:attribution (${report.subject}): ${report.filesScanned} files, ${report.commitsScanned} commits (${report.commitScan})`,
  )
  console.log(
    `  baseline: ${report.baselineCount} findings at the baseline, reported and not failed (${report.baselined.length} still present, ${report.resolvedSinceBaseline} fixed since); --verbose lists them`,
  )
  if (report.partial.length)
    console.log(
      `  half-evidenced: ${report.partial.length} credit(s) with a quote but no message id, or an id but no quote (reported, not failed; the rule asks for both)`,
    )
  if (argv.includes('--verbose')) report.partial.forEach((f) => console.log(show(f)))
  if (argv.includes('--verbose')) report.baselined.forEach((f) => console.log(show(f)))
  if (report.exempt.length) {
    console.log(`  exempt: ${report.exempt.length}`)
    report.exempt.forEach((f) => console.log(show(f)))
  }
  report.warnings.forEach((w) => console.log(`  warning: ${w}`))
  report.problems.forEach((p) => console.log(`  PROBLEM: ${p}`))
  if (report.fresh.length) {
    console.log(
      `\nFAIL: ${report.fresh.length} new credit(s) to ${report.subject} with no quote and no message id (msg:<id> or a Hark message id) in the same sentence or the next line.`,
    )
    console.log(`Quote his words, cite the message, or label the call as Overwatch's, Hark's or the ship's.`)
    report.fresh.forEach((f) => console.log(show(f)))
  } else if (!report.problems.length) console.log('PASS: no new attribution without a quote or message id')
  return report.ok ? 0 : 1
}

// run as a CLI, also through a symlinked package bin (node_modules/.bin/check-attribution)
const invoked = (() => {
  try {
    return process.argv[1] ? realpathSync(process.argv[1]) : ''
  } catch {
    return ''
  }
})()
if (invoked && invoked === realpathSync(fileURLToPath(import.meta.url))) process.exit(main())
