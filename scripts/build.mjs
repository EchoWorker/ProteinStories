// ProteinStories build: validate every entry, pack deterministic .mvsx story packages, compare
// with the previously published catalog and write the next catalog plus a publish plan.
//
//   node scripts/build.mjs [--previous <catalog.json>] [--out dist]
//
// Rules: design doc parts A (protocol) and B (publisher), BioStudio
// docs/PDB_LEARNING_MODULE_DESIGN.md. Any problem fails the whole build; nothing is published.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv2020 from 'ajv/dist/2020.js'

const require = createRequire(import.meta.url)
// Mol* is pinned to the version BioStudio ships (package.json), so what passes here plays there.
const { MVSData } = require('molstar/lib/commonjs/extensions/mvs/mvs-data')
const { Zip } = require('molstar/lib/commonjs/mol-util/zip/zip')

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const MiB = 1024 * 1024
/** B.6: one file in the repository; leaves room under GitHub's 25 MiB web upload. */
export const MAX_FILE_BYTES = 25 * MiB
/** B.6: one packed story. The client accepts up to 200 MB; the publisher is stricter. */
export const MAX_PACKAGE_BYTES = 50 * MiB
export const STORY_FORMAT = 'mvsx'
export const LICENSE = {
  id: 'CC-BY-NC-SA-4.0',
  name: 'CC BY-NC-SA 4.0',
  url: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
  attribution: 'EchoWorker ProteinStories',
}

const SEGMENT = /^[A-Za-z0-9._-]+$/
const EXTERNAL = /^[a-z][a-z0-9+.-]*:/i

