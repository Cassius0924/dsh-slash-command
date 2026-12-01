import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import {
  clipOutput, commandStatus, composeAlias, composePrompt, execArgs, expandNames, formatExecResult, redactSecrets, scrubEnv, secretValues, validateConfig, OUTPUT_LIMIT,
} from '../lib/core.js'

const prompt = { name: 'review', aliases: ['rv'], description: 'd', type: 'prompt', prompt: 'p $ARGUMENTS' }
const exec = { name: 'branch', description: 'd', type: 'exec', command: 'git rev-parse --abbrev-ref HEAD' }

test('valid config: defaults filled for exec, aliases default to []', () => {
  const { commands, errors } = validateConfig({ commands: [prompt, exec] })
  assert.deepEqual(errors, [])
  assert.deepEqual(commands[1].aliases, [])
  assert.equal(commands[1].cwd, 'workspace')
  assert.equal(commands[1].timeoutMs, 30000)
})

test('invalid name is rejected with a field error and dropped', () => {
  const { commands, errors } = validateConfig({ commands: [{ ...prompt, name: 'Bad Name' }, exec] })
  assert.equal(commands.length, 1)
  assert.equal(errors[0].index, 0)
  assert.equal(errors[0].field, 'name')
  assert.equal(errors[0].code, 'pattern')
})

test('missing required fields per type', () => {
  const { errors } = validateConfig({ commands: [
    { name: 'a', description: 'd', type: 'prompt' },
    { name: 'b', description: 'd', type: 'exec' },
    { name: 'c', type: 'prompt', prompt: 'x' },
    { name: 'd', description: 'd', type: 'nope' },
  ] })
  assert.deepEqual(errors.map(e => [e.index, e.field, e.code]), [
    [0, 'prompt', 'required'], [1, 'command', 'required'], [2, 'description', 'required'], [3, 'type', 'enum'],
  ])
})

test('alias collisions: with another command, with a name, and within one command', () => {
  const { commands, errors } = validateConfig({ commands: [
    prompt,
    { ...exec, name: 'other', aliases: ['rv'] },
    { ...exec, name: 'review' },
    { ...exec, name: 'x', aliases: ['x'] },
    { ...exec, name: 'y', aliases: ['z', 'z'] },
  ] })
  assert.deepEqual(commands.map(c => c.name), ['review'])
  assert.deepEqual(errors.map(e => [e.index, e.code]), [[1, 'duplicate'], [2, 'duplicate'], [3, 'duplicate'], [4, 'duplicate']])
})

test('cwd and timeoutMs bounds', () => {
  const { errors } = validateConfig({ commands: [
    { ...exec, name: 'a', cwd: 'relative/dir' },
    { ...exec, name: 'b', timeoutMs: 600001 },
    { ...exec, name: 'c', timeoutMs: 600000, cwd: '/tmp' },
  ] })
  assert.deepEqual(errors.map(e => [e.index, e.field]), [[0, 'cwd'], [1, 'timeoutMs']])
})

test('top-level shape errors', () => {
  assert.equal(validateConfig(null).errors[0].code, 'type')
  assert.equal(validateConfig({ commands: 1 }).errors[0].code, 'type')
  assert.equal(validateConfig({ commands: [3] }).errors[0].index, 0)
})

test('$ARGUMENTS replaces in place (all occurrences, no $-pattern surprises)', () => {
  assert.equal(composePrompt('a $ARGUMENTS b $ARGUMENTS', ' x '), 'a x b x')
  assert.equal(composePrompt('a $ARGUMENTS', "$& $1"), 'a $& $1')
  assert.equal(composePrompt('a $ARGUMENTS', ''), 'a ')
})

test('without placeholder: args appended after a blank line, empty args leave prompt untouched', () => {
  assert.equal(composePrompt('do it', '  foo bar'), 'do it\n\nfoo bar')
  assert.equal(composePrompt('do it', '   '), 'do it')
})

