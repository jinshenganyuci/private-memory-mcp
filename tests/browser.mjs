import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { chromium } from 'playwright-core'

// This workflow writes synthetic records and intentionally keeps them for visual review.
assert.equal(process.env.PM_BROWSER_TEST, 'yes', 'Set PM_BROWSER_TEST=yes only for a disposable, empty instance.')
assert.ok(process.env.PM_URL && process.env.PM_ACCESS && process.env.SHOTS, 'PM_URL, PM_ACCESS and SHOTS are required.')
const url = new URL(process.env.PM_URL)
const host = url.hostname.replace(/^\[|\]$/g, '')
assert.ok(url.protocol === 'https:' && isIP(host) && url.pathname === '/' && !url.username && !url.password && !url.search && !url.hash, 'PM_URL must be the HTTPS origin of the test instance.')
const token = (await readFile(join(process.env.PM_ACCESS, process.env.PM_SEPARATE_WEB === 'yes' ? 'web-password' : 'token'), 'utf8')).trim()
assert.ok(token && !/[\x00-\x20\x7f]/.test(token), 'The test access token is missing or malformed.')
const certificate = new X509Certificate(await readFile(join(process.env.PM_ACCESS, 'server.crt')))
assert.ok(certificate.checkIP(host), 'The test certificate does not cover the requested IP address.')
const pin = createHash('sha256').update(certificate.publicKey.export({ type:'spki', format:'der' })).digest('base64')
const shots = process.env.SHOTS

const lines = 'const demoNormalize927 = "例子";  \r\n\tconsole.log(demoNormalize927);\r\n\r\n'
const initial = '代码片段 · CRLF 原文'
const renamed = '代码片段 · 保留缩进与换行'
const codeTag = '开发笔记'
const accountTitle = '模拟账号 · 测试图床'
const accountText = '邮箱: demo@example.invalid\r\n测试口令: fake-example-only-927  \r\n'
const imageName = '海岸示意.png'

function pngChunk(name, data) {
  const payload = Buffer.concat([Buffer.from(name), data])
  let crc = 0xffffffff
  for (const byte of payload) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0)
  }
  const length = Buffer.alloc(4), hash = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  hash.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([length, payload, hash])
}
function samplePng() {
  const w = 256, h = 144, stride = w * 3 + 1
  const header = Buffer.alloc(13), pixels = Buffer.alloc(h * stride)
  header.writeUInt32BE(w); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 2
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sun = (x - 187) ** 2 + (y - 46) ** 2 < 18 ** 2
    const ridge = 82 + 12 * Math.sin(x / 37) + 8 * Math.cos(x / 19)
    const shore = 108 + 13 * Math.cos((x + 28) / 34)
    const color = sun ? [255, 242, 199] : y > shore ? [75, 108, 117] : y > ridge ? [149, 164, 159] : [229 + Math.round(y / 6), 198 + Math.round(y / 4), 185 + Math.round(y / 5)]
    const at = y * stride + x * 3 + 1
    pixels.set(color, at)
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))])
}
const image = samplePng()
const imageDigest = createHash('sha256').update(image).digest('hex')

