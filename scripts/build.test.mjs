// Tests for scripts/build.mjs. Run: npm test
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { build, BuildError, catalogProblems, isSafeRelativePath, MAX_FILE_BYTES, pack, ROOT } from './build.mjs'

const temps = []
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

/** A throwaway copy of the repository's content (taxonomy, schemas, entries) to break on purpose. */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'protein-stories-'))
  temps.push(dir)
  for (const part of ['taxonomy.json', 'schemas', 'entries']) cpSync(join(ROOT, part), join(dir, part), { recursive: true })
  return dir
}
const edit = (path, fn) => writeFileSync(path, JSON.stringify(fn(JSON.parse(readFileSync(path, 'utf8'))), null, 2))
const problemsOf = async (options) => {
  try {
    await build(options)
  } catch (error) {
    if (error instanceof BuildError) return error.problems
    throw error
  }
  assert.fail('build should have failed')
}
const FIXED = { now: new Date('2026-12-01T00:00:00Z'), commit: 'a9db113' }

describe('shared protocol cases (schemas/examples, design doc D)', () => {
  const { cases } = JSON.parse(readFileSync(join(ROOT, 'schemas/examples/cases.json'), 'utf8'))
  for (const { file, expect } of cases) {
    test(file, () => {
      const catalog = JSON.parse(readFileSync(join(ROOT, 'schemas/examples', file), 'utf8'))
      const problems = catalogProblems(catalog, file)
      // The publisher never emits anything a client would reject, skip or refuse to open.
      const publishable = expect.catalog === 'ok' && !expect.skipped && !Object.values(expect.openable ?? {}).includes(false)
      assert.equal(problems.length === 0, publishable, problems.join('\n'))
    })
  }
})

describe('the real repository', () => {
  test('builds, and every package plays: index.mvsj plus the referenced structure', async () => {
    const result = await build(FIXED)
    assert.deepEqual(result.catalog.entries.map((e) => e.id), ['1VII', '4INS'])
    assert.deepEqual(catalogProblems(result.catalog), [])
    for (const item of result.publish) {
      const entry = result.catalog.entries.find((e) => e.id === item.id)
      assert.equal(entry.story.path, `${item.id}-v${item.version}/${item.id}.mvsx`)
      assert.equal(entry.story.size, item.bytes.length)
      assert.equal(entry.story.sha256, item.sha256)
      const { unzip } = await import('molstar/lib/commonjs/mol-util/zip/zip.js').then((m) => m.default ?? m)
      const files = await unzip({ update: () => {} }, item.bytes.buffer)
      assert.ok(files['index.mvsj'], `${item.id}: index.mvsj`)
      assert.ok(Object.keys(files).some((f) => f.endsWith('.cif')), `${item.id}: structure`)
    }
  })

  test('packing is byte-for-byte deterministic', async () => {
    const a = await build(FIXED)
    const b = await build(FIXED)
    assert.deepEqual(a.publish.map((p) => p.sha256), b.publish.map((p) => p.sha256))
    assert.deepEqual(await pack({ b: new Uint8Array([2]), a: new Uint8Array([1]) }), await pack({ a: new Uint8Array([1]), b: new Uint8Array([2]) }))
  })
})