test('alias expansion: name first, then aliases', () => {
  assert.deepEqual(expandNames({ ...prompt, aliases: ['rv', 'r'] }), ['review', 'rv', 'r'])
  assert.deepEqual(expandNames({ ...exec, aliases: [] }), ['branch'])
})

test('exec result: output echoed as-is, exit appended only on failure, capped at 16KB', () => {
  assert.equal(formatExecResult({ exit: '0', stdout: 'main\n', stderr: '' }), 'main')
  assert.equal(formatExecResult({ exit: '0', stdout: '', stderr: '' }), '')
  assert.equal(formatExecResult({ exit: '2', stdout: '1\n2\n', stderr: 'boom\n' }), '1\n2\nboom\nexit=2')
  assert.equal(formatExecResult({ exit: 'timeout(SIGTERM)', stdout: '', stderr: '' }), 'exit=timeout(SIGTERM)')
  const big = formatExecResult({ exit: '1', stdout: '好'.repeat(20000), stderr: 'E' })
  assert.ok(Buffer.byteLength(big) <= OUTPUT_LIMIT + 32)
  assert.match(big, /\[truncated\]/)
  assert.match(big, /E\nexit=1$/)
  assert.ok(!big.includes('�'))
})

test('alias: validation normalizes target and rejects bad/self targets', () => {
  const ok = validateConfig({ commands: [{ name: 'c', description: 'd', type: 'alias', target: 'compact' }] })
  assert.deepEqual(ok.errors, [])
  assert.equal(ok.commands[0].target, '/compact')
  const bad = validateConfig({ commands: [
    { name: 'a', description: 'd', type: 'alias' },
    { name: 'b', description: 'd', type: 'alias', target: '/Bad' },
    { name: 'c', aliases: ['cc'], description: 'd', type: 'alias', target: '/cc x' },
  ] })
  assert.deepEqual(bad.errors.map(e => [e.index, e.field, e.code]), [[0, 'target', 'required'], [1, 'target', 'pattern'], [2, 'target', 'duplicate']])
})

test('alias targets recognize the same separators as DSH slash lines', () => {
  for (const separator of [' ', '\t', '\r', '\n']) {
    const target = `/review${separator}src`
    const result = validateConfig({ commands: [{ name: 'r', description: 'd', type: 'alias', target }] })
    assert.deepEqual(result.errors, [])
    assert.equal(result.commands[0].target, target)
  }
  for (const separator of ['\u00a0', '\u2028', '\v', '/']) {
    const target = `/review${separator}src`
    const result = validateConfig({ commands: [{ name: 'r', description: 'd', type: 'alias', target }] })
    assert.equal(result.errors[0]?.field, 'target')
  }
})

test('malformed alias array entries return field errors without coercing objects', () => {
  const { commands, errors } = validateConfig({ commands: [{ ...prompt, aliases: [{ toString: null }] }] })
  assert.deepEqual(commands, [])
  assert.equal(errors[0]?.field, 'aliases')
})

test('shell configuration rejects NUL characters in scripts and directories', () => {
  const { commands, errors } = validateConfig({ commands: [
    { ...exec, name: 'a', command: 'pwd\0' },
    { ...exec, name: 'b', cwd: '/tmp\0' },
  ] })
  assert.deepEqual(commands, [])
  assert.deepEqual(errors.map(e => e.field), ['command', 'cwd'])
})

test('alias: $ARGUMENTS in place, otherwise appended with a space', () => {
  assert.equal(composeAlias('/compact', ''), '/compact')
  assert.equal(composeAlias('/review 只看', ' src '), '/review 只看 src')
  assert.equal(composeAlias('/review $ARGUMENTS 严格', 'src'), '/review src 严格')
})

test('exec args: passed as variables, never spliced into the script', () => {
  assert.deepEqual(execArgs(''), { env: { ARGUMENTS: '' }, argv: [] })
  assert.deepEqual(execArgs('  -n  5 ; rm x '), { env: { ARGUMENTS: '-n  5 ; rm x' }, argv: ['-n', '5', ';', 'rm', 'x'] })
})