function setupPage(context) {
  return context.newPage().then(page => {
    page.setDefaultTimeout(12000)
    page.setDefaultNavigationTimeout(18000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    return { page, errors }
  })
}
const exactText = (page, text) => page.getByText(text, { exact:true })
const button = (where, name) => where.getByRole('button', { name, exact:true })
const panel = page => page.locator('dialog.sheet[open]')

async function login(page) {
  await page.goto(url.origin, { waitUntil:'domcontentloaded' })
  await page.locator('#token').waitFor()
  if(page.viewportSize().width===1440) await page.screenshot({path:join(shots,'00-login.png')})
  await page.locator('#token').fill(token)
  await button(page, '解锁').click()
  await page.locator('#new-entry').waitFor({ state:'visible' })
}

// Browser fetch uses Chromium's pinned TLS session and the real Web login cookie.
async function json(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const options = body === undefined ? undefined : { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) }
    const response = await fetch(path, options)
    if (!response.ok) throw new Error(path + ' returned HTTP ' + response.status)
    return response.json()
  }, { path, body })
}
async function beginEntry(page, title, kind) {
  await page.locator('#new-entry').click()
  const box = panel(page)
  await box.getByRole('heading', { name:'新建资料', exact:true }).waitFor()
  await box.locator('#entry-title').fill(title)
  await box.locator('#entry-kind').selectOption(kind)
  return box
}
async function importText(box, value) {
  await box.locator('input[type=file]:not([multiple])').setInputFiles({ name:'原文.txt', mimeType:'text/plain', buffer:Buffer.from(value) })
  await box.getByText('已导入正文，请检查后保存。', { exact:true }).waitFor()
}
async function save(box, title) {
  await button(box, '保存').click()
  await box.getByRole('heading', { name:title, exact:true }).waitFor()
  await box.getByRole('heading', { name:'资料详情', exact:true }).waitFor()
}
async function close(box) {
  await button(box, '关闭资料窗口').click()
  await box.waitFor({ state:'hidden' })
}
async function openEntry(page, title) {
  await exactText(page, title).click()
  const box = panel(page)
  await box.getByRole('heading', { name:title, exact:true }).waitFor()
  return box
}
async function downloadBytes(page, control) {
  const [download] = await Promise.all([page.waitForEvent('download'), control.click()])
  assert.equal(await download.failure(), null)
  return readFile(await download.path())
}
async function scrollSafe(page, width) {
  const sizes = await page.evaluate(() => ({width:window.innerWidth, doc:document.documentElement.scrollWidth}))
  assert.equal(sizes.width, width, 'Mobile viewport meta is missing or incorrect.')
  assert.ok(sizes.doc <= sizes.width + 1, 'The page overflows horizontally on mobile.')
}

