// Run explicitly after restarting the existing local DSH service; never prints authentication data.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFile, mkdir } from 'node:fs/promises'
const base = 'http://127.0.0.1:3080'
const logs = execFileSync('journalctl', ['-u', 'dsh.service', '-n', '250', '--no-pager'], { encoding: 'utf8', maxBuffer: 8e6 })
const link = [...logs.matchAll(/dsh web: (http:\/\/127\.0\.0\.1:3080\/\?token=\S+)/g)].at(-1)?.[1]
assert.ok(link, 'Host startup authentication link not found')
const cookies = new Map()
async function request(url) {
  const response = await fetch(url, { redirect: 'manual', headers: { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } })
  for (const raw of response.headers.getSetCookie()) {
    const [pair] = raw.split(';'); const at = pair.indexOf('='); cookies.set(pair.slice(0, at), pair.slice(at + 1))
  }
  if (response.status >= 300 && response.status < 400) return request(new URL(response.headers.get('location'), url).href)
  return response
}
const htmlResponse = await request(link)
assert.equal(htmlResponse.status, 200)
const html = await htmlResponse.text()
const result = await request(base + '/api/dsh-slash-command/read')
assert.equal(result.status, 200)
const config = await result.json()
assert.equal(config.ok, true)
assert.ok(Array.isArray(config.commandStatuses), 'New status API is not loaded')
assert.equal(config.activationError, undefined)
let clientVerified = false
for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
  const resource = match[1].replaceAll('&amp;', '&')
  if (!resource.includes('plugins/') || !resource.includes('dsh-slash-command')) continue
  const response = await request(new URL(resource, base).href)
  assert.equal(response.status, 200)
  const source = await response.text()
  if (source.includes('dsh-slash-command.snapshot') && source.includes('/api/dsh-slash-command/project')) clientVerified = true
}
assert.ok(clientVerified, 'New browser bundle not found in served plugin resources')
const report = { verifiedAt: new Date().toISOString(), service: execFileSync('systemctl', ['is-active', 'dsh.service'], { encoding: 'utf8' }).trim(), readStatus: result.status, clientVerified, commandStatuses: config.commandStatuses.map(c => ({ name: c.name, status: c.status, activeNames: c.activeNames, conflicts: c.conflicts })) }
await mkdir('artifacts', { recursive: true })
await writeFile('artifacts/deployment.json', JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report))