test('env scrub: secret-looking names dropped unless passEnv, benign look-alikes kept', () => {
  const env = {
    PATH: '/bin', HOME: '/root', SSH_AUTH_SOCK: '/tmp/s', KEYBOARD: 'us', XDG_SESSION_ID: '3',
    DEEPSEEK_API_KEY: 'sk-aaaaaaaaaaaaaaaaaaaa', LANGFUSE_SECRET_KEY: 'x', GH_TOKEN: 'ghp_x', DB_PASSWORD: 'p', AWS_ACCESS_KEY_ID: 'AKIA',
  }
  assert.deepEqual(Object.keys(scrubEnv(env)).sort(), ['HOME', 'KEYBOARD', 'PATH', 'SSH_AUTH_SOCK', 'XDG_SESSION_ID'])
  assert.ok('GH_TOKEN' in scrubEnv(env, ['GH_TOKEN']))
  assert.deepEqual(secretValues(env), ['sk-aaaaaaaaaaaaaaaaaaaa'])
})

test('redaction: known values and common secret formats are masked, ordinary text is not', () => {
  const known = ['s3cr3t-value-123']
  const out = redactSecrets([
    'v=s3cr3t-value-123',
    'DEEPSEEK_API_KEY=sk-abcdefghijklmnop1234',
    'token: ghp_abcdefghijklmnopqrstuvwxyz0123',
    'Authorization: Bearer abc.def.ghi',
    '"apiKey": "live_123456"',
    'postgres://admin:hunter22@db:5432/x',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----',
    'main 3f2a1b9 fix: keyboard layout; token count 42',
  ].join('\n'), known)
  for (const leak of ['s3cr3t-value-123', 'abcdefghijklmnop1234', 'abcdefghijklmnopqrstuvwxyz0123', 'abc.def.ghi', 'live_123456', 'hunter22', 'eyJzdWIiOiIxIn0', 'MIIE']) {
    assert.ok(!out.includes(leak), `leaked ${leak}\n${out}`)
  }
  assert.equal(redactSecrets('using sk-abcdefghijklmnop1234 now'), 'using sk-*** now')
  assert.match(out, /main 3f2a1b9 fix: keyboard layout; token count 42/)
})

test('redaction masks quoted credentials with spaces and escaped quotes', () => {
  const output = JSON.stringify({ authorization: 'Bearer example phrase', password: 'example "quoted" phrase', title: 'ordinary phrase' })
  const masked = JSON.parse(redactSecrets(output))
  assert.ok(masked.authorization === '***' && masked.password === '***')
  assert.equal(masked.title, 'ordinary phrase')
})

test('UTF-8 head/tail clipping retains final diagnostics within its full byte budget', () => {
  const text = `START ${'🌕界'.repeat(20000)} END`
  const clipped = clipOutput(text)
  assert.equal(clipped.truncated, true)
  assert.equal(clipped.outputBytes, Buffer.byteLength(text))
  assert.ok(clipped.omittedBytes > 0)
  assert.ok(clipped.text.startsWith('START '))
  assert.ok(clipped.text.endsWith(' END'))
  assert.ok(!clipped.text.includes('�'))
  assert.ok(Buffer.byteLength(clipped.text) <= OUTPUT_LIMIT)
  assert.deepEqual(clipOutput('small'), { text: 'small', truncated: false, outputBytes: 5, omittedBytes: 0 })
  assert.throws(() => clipOutput('x', 1), /limit/)
})

test('exec metadata and capture truncation are explicit while old format stays compatible', () => {
  assert.equal(formatExecResult({ exit: '0', stdout: '', stderr: '', cwd: '/workspace', elapsedMs: 12.6 }), 'cwd=/workspace\nelapsed=13ms')
  const text = formatExecResult({ exit: 'ERR', stdout: 'head', stderr: '', captureTruncated: true })
  assert.match(text, /capture truncated/)
  assert.match(text, /exit=ERR$/)
})

