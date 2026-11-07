// Render the production components with public example data in an isolated light-theme page.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium } from '@playwright/test'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const commands = [
  { name: 'review', aliases: ['rv'], description: '审查当前 Git 改动，按严重程度列出问题与修改建议。', type: 'prompt', prompt: '审查 git diff 中的改动，按严重程度列出问题并给出修改建议。\n重点关注：$ARGUMENTS' },
  { name: 'branch', aliases: [], description: '显示当前工作目录所在的 Git 分支。', type: 'exec', command: 'git branch --show-current', cwd: 'workspace', timeoutMs: 30000 },
  { name: 'recent', aliases: ['log'], description: '查看最近提交记录，默认显示 5 条。', type: 'exec', command: 'git log --oneline -n "${1:-5}"' },
  { name: 'c', aliases: [], description: '调用宿主的上下文压缩命令。', type: 'alias', target: '/compact' },
]
const statuses = commands.map(c => ({ name: c.name, configuredNames: [c.name, ...c.aliases], activeNames: c.name === 'review' ? ['rv'] : [c.name, ...c.aliases], conflicts: c.name === 'review' ? ['review'] : [], status: c.name === 'review' ? 'partial' : 'active', source: 'global' }))
const snippet = `import React from 'react';
import {createRoot} from 'react-dom/client';
import {SlashCommandSection} from './src/client/panel.tsx';
import {makeSnapshotReply} from './src/client/chat.tsx';
import {zh} from './src/client/locales.ts';
const t=(k,p={})=>Object.entries(p).reduce((v,[a,b])=>v.replaceAll('{'+a+'}',String(b)),zh[k]||k);
const useSessions=select=>select({ids:['sample'],byId:{sample:{displayTitle:'示例项目',cwd:'/workspace/example'}}});
const Reply=makeSnapshotReply(t);
const data={name:'recent',args:' 3',seq:1,time:0,commandId:'demo',outcome:{kind:'success',text:'a82d516 feat: add command previews\\n6c29ab4 fix: preserve editing drafts\\n94e03af test: cover naming conflicts'},snapshot:{commandId:'demo',sessionId:'sample',entryName:'recent',type:'exec',source:'global',completedAt:1,exec:{cwd:'/workspace/example',elapsedMs:42,truncated:false,exit:'0'}}};
createRoot(document.getElementById('root')).render(location.pathname==='/execution' ? <Reply node={{data}}/> : <SlashCommandSection t={t} useSessions={useSessions}/>);`
const bundle = await build({ stdin: { contents: snippet, resolveDir: resolve('.'), loader: 'tsx' }, write: false, bundle: true, format: 'iife', platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' } })
const source = await readFile('src/client/index.tsx', 'utf8')
const css = source.match(/const css = `([\s\S]*?)`/)[1]
const theme = `:root{color-scheme:light;--dsw-alias-label-primary:#262626;--dsw-alias-label-secondary:#595959;--dsw-alias-label-tertiary:#737373;--dsw-alias-label-dimmed:#737373;--dsw-alias-settings-card-stroke:#dedede;--dsw-alias-settings-card-fill:#fff;--dsw-alias-border-l3:#d6d6d6;--dsw-alias-border-l4:#c5c5c5;--dsw-alias-bg-module-platform:#f6f6f6;--dsw-alias-bg-layer-1:#fff;--dsw-alias-button-primary-fill:#2463eb;--dsw-alias-label-primary-foreground:#fff;--dsw-alias-state-error-primary:#b42318;--dsw-alias-state-warn-label:#8a5300;--dsw-alias-tooltip-bg:#242424;--dsw-alias-interactive-bg-hover:#ededed;--dsw-alias-state-business-primary:#2463eb;--dsw-radius-xl:12px;--dsw-radius-lg:10px;--dsw-radius-md:8px;--dsw-radius-sm:6px;--dsw-radius-xs:4px;--ds-font-family-code:ui-monospace,SFMono-Regular,Consolas,monospace}*{box-sizing:border-box}body{background:#fff;color:#262626;font-family:Arial,'Noto Sans CJK SC',sans-serif;margin:0;padding:32px}#root{max-width:760px;margin:auto}`
const server = createServer((req, res) => {
  res.setHeader('content-type', req.url === '/bundle.js' ? 'text/javascript' : 'text/html; charset=utf-8')
  res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>自定义命令</title><style>${theme}${css}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
let browser
try {
  browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}), headless: true, args: ['--no-sandbox'] })
  const page = await browser.newPage({ viewport: { width: 824, height: 1400 }, deviceScaleFactor: 2, colorScheme: 'light' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/dsh-slash-command/**', route => route.fulfill({ json: { ok: true, revision: 'example', commands, commandStatuses: statuses, activationErrors: [] } }))
  const base = `http://127.0.0.1:${server.address().port}`
  await mkdir('docs/images', { recursive: true })
  await page.goto(base)
  await page.getByText('部分生效', { exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready)
  // Capture only the populated command-management region, excluding unrelated session selection.
  const project = await page.locator('.dsc-project').boundingBox()
  await page.screenshot({ path: 'docs/images/commands-light.png', clip: { x: 16, y: 16, width: 792, height: Math.ceil(project.y - 16) } })
  await page.getByRole('button', { name: '编辑 /review', exact: true }).click()
  await page.getByText('预览参数展开', { exact: true }).click()
  await page.getByLabel('试填命令参数').fill('src/ 中的错误处理与边界条件')
  await page.locator('.dsc-editor').screenshot({ path: 'docs/images/preview-light.png' })
  await page.goto(base + '/execution')
  await page.getByRole('button', { name: '复制输出' }).waitFor()
  await page.locator('#root').screenshot({ path: 'docs/images/execution-light.png' })
  assert.deepEqual(errors, [])
  console.log('Captured three light-theme screenshots from production components using example data.')
} finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)) }