export class BuildError extends Error {
  constructor(problems) {
    super(`${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    this.problems = problems
  }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

let ajv
const compiled = new Map()
function validator(name) {
  if (!ajv) {
    ajv = new Ajv2020({ allErrors: true, strict: false })
    // `format: date-time` is checked here directly instead of pulling in ajv-formats.
    ajv.addFormat('date-time', (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(s) && !Number.isNaN(Date.parse(s)))
  }
  if (!compiled.has(name)) compiled.set(name, ajv.compile(readJson(join(ROOT, 'schemas', name))))
  return compiled.get(name)
}
function schemaProblems(name, data, where) {
  const validate = validator(name)
  if (validate(data)) return []
  return validate.errors.map((e) => `${where}: ${e.instancePath || '/'} ${e.message}`)
}

/** A.4: relative, ASCII `[A-Za-z0-9._-]` segments, no `.` / `..`, no scheme. */
export function isSafeRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 200) return false
  if (path.startsWith('/') || path.includes('\\') || EXTERNAL.test(path) || /[?#]/.test(path)) return false
  return path.split('/').every((s) => SEGMENT.test(s) && s !== '.' && s !== '..')
}

/** Every asset a MolViewSpec tree references: the `url` / `uri` params of any node. */
export function referencedAssets(story) {
  const refs = new Set()
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    const params = node.params
    if (params && typeof params === 'object') {
      for (const key of ['url', 'uri']) if (typeof params[key] === 'string') refs.add(params[key])
    }
    for (const value of Object.values(node)) walk(value)
  }
  walk(story)
  return [...refs].sort()
}

/** Checks a story the way the BioStudio player loads it (same Mol* MVSData). */
export function checkStory(text, where) {
  const problems = []
  let data
  try {
    data = MVSData.fromMVSJ(text)
  } catch (error) {
    return { problems: [`${where}: not valid MolViewSpec JSON (${error.message})`] }
  }
  const issues = MVSData.validationIssues(data)
  if (issues) problems.push(...issues.map((i) => `${where}: ${i}`))
  if (data.kind !== 'multiple' || !Array.isArray(data.snapshots) || data.snapshots.length === 0) {
    problems.push(`${where}: must be a multi-scene story (kind "multiple" with at least one snapshot)`)
    return { problems }
  }
  data.snapshots.forEach((snapshot, i) => {
    const title = snapshot?.metadata?.title
    if (typeof title !== 'string' || !title.trim()) problems.push(`${where}: scene ${i + 1} has no metadata.title`)
  })
  return { problems, data, scenes: data.snapshots.length }
}

/** Deterministic zip: Mol*'s own writer (zero timestamps, fixed order), sorted names. */
export async function pack(files) {
  const ordered = {}
  for (const name of Object.keys(files).sort()) ordered[name] = files[name]
  return new Uint8Array(await Zip(ordered).run())
}

function checkTaxonomy(taxonomy) {
  const problems = []
  for (const kind of ['categories', 'tags']) {
    const seen = new Set()
    if (!Array.isArray(taxonomy?.[kind])) {
      problems.push(`taxonomy.json: "${kind}" must be an array`)
      continue
    }
    for (const term of taxonomy[kind]) {
      if (seen.has(term?.id)) problems.push(`taxonomy.json: duplicate ${kind} id "${term?.id}"`)
      seen.add(term?.id)
    }
  }
  // Same rules as catalog Terms: validate them through the catalog schema.
  const probe = { schemaVersion: 1, generatedAt: '2000-01-01T00:00:00Z', taxonomy, entries: [] }
  return [...problems, ...schemaProblems('catalog-v1.schema.json', probe, 'taxonomy.json')]
}

/** Reads, checks and packs one entry directory. Returns { entry, bytes } or problems. */
export async function buildEntry(dir, taxonomy) {
  const name = dir.split(/[\\/]/).pop()
  const where = `entries/${name}`
  const problems = []
  const entryPath = join(dir, 'entry.json')
  if (!existsSync(entryPath)) return { problems: [`${where}: entry.json is missing`] }
  let meta
  try {
    meta = readJson(entryPath)
  } catch (error) {
    return { problems: [`${where}/entry.json: not valid JSON (${error.message})`] }
  }
  problems.push(...schemaProblems('entry.schema.json', meta, `${where}/entry.json`))
  if (problems.length) return { problems }
  if (name !== meta.id.toLowerCase()) problems.push(`${where}: folder name must be "${meta.id.toLowerCase()}" (lower-case id)`)
  if (!taxonomy.categories.some((c) => c.id === meta.category)) problems.push(`${where}: category "${meta.category}" is not in taxonomy.json`)
  for (const tag of meta.tags ?? []) {
    if (!taxonomy.tags.some((t) => t.id === tag)) problems.push(`${where}: tag "${tag}" is not in taxonomy.json`)
  }

  // B.6 rule 1: every file in the entry folder, packed or not.
  for (const file of readdirSync(dir)) {
    const size = statSync(join(dir, file)).size
    if (size > MAX_FILE_BYTES) problems.push(`${where}/${file}: ${(size / MiB).toFixed(1)} MB is over the ${MAX_FILE_BYTES / MiB} MB file limit (use .bcif or keep only the chains the story needs)`)
  }

  const storyPath = join(dir, 'story.mvsj')
  if (!existsSync(storyPath)) return { problems: [...problems, `${where}: story.mvsj is missing`] }
  const storyBytes = readFileSync(storyPath)
  const story = checkStory(storyBytes.toString('utf8'), `${where}/story.mvsj`)
  problems.push(...story.problems)
  if (!story.data) return { problems }

  const files = { 'index.mvsj': new Uint8Array(storyBytes) }
  for (const ref of referencedAssets(story.data)) {
    if (EXTERNAL.test(ref)) {
      problems.push(`${where}/story.mvsj: references external "${ref}"; put the file in the entry folder and use a relative path`)
      continue
    }
    const normalized = posix.normalize(ref.replace(/^\.\//, ''))
    if (!isSafeRelativePath(normalized) || normalized === 'index.mvsj') {
      problems.push(`${where}/story.mvsj: reference "${ref}" is not a safe relative path (ASCII letters, digits, . _ - /; no ..)`)
      continue
    }
    const file = join(dir, ...normalized.split('/'))
    if (!existsSync(file) || !statSync(file).isFile()) {
      problems.push(`${where}/story.mvsj: references "${ref}", which is not in the entry folder`)
      continue
    }
    files[normalized] = new Uint8Array(readFileSync(file))
  }
  if (problems.length) return { problems }

  const bytes = await pack(files)
  if (bytes.length > MAX_PACKAGE_BYTES) {
    return { problems: [`${where}: packed story is ${(bytes.length / MiB).toFixed(1)} MB, over the ${MAX_PACKAGE_BYTES / MiB} MB limit`] }
  }
  const { draft, ...fields } = meta
  const tag = `${meta.id}-v${meta.version}`
  const entry = {
    ...fields,
    story: { format: STORY_FORMAT, path: `${tag}/${meta.id}.mvsx`, size: bytes.length, sha256: sha256(bytes), scenes: story.scenes },
  }
  return { problems: [], entry, bytes, draft: draft === true, tag }
}

/**
 * B.3 step 4: compare with the previous catalog. Unchanged entries keep the previous record;
 * a higher version is published; a lower version, or new content under an old version, fails.
 */
export function compare(previous, built) {
  const problems = []
  const publish = []
  const before = new Map((previous?.entries ?? []).map((e) => [e.id, e]))
  for (const item of built) {
    const old = before.get(item.entry.id)
    if (!old || item.entry.version > old.version) {
      publish.push(item)
    } else if (item.entry.version < old.version) {
      problems.push(`${item.entry.id}: version ${item.entry.version} is lower than the published ${old.version}`)
    } else if (old.story?.sha256 !== item.entry.story.sha256) {
      problems.push(`${item.entry.id}: content changed but version is still ${item.entry.version}; increase "version" in entry.json`)
    }
  }
  return { problems, publish }
}

/** Publisher-side semantic checks the schema cannot express (A.3, appendix 1 notes). */
export function catalogProblems(catalog, where = 'catalog.json') {
  const problems = schemaProblems('catalog-v1.schema.json', catalog, where)
  if (problems.length) return problems
  const categories = new Set(catalog.taxonomy.categories.map((t) => t.id))
  const tags = new Set(catalog.taxonomy.tags.map((t) => t.id))
  const ids = new Set()
  for (const entry of catalog.entries) {
    if (ids.has(entry.id)) problems.push(`${where}: duplicate entry id ${entry.id}`)
    ids.add(entry.id)
    if (!categories.has(entry.category)) problems.push(`${where}: ${entry.id} category "${entry.category}" is not in taxonomy`)
    for (const tag of entry.tags ?? []) if (!tags.has(tag)) problems.push(`${where}: ${entry.id} tag "${tag}" is not in taxonomy`)
    if (entry.story.format !== STORY_FORMAT) problems.push(`${where}: ${entry.id} story.format must be "${STORY_FORMAT}"`)
    if ('encryption' in entry.story) problems.push(`${where}: ${entry.id} has story.encryption, which v1 does not publish`)
    if (!isSafeRelativePath(entry.story.path)) problems.push(`${where}: ${entry.id} story.path is not a safe relative path`)
  }
  return problems
}

const byOrderThenId = (a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id)

/** The catalog content that matters for "did anything change" (everything but timestamps). */
const comparable = (c) => JSON.stringify({ license: c?.license, taxonomy: c?.taxonomy, entries: c?.entries })

function gitCommit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 12)
  try {
    return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return undefined
  }
}

/** Full build of the repository at `root`. Returns the catalog, packages and the plan. */
export async function build({ root = ROOT, previous = null, now = new Date(), commit = gitCommit() } = {}) {
  const problems = []
  const taxonomyPath = join(root, 'taxonomy.json')
  const taxonomy = existsSync(taxonomyPath) ? readJson(taxonomyPath) : null
  if (!taxonomy) throw new BuildError(['taxonomy.json is missing'])
  problems.push(...checkTaxonomy(taxonomy))
  if (problems.length) throw new BuildError(problems)

  const entriesDir = join(root, 'entries')
  const dirs = existsSync(entriesDir) ? readdirSync(entriesDir).filter((d) => statSync(join(entriesDir, d)).isDirectory()).sort() : []
  const built = []
  const drafts = []
  const seen = new Map()
  for (const dir of dirs) {
    const result = await buildEntry(join(entriesDir, dir), taxonomy)
    problems.push(...result.problems)
    if (!result.entry) continue
    if (seen.has(result.entry.id)) {
      problems.push(`entries/${dir}: id ${result.entry.id} is also used by entries/${seen.get(result.entry.id)}`)
      continue
    }
    seen.set(result.entry.id, dir)
    if (result.draft) drafts.push(result.entry.id)
    else built.push(result)
  }
  const comparison = compare(previous, built)
  problems.push(...comparison.problems)
  if (problems.length) throw new BuildError(problems)

  const repository = process.env.GITHUB_REPOSITORY || 'EchoWorker/ProteinStories'
  const catalog = {
    schemaVersion: 1,
    generatedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    source: { repository, ...(commit ? { commit } : {}) },
    license: LICENSE,
    taxonomy: {
      categories: [...taxonomy.categories].sort(byOrderThenId),
      tags: [...taxonomy.tags].sort(byOrderThenId),
    },
    entries: built.map((b) => b.entry).sort((a, b) => a.id.localeCompare(b.id)),
  }
  const catalogIssues = catalogProblems(catalog)
  if (catalogIssues.length) throw new BuildError(catalogIssues)

  const previousIds = new Set((previous?.entries ?? []).map((e) => e.id))
  const currentIds = new Set(catalog.entries.map((e) => e.id))
  return {
    catalog,
    // Nothing visible changed: keep serving the previous catalog (no re-upload, same ETag).
    catalogChanged: comparable(previous) !== comparable(catalog),
    publish: comparison.publish.map((b) => ({ id: b.entry.id, version: b.entry.version, tag: b.tag, file: `${b.entry.id}.mvsx`, sha256: b.entry.story.sha256, bytes: b.bytes })),
    unchanged: built.filter((b) => !comparison.publish.includes(b)).map((b) => b.entry.id),
    removed: [...previousIds].filter((id) => !currentIds.has(id)).sort(),
    drafts: drafts.sort(),
  }
}

/** Writes dist/catalog.json, dist/packages/<tag>/<file> and dist/plan.json. */
export function writeOutput(result, outDir) {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(join(outDir, 'packages'), { recursive: true })
  writeFileSync(join(outDir, 'catalog.json'), JSON.stringify(result.catalog, null, 2) + '\n')
  for (const item of result.publish) {
    mkdirSync(join(outDir, 'packages', item.tag), { recursive: true })
    writeFileSync(join(outDir, 'packages', item.tag, item.file), item.bytes)
  }
  const plan = {
    catalogChanged: result.catalogChanged,
    publish: result.publish.map(({ bytes, ...rest }) => ({ ...rest, size: bytes.length, path: `packages/${rest.tag}/${rest.file}` })),
    unchanged: result.unchanged,
    removed: result.removed,
    drafts: result.drafts,
  }
  writeFileSync(join(outDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n')
  return plan
}

function parseArgs(argv) {
  const args = { previous: null, out: join(ROOT, 'dist') }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--previous') args.previous = argv[++i]
    else if (argv[i] === '--out') args.out = resolve(argv[++i])
    else throw new Error(`unknown argument ${argv[i]}`)
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  let previous = null
  if (args.previous && existsSync(args.previous)) {
    previous = readJson(args.previous)
    const issues = catalogProblems(previous, 'previous catalog')
    if (issues.length) throw new BuildError(issues)
  }
  const result = await build({ previous })
  const plan = writeOutput(result, args.out)
  console.log(`entries: ${result.catalog.entries.length} | publish: ${plan.publish.map((p) => p.tag).join(', ') || 'none'} | unchanged: ${plan.unchanged.join(', ') || 'none'} | removed: ${plan.removed.join(', ') || 'none'} | drafts: ${plan.drafts.join(', ') || 'none'} | catalog changed: ${plan.catalogChanged}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof BuildError ? `Build failed, nothing published.\n${error.message}` : error)
    process.exit(1)
  })
}
