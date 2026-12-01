import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium } from '@playwright/test'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve('.')
const bundle = await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import {SlashCommandSection} from './src/client/panel.tsx'; import {zh} from './src/client/locales.ts'; const root=createRoot(document.getElementById('root')); const t=(k,p={})=>Object.entries(p).reduce((v,[a,b])=>v.replaceAll('{'+a+'}',String(b)),zh[k]||k); window.remount=()=>{root.render(null); setTimeout(()=>root.render(<SlashCommandSection t={t}/>),20)}; root.render(<SlashCommandSection t={t}/>);`, resolveDir: root, loader: 'tsx' }, write: false, bundle: true, format: 'iife', platform: 'browser', define: { 'process.env.NODE_ENV': '"development"' } })
const source = await readFile('src/client/index.tsx', 'utf8')
const css = source.match(/const css = `([\s\S]*?)`/)[1]
const theme = `:root{--dsw-alias-label-primary:#252525;--dsw-alias-label-secondary:#555;--dsw-alias-label-tertiary:#666;--dsw-alias-label-dimmed:#666;--dsw-alias-settings-card-stroke:#ddd;--dsw-alias-settings-card-fill:#fff;--dsw-alias-border-l3:#ccc;--dsw-alias-border-l4:#bbb;--dsw-alias-bg-module-platform:#f5f5f5;--dsw-alias-bg-layer-1:#fff;--dsw-alias-button-primary-fill:#2262cc;--dsw-alias-label-primary-foreground:#fff;--dsw-alias-state-error-primary:#b02020;--dsw-alias-state-warn-label:#805000;--dsw-alias-tooltip-bg:#222;--dsw-radius-xl:12px;--dsw-radius-lg:10px;--dsw-radius-md:8px;--dsw-radius-sm:6px;--ds-font-family-code:monospace}body{font-family:Arial,sans-serif;margin:16px}`
const server = createServer((req, res) => { res.setHeader('content-type', req.url === '/bundle.js' ? 'text/javascript' : 'text/html'); res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${theme}${css}</style><div id="root"></div><script src="/bundle.js"></script>`) })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), headless: true, args: ['--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } })
let revision = 'one', forceConflict = false, saves = 0, projectEnabled = false
let commands = [{ name: 'review', aliases: ['rv'], description: 'Review changes', type: 'prompt', prompt: 'Review $ARGUMENTS' }, { name: 'ls', aliases: [], description: 'List files', type: 'exec', command: 'ls' }]
const payload = () => ({ ok: true, revision, commands, commandStatuses: commands.map(c => ({ name: c.name, configuredNames: [c.name, ...(c.aliases ?? [])], activeNames: c.name === 'review' ? ['rv'] : [c.name], conflicts: c.name === 'review' ? ['review'] : [], status: c.name === 'review' ? 'partial' : 'active', source: 'global' })) })
const errors = []
page.on('pageerror', error => errors.push(error.message))
await page.route('**/api/dsh-slash-command/**', async route => {
  if (route.request().url().endsWith('/read')) return route.fulfill({ json: payload() })
  if (route.request().url().endsWith('/save')) {
    saves++
    const body = route.request().postDataJSON()
    if (forceConflict || body.revision !== revision) { forceConflict = false; return route.fulfill({ status: 409, json: { ok: false } }) }
    commands = body.commands; revision += 'x'
    return route.fulfill({ json: payload() })
  }
  if (route.request().url().endsWith('/project/disable')) {
    assert.deepEqual(route.request().postDataJSON(), { sessionId: 'fixture-session' })
    projectEnabled = false
    return route.fulfill({ json: { ok: true, enabled: false } })
  }
  return route.fulfill({ json: { ok: true, exists: projectEnabled, enabled: projectEnabled, commands: projectEnabled ? [commands[0]] : [], commandStatuses: [], errors: [], path: '/fixture/.dsh/slash-commands.json', revision: 'p1' } })
})
try {
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  await page.getByText('部分生效', { exact: true }).waitFor()
  await page.getByRole('button', { name: '编辑 /review', exact: true }).click()
  await page.getByLabel('描述', { exact: true }).fill('My draft')
  await page.getByRole('button', { name: '编辑 /ls', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '继续编辑' }).click()
  assert.equal(await page.getByLabel('描述', { exact: true }).inputValue(), 'My draft')
  await page.getByText('预览参数展开', { exact: true }).click()
  await page.getByLabel('试填命令参数').fill('src')
  assert.equal(await page.locator('.dsc-preview').first().textContent(), 'Review src')
  forceConflict = true
  await page.getByRole('button', { name: '保存', exact: true }).click()
  commands = [commands[1], commands[0]]; revision = 'external'
  await page.getByRole('button', { name: '加载最新列表' }).click()
  assert.equal(await page.getByLabel('描述', { exact: true }).inputValue(), 'My draft')
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent === '保存' && !b.disabled))
  await page.getByLabel('描述', { exact: true }).press('Control+s')
  await page.getByText(/已保存 ·/).waitFor()
  assert.equal(commands.find(c => c.name === 'review').description, 'My draft')
  assert.equal(commands.find(c => c.name === 'ls').description, 'List files')
  await page.getByRole('button', { name: '复制 /ls', exact: true }).click()
  assert.equal(await page.getByLabel('名称', { exact: true }).inputValue(), 'ls-copy')
  await page.getByLabel('描述', { exact: true }).fill('Retained draft')
  await page.evaluate(() => window.remount())
  await page.getByLabel('描述', { exact: true }).waitFor()
  assert.equal(await page.getByLabel('描述', { exact: true }).inputValue(), 'Retained draft')
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent === '保存' && !b.disabled))
  assert.equal(await page.getByRole('button', { name: '加载最新列表' }).count(), 0)
  await page.getByLabel('会话 ID', { exact: true }).fill('fixture-session')
  await page.getByRole('button', { name: '读取项目配置', exact: true }).click()
  await page.getByText('此目录没有项目命令。', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '在此会话启用' }).count(), 0)
  projectEnabled = true
  await page.getByRole('button', { name: '读取项目配置', exact: true }).click()
  await page.getByText('当前会话已启用', { exact: true }).waitFor()
  await page.getByRole('button', { name: '停用项目命令', exact: true }).click()
  await page.getByText('尚未启用', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '在此会话启用' }).count(), 0)
  await mkdir('artifacts/audit', { recursive: true })
  await page.screenshot({ path: 'artifacts/audit/editor-desktop.png', fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.screenshot({ path: 'artifacts/audit/editor-mobile.png', fullPage: true })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  assert.deepEqual(errors, [])
  assert.equal(saves, 2)
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: '放弃修改' }).click()
  commands = [
    { name: 'repeat', type: 'prompt', description: 'First duplicate', prompt: 'first' },
    { name: 'repeat', type: 'prompt', description: 'Second duplicate', prompt: 'second' },
  ]
  revision = 'duplicates'
  await page.evaluate(() => window.remount())
  await page.getByRole('button', { name: '删除 /repeat' }).nth(1).click()
  const confirmation = page.getByRole('alertdialog')
  assert.equal(await confirmation.count(), 1)
  await confirmation.getByRole('button', { name: '删除', exact: true }).click()
  await page.getByText(/已保存 ·/).waitFor()
  assert.deepEqual(commands.map(c => c.description), ['First duplicate'])
  assert.equal(saves, 3)

  commands = [{ name: 'forward', type: 'alias', description: 'Forward', target: '/review\nexample' }]
  revision = 'alias-separator'
  await page.evaluate(() => window.remount())
  await page.getByRole('button', { name: '编辑 /forward', exact: true }).click()
  const target = page.getByLabel('目标命令', { exact: true })
  assert.equal(await target.inputValue(), '/review\nexample')
  await target.fill('/review\nupdated')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.getByText(/已保存 ·/).waitFor()
  assert.equal(commands[0].target, '/review\nupdated')
  assert.equal(saves, 4)

  await page.getByRole('button', { name: '编辑 /forward', exact: true }).click()
  await page.getByLabel('描述', { exact: true }).fill('Kept draft')
  forceConflict = true
  await page.getByRole('button', { name: '保存', exact: true }).click()
  commands[0] = { ...commands[0], target: '/review external' }
  revision = 'external-alias'
  await page.getByRole('button', { name: '加载最新列表' }).click()
  await page.getByRole('button', { name: '作为新命令编辑' }).waitFor()
  assert.ok(await page.getByRole('button', { name: '保存', exact: true }).isDisabled())
  assert.equal(await page.getByLabel('描述', { exact: true }).inputValue(), 'Kept draft')
  assert.equal(commands[0].target, '/review external')
  assert.equal(saves, 5)
  assert.deepEqual(errors, [])
  console.log('Browser checks passed: draft protection, preview, revision conflict, identity, shortcut, duplicate, draft recovery, mobile overflow, duplicate row deletion, project disable, multiline alias editing, and concurrent row edits.')
} catch (e) { console.error('UI STATE:', await page.locator('body').innerText()); throw e }
finally { await browser.close(); await new Promise(resolve => server.close(resolve)) }