test('entry statuses retain configured command identity when only aliases activate', () => {
  const state = commandStatus(prompt, ['rv'], ['review'])
  assert.equal(state.name, 'review')
  assert.equal(state.status, 'partial')
  assert.deepEqual(state.entries, [
    { name: 'review', configured: true, active: false, conflict: true },
    { name: 'rv', configured: true, active: true, conflict: false },
  ])
  assert.equal(commandStatus(prompt, [], []).status, 'inactive')
  assert.equal(commandStatus(prompt, [], ['review', 'rv']).status, 'conflict')
  assert.equal(commandStatus(prompt, ['review', 'rv'], [], 'workspace').source, 'workspace')
})

test('redaction handles a multi-megabyte unbroken output token', { timeout: 2000 }, () => {
  const text = 'x'.repeat(4 * 1024 * 1024)
  assert.equal(redactSecrets(text), text)
  assert.equal(redactSecrets('DB_PASSWORD=hunter22'), 'DB_PASSWORD=***')
})

test('redaction handles large dot-delimited output within the command response budget', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { redactSecrets } from './lib/core.js';
    const text = 'cache.item.'.repeat(30_000);
    assert.ok(redactSecrets(text) === text);
  `], { timeout: 2500 })
})

test('formatting large padded output completes and keeps the final diagnostic', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { formatExecResult } from './lib/core.js';
    const result = formatExecResult({ exit: '0', stdout: 'start' + ' '.repeat(2 ** 20) + 'end\\n', stderr: '' });
    assert.ok(result.startsWith('start'));
    assert.ok(result.includes('[truncated]'));
    assert.ok(result.endsWith('end'));
  `], { timeout: 2500 })
})

test('redaction handles long field names containing repeated credential words', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { redactSecrets } from './lib/core.js';
    const field = 'password'.repeat(30_000);
    assert.ok(redactSecrets(field) === field);
    assert.ok(redactSecrets(field + '=example-value') === field + '=***');
  `], { timeout: 2500 })
})

test('redaction handles a long hyphenated word with repeated encoded prefixes', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { redactSecrets } from './lib/core.js';
    const part = 'eyJ' + 'abcdefghij';
    const text = (part + '-').repeat(30_000);
    assert.ok(redactSecrets(text) === text);
    assert.equal(redactSecrets('prefix-' + part + '.sample.end'), 'prefix-***');
  `], { timeout: 2500 })
})

test('validation and status generation handle large alias lists within the save limit', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { validateConfig, commandStatus } from './lib/core.js';
    const aliases = Array.from({ length: 60_000 }, (_, i) => 'alias' + i.toString(36));
    const cmd = { name: 'many', description: 'example', type: 'prompt', prompt: 'sample', aliases };
    assert.ok(Buffer.byteLength(JSON.stringify({ commands: [cmd] })) < 2 ** 20);
    assert.equal(validateConfig({ commands: [cmd] }).errors.length, 0);
    const status = commandStatus(cmd, [cmd.name, ...aliases.slice(0, -1)], [aliases.at(-1)]);
    assert.equal(status.status, 'partial');
    assert.equal(status.activeNames.length, aliases.length);
    assert.deepEqual(status.entries.at(-1), { name: aliases.at(-1), configured: true, active: false, conflict: true });
  `], { timeout: 2500 })
})

test('passEnv: validated as env var names', () => {
  const base = { name: 'x', description: 'd', type: 'exec', command: 'gh pr list' }
  assert.deepEqual(validateConfig({ commands: [{ ...base, passEnv: ['GH_TOKEN'] }] }).commands[0].passEnv, ['GH_TOKEN'])
  assert.equal(validateConfig({ commands: [{ ...base, passEnv: ['bad-name'] }] }).errors[0].field, 'passEnv')
})
