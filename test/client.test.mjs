import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
async function moduleOf(file) {
  const result = await build({ entryPoints: [file], bundle: true, write: false, format: 'esm', platform: 'node' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}
const { blank, toDraft, toWire, replaceDraft, duplicateDraft, preview, isDirty } = await moduleOf('src/client/model.ts')
const draft = name => ({ ...blank(), name, description: name, prompt: 'Review $ARGUMENTS' })
test('editor resolves original command identity after reordering', () => {
  const a = draft('a'), b = draft('b')
  const result = replaceDraft([b, a], { originalName: 'a', draft: { ...a, description: 'updated' } })
  assert.equal(result.index, 1)
  assert.equal(result.commands[0].name, 'b')
  assert.equal(result.commands[1].description, 'updated')
  assert.equal(replaceDraft([b], { originalName: 'a', draft: a }), undefined)
})
test('editing one of two rows with the same name preserves the other row', () => {
  const first = draft('repeat')
  const second = { ...first, description: 'second row' }
  const editing = { originalName: 'repeat', originalIndex: 1, original: second, draft: { ...second, name: 'renamed' } }
  assert.deepEqual(replaceDraft([first, second], editing).commands, [first, editing.draft])
  assert.deepEqual(replaceDraft([second, first], editing).commands, [editing.draft, first])
  assert.equal(replaceDraft([first], editing), undefined)
})
test('a retained draft cannot overwrite a newer edit to the same command', () => {
  const original = draft('review')
  const latest = { ...original, prompt: 'Inspect tests' }
  const editing = { originalName: original.name, original, draft: { ...original, description: 'My draft' } }
  assert.equal(replaceDraft([latest], editing), undefined)
  assert.deepEqual(replaceDraft([draft('other'), original], editing).commands[1], editing.draft)
})
test('malformed config values still produce editable drafts', () => {
  const invalid = { toString: null }
  assert.deepEqual(toDraft({ name: invalid, description: invalid, aliases: [invalid], passEnv: [invalid] }), blank())
})
test('duplicate chooses an unused name and does not duplicate aliases', () => {
  const a = { ...draft('review'), aliases: 'rv, review-copy' }
  assert.equal(duplicateDraft(a, [a]).name, 'review-copy-2')
  assert.equal(duplicateDraft(a, [a]).aliases, '')
})
test('preview follows actual prompt, alias and shell expansion', () => {
  assert.equal(preview(draft('review'), 'src'), 'Review src')
  assert.equal(preview({ ...draft('alias'), type: 'alias', target: '/review only $ARGUMENTS' }, 'test'), '/review only test')
  const exec = JSON.parse(preview({ ...draft('run'), type: 'exec', command: 'printf "%s" "$1"' }, '"hello world"'))
  assert.deepEqual(exec.argv, ['"hello', 'world"'])
  assert.equal(exec.ARGUMENTS, '"hello world"')
  assert.equal(exec.cwd, 'workspace')
})
test('dirty state and wire normalization preserve content', () => {
  assert.equal(isDirty({ draft: blank() }), false)
  assert.equal(isDirty({ draft: draft('review') }), true)
  assert.deepEqual(toDraft(toWire(draft('review'))), draft('review'))
})
test('a saved absolute shell directory keeps significant trailing whitespace', () => {
  const cwd = '/tmp/project '
  const shell = toDraft({ name: 'shell', description: 'shell', type: 'exec', command: 'pwd', cwd })
  assert.equal(toWire(shell).cwd, cwd)
  assert.equal(JSON.parse(preview(shell, '')).cwd, cwd)
})
const { snapshotDefinition, lineOf, outputForSnapshot } = await moduleOf('src/client/chat.tsx')
test('snapshot metadata is not repeated as command output', () => {
  assert.equal(outputForSnapshot('cwd=/tmp\nelapsed=12ms', { exec: { cwd: '/tmp', elapsedMs: 12, exit: '0' } }), '')
  assert.equal(outputForSnapshot('failure\ncwd=/tmp\nelapsed=12ms\nexit=2', { exec: { cwd: '/tmp', elapsedMs: 12, exit: '2' } }), 'failure')
  assert.equal(outputForSnapshot('legacy output', {}), 'legacy output')
})
test('only confirmed execution identities replace native history', () => {
  const cache = new Map([['id1', { commandId: 'id1', type: 'exec', entryName: 'ls' }]])
  const calls = []
  const definition = snapshotDefinition(cache, (...args) => calls.push(args))
  const run = { type: 'command/run', data: { commandId: 'id1', name: 'ls' }, seq: 1, time: 1 }
  assert.equal(definition.match(run).exclusive, true)
  assert.equal(definition.match({ ...run, data: { commandId: 'other', name: 'ls' } }), null)
  definition.match({ type: 'command/done', data: { commandId: 'id1' } })
  assert.deepEqual(calls.at(-1), ['id1', true])
  assert.equal(lineOf('ls', 'src'), '/ls src')
})