let browser
try {
  browser = await chromium.launch({
    executablePath:process.env.CHROMIUM || '/usr/bin/chromium',
    args:['--ignore-certificate-errors-spki-list=' + pin],
  })
  const desktop = await browser.newContext({viewport:{width:1440,height:1000},locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce',acceptDownloads:true})
  const {page, errors} = await setupPage(desktop)
  await mkdir(shots, {recursive:true})
  await login(page)
  assert.equal((await json(page, '/api/search', {limit:1})).total, 0, 'Refusing to write to a nonempty test library.')
  assert.equal((await json(page, '/api/search', {limit:1,trash:true})).total, 0, 'Refusing to write to a test library with a nonempty trash.')
  await mkdir(shots, {recursive:true})

  await page.locator('.choices').waitFor()
  await page.screenshot({path:join(shots,'00-empty.png')})
  let box = await beginEntry(page, initial, 'code')
  await importText(box, lines)
  await box.locator('#entry-tag').fill(codeTag)
  await button(box, '添加').click()
  await box.locator('input[type=file][multiple]').setInputFiles({ name:imageName, mimeType:'image/png', buffer:image })
  await button(box, '移除待保存附件 ' + imageName).waitFor()
  await save(box, initial)
  assert.equal(await box.locator('pre.raw-text').textContent(), lines)
  await page.waitForFunction(alt => Array.from(document.images).some(im => im.alt === alt && im.complete && im.naturalWidth > 0), imageName)
  assert.deepEqual(await downloadBytes(page, button(box, '下载')), Buffer.from(lines), 'The downloaded text differs from the uploaded CRLF source.')
  assert.deepEqual(await downloadBytes(page, box.getByRole('link', { name:'下载 ' + imageName, exact:true })), image, 'The downloaded image differs from the uploaded source.')

  await button(box, '编辑').click()
  await box.locator('#entry-title').fill(renamed)
  await save(box, renamed)
  assert.equal(await box.locator('pre.raw-text').textContent(), lines, 'Editing the title rewrote the code body.')
  const versionResult = await json(page, '/api/search', {q:'demoNormalize927',limit:10})
  assert.equal(versionResult.items.length, 1)
  const entry = await json(page, '/api/entries/' + versionResult.items[0].id)
  assert.equal(entry.title, renamed)
  assert.equal(entry.body, lines)
  assert.deepEqual(entry.tags,[codeTag])
  assert.equal(entry.files.length, 1)
  assert.equal(entry.files[0].sha256, imageDigest)
  assert.ok(entry.version >= 2)
  await close(box)

  const search = page.locator('#search')
  await search.fill('noMatchingRecord927')
  await exactText(page, renamed).waitFor({state:'hidden'})
  await search.fill('demoNormalize927')
  box = await openEntry(page, renamed)
  await button(box, '移到回收站').click()
  await button(box.locator('.confirm-box'), '移到回收站').click()
  await box.getByRole('heading', {name:'回收站详情',exact:true}).waitFor()
  assert.equal((await json(page, '/api/search', {q:'demoNormalize927'})).total, 0)
  assert.equal((await json(page, '/api/search', {trash:true})).total, 1)
  await close(box)
  await search.fill('')
  const trashSelector = page.locator('[data-view="trash"]')
  const trash = await trashSelector.count() ? trashSelector.first() : page.getByRole('button', {name:/回收站/}).first()
  await trash.click()
  box = await openEntry(page, renamed)
  await button(box, '恢复资料').click()
  await box.getByRole('heading', {name:'资料详情',exact:true}).waitFor()
  assert.equal((await json(page, '/api/search', {q:'demoNormalize927'})).total, 1)
  assert.equal((await json(page, '/api/search', {trash:true})).total, 0)
  await close(box)
  await page.reload({waitUntil:'domcontentloaded'})

  box = await beginEntry(page, accountTitle, 'account')
  await importText(box, accountText)
  await save(box, accountTitle)
  await button(box, '显示正文').waitFor()
  assert.equal(await box.locator('pre.raw-text').count(),0,'The private account body appeared before revealing it.')
  await button(box, '显示正文').click()
  assert.equal(await box.locator('pre.raw-text').textContent(),accountText)
  await button(box, '隐藏').click()
  await box.locator('pre.raw-text').waitFor({state:'detached'})
  await close(box)

  const note = '周末短途旅行清单'
  await json(page, '/api/entries', {title:note,kind:'note',body:'模拟资料\n\n出发前一天核对天气和路线，记得带充电线、水壶和随身相机。',tags:['出行','清单'],pinned:true})
  await json(page, '/api/entries', {title:'云盘订阅续费提醒',kind:'subscription',body:'模拟资料\n本地记录：续费前核对套餐和已用容量。',tags:['订阅','备忘']})
  await json(page, '/api/entries', {title:'海边散步 · 景色参考',kind:'image',body:'模拟资料\n暖色天空和海岸线的示意图。',tags:['摄影'],files:[{name:imageName,base64:image.toString('base64')}]})
  await page.reload({waitUntil:'domcontentloaded'})
  await exactText(page,note).waitFor()
  assert.ok(await page.locator('.records .open').first().evaluate(e => parseFloat(getComputedStyle(e).paddingLeft) >= 16))
  await page.screenshot({path:join(shots,'01-desktop-home.png')})
  box = await openEntry(page,renamed)
  await page.waitForFunction(alt => Array.from(document.images).some(im => im.alt === alt && im.complete && im.naturalWidth > 0), imageName)
  await page.screenshot({path:join(shots,'02-desktop-record.png')})
  await close(box)
  assert.deepEqual(errors, [], 'Desktop page emitted JavaScript errors.')

  const mobile = await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,locale:'zh-CN',timezoneId:'Asia/Shanghai',reducedMotion:'reduce'})
  const {page:phone,errors:phoneErrors} = await setupPage(mobile)
  await login(phone)
  await exactText(phone,note).waitFor()
  await scrollSafe(phone,390)
  await phone.screenshot({path:join(shots,'03-mobile-home.png')})
  box = await openEntry(phone,renamed)
  const bounds = await box.boundingBox()
  assert.ok(bounds && Math.abs(bounds.width-390) <= 1 && Math.abs(bounds.x) <= 1, 'The detail dialog does not fill the mobile screen.')
  await scrollSafe(phone,390)
  await phone.screenshot({path:join(shots,'04-mobile-record.png')})
  await close(box)
  assert.deepEqual(phoneErrors, [], 'Mobile page emitted JavaScript errors.')
  console.log('PASS desktop and mobile login, CRLF, original image download, metadata edit, search, trash, restore and account masking. Synthetic records were kept for review.')
} catch (error) {
  console.error(String(error?.stack || error).replaceAll(token,'[redacted]'))
  process.exitCode = 1
} finally {
  await browser?.close()
}