describe('comparison with the previous catalog (B.3 step 4)', () => {
  test('unchanged entries are not re-published and the catalog is not re-uploaded', async () => {
    const first = await build(FIXED)
    const second = await build({ ...FIXED, now: new Date('2026-12-02T00:00:00Z'), previous: first.catalog })
    assert.deepEqual(second.publish, [])
    assert.deepEqual(second.unchanged, ['1VII', '4INS'])
    assert.equal(second.catalogChanged, false)
  })

  test('a higher version is published, the others stay', async () => {
    const first = await build(FIXED)
    const root = sandbox()
    edit(join(root, 'entries/4ins/entry.json'), (e) => ({ ...e, version: 2 }))
    writeFileSync(join(root, 'entries/4ins/story.mvsj'), readFileSync(join(root, 'entries/4ins/story.mvsj'), 'utf8').replace('"title":', '"title": ') )
    const next = await build({ ...FIXED, root, previous: first.catalog })
    assert.deepEqual(next.publish.map((p) => p.tag), ['4INS-v2'])
    assert.equal(next.catalogChanged, true)
  })

  test('new content under the same version fails', async () => {
    const first = await build(FIXED)
    const root = sandbox()
    writeFileSync(join(root, 'entries/4ins/4INS.cif'), readFileSync(join(root, 'entries/4ins/4INS.cif'), 'utf8') + '#\n')
    const problems = await problemsOf({ ...FIXED, root, previous: first.catalog })
    assert.match(problems.join('\n'), /4INS: content changed but version is still 1/)
  })

  test('a lower version fails', async () => {
    const first = await build(FIXED)
    const root = sandbox()
    const previous = structuredClone(first.catalog)
    previous.entries.find((e) => e.id === '4INS').version = 5
    const problems = await problemsOf({ ...FIXED, root, previous })
    assert.match(problems.join('\n'), /4INS: version 1 is lower than the published 5/)
  })

  test('an entry deleted from the repository is dropped from the catalog', async () => {
    const first = await build(FIXED)
    const root = sandbox()
    rmSync(join(root, 'entries/1vii'), { recursive: true })
    const next = await build({ ...FIXED, root, previous: first.catalog })
    assert.deepEqual(next.removed, ['1VII'])
    assert.deepEqual(next.catalog.entries.map((e) => e.id), ['4INS'])
  })

  test('a draft entry is validated but not published', async () => {
    const root = sandbox()
    edit(join(root, 'entries/1vii/entry.json'), (e) => ({ ...e, draft: true }))
    const result = await build({ ...FIXED, root })
    assert.deepEqual(result.drafts, ['1VII'])
    assert.deepEqual(result.catalog.entries.map((e) => e.id), ['4INS'])
  })
})

describe('rejections (any problem fails the whole build)', () => {
  const cases = [
    ['an external structure reference', (r) => editStory(r, (s) => s.replace('"4INS.cif"', '"https://files.rcsb.org/download/4INS.cif"')), /references external/],
    ['a reference to a missing file', (r) => rmSync(join(r, 'entries/4ins/4INS.cif')), /which is not in the entry folder/],
    ['a reference escaping the folder', (r) => editStory(r, (s) => s.replace('"4INS.cif"', '"../1vii/1VII.cif"')), /not a safe relative path/],
    ['a scene without a title', (r) => editStory(r, (s) => { const d = JSON.parse(s); delete d.snapshots[0].metadata.title; return JSON.stringify(d) }), /scene 1 has no metadata.title/],
    ['a story that is not MolViewSpec', (r) => editStory(r, () => '{"not":"a story"}'), /story.mvsj/],
    ['a category not in taxonomy', (r) => edit(join(r, 'entries/4ins/entry.json'), (e) => ({ ...e, category: 'virus' })), /category "virus" is not in taxonomy/],
    ['a tag not in taxonomy', (r) => edit(join(r, 'entries/4ins/entry.json'), (e) => ({ ...e, tags: ['nope'] })), /tag "nope" is not in taxonomy/],
    ['a folder name that does not match the id', (r) => edit(join(r, 'entries/4ins/entry.json'), (e) => ({ ...e, id: '4HHB' })), /folder name must be "4hhb"/],
    ['an unknown field in entry.json', (r) => edit(join(r, 'entries/4ins/entry.json'), (e) => ({ ...e, author: 'x' })), /must NOT have additional properties/],
    ['a duplicate id', (r) => { cpSync(join(r, 'entries/4ins'), join(r, 'entries/4ins-copy'), { recursive: true }) }, /folder name must be "4ins"/],
    ['a file over the size limit', (r) => writeFileSync(join(r, 'entries/4ins/huge.bin'), Buffer.alloc(MAX_FILE_BYTES + 1)), /over the 25 MB file limit/],
  ]
  for (const [name, breakIt, expected] of cases) {
    test(name, async () => {
      const root = sandbox()
      breakIt(root)
      assert.match((await problemsOf({ ...FIXED, root })).join('\n'), expected)
    })
  }
})

describe('safe relative paths (A.4)', () => {
  test('accepts and rejects', () => {
    for (const ok of ['4INS.cif', 'data/4INS.bcif', '1UBQ-v3/1UBQ.mvsx']) assert.ok(isSafeRelativePath(ok), ok)
    for (const bad of ['', '/abs.cif', '../x.cif', 'a/../b.cif', './x.cif', 'a\\b.cif', 'https://x/y.cif', 'a b.cif', 'x.cif?raw', 'é.cif']) assert.ok(!isSafeRelativePath(bad), bad)
  })
})

function editStory(root, fn) {
  const path = join(root, 'entries/4ins/story.mvsj')
  writeFileSync(path, fn(readFileSync(path, 'utf8')))
}
