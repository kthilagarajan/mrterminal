/**
 * End-to-end check of phone access: a local relay, a real build of the app
 * and a phone-sized browser.
 *
 *   (cd relay && npm run dev)          # relay on http://127.0.0.1:8787
 *   npm run build
 *   xvfb-run -a node scripts/smoke/phone-e2e.cjs     # Linux without a display
 *
 * Screenshots go to $SHOTS (default /tmp/phone-e2e). Exits non-zero on failure.
 */
const { _electron, chromium, devices } = require('playwright')
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const ROOT = path.resolve(__dirname, '../..')
const RELAY = process.env.RELAY || 'http://127.0.0.1:8787'
const SHOTS = process.env.SHOTS || '/tmp/phone-e2e'
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mrt-home-'))
const DEMO = fs.mkdtempSync(path.join(os.tmpdir(), 'storefront-'))
fs.mkdirSync(SHOTS, { recursive: true })
fs.writeFileSync(path.join(DEMO, 'package.json'), JSON.stringify({ name: 'storefront', scripts: { dev: "node -e \"let i=0;setInterval(()=>console.log('dev server tick',++i),1000)\"", test: "node -e \"console.log('12 tests passed')\"" } }, null, 2))
const env = { ...process.env, MRTERMINAL_HOME: HOME, MRTERMINAL_UPDATE_FEED: 'http://127.0.0.1:1/none' }
const failures = []
const check = (ok, what) => { console.log(ok ? '  ok  ' : '  FAIL', what); if (!ok) failures.push(what) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log('[e2e]', ...a)

;(async () => {
  const launch = () => _electron.launch({
    executablePath: require(path.join(ROOT, 'node_modules/electron')),
    args: [ROOT, '--no-sandbox', '--ozone-platform=x11'],
    env, cwd: ROOT
  })
  let app = await launch()
  let win = await app.firstWindow()
  await win.setViewportSize?.({ width: 1280, height: 800 }).catch(() => {})
  await sleep(2500)
  execFileSync('node', [path.join(ROOT, 'out/main/cli.js'), 'project', 'add', DEMO], { env })
  await sleep(1500)

  // Settings → Phone
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu', 'settings'))
  await sleep(500)
  await win.getByRole('tab', { name: 'Phone' }).click()
  await win.getByPlaceholder('https://mrterminal-relay.you.workers.dev').fill(RELAY)
  await win.getByPlaceholder('https://mrterminal-relay.you.workers.dev').press('Enter')
  await sleep(300)
  await win.getByText('Off', { exact: true }).click()
  await sleep(1500)
  await win.getByRole('button', { name: 'Pair a phone' }).click()
  await sleep(500)
  await win.screenshot({ path: SHOTS + '/mac-1-qr.png' })
  const state = await win.evaluate(() => window.api.remote.get())
  check(state.relay === 'online', `app connected to the relay (${state.relay} ${state.error || ''})`)

  const browser = await chromium.launch()
  const ctx = await browser.newContext({ ...devices['iPhone 15'], permissions: ['clipboard-read', 'clipboard-write'] })
  const phone = await ctx.newPage()
  phone.on('pageerror', (e) => log('phone error', e.message))
  await phone.goto(state.pairing.url)
  await sleep(2500)
  await phone.screenshot({ path: SHOTS + '/phone-1-code.png' })
  const phoneCode = (await phone.locator('.code').textContent()).replace(/\s/g, '')
  const macCode = (await win.locator('.phone-code').textContent()).replace(/\s/g, '')
  check(/^\d{6}$/.test(phoneCode) && phoneCode === macCode, `both screens show the same code (${phoneCode} / ${macCode})`)
  await win.screenshot({ path: SHOTS + '/mac-2-allow.png' })
  await win.getByRole('button', { name: 'Allow', exact: true }).click()
  await sleep(2500)
  await phone.screenshot({ path: SHOTS + '/phone-2-home.png' })
  check((await phone.evaluate(() => location.hash)) === '', 'pairing secret removed from the address')
  check((await phone.locator('.project').count()) >= 2, 'phone lists the projects')
  await win.screenshot({ path: SHOTS + '/mac-3-paired.png' })
  await win.keyboard.press('Escape')

  // Run a script from the phone
  await phone.locator('section', { hasText: DEMO }).getByRole('button', { name: 'Run ▾' }).click()
  await sleep(1500)
  await phone.screenshot({ path: SHOTS + '/phone-3-run-sheet.png' })
  await phone.locator('.sheet-item', { hasText: 'dev' }).first().click()
  await sleep(4000)
  await phone.screenshot({ path: SHOTS + '/phone-4-dev-running.png' })
  check(/dev server tick/.test(await phone.locator('.xterm-rows').innerText()), 'script started from the phone streams its output')
  await win.screenshot({ path: SHOTS + '/mac-4-dev-running.png' })
  await phone.locator('.key-back').click()
  await sleep(1000)

  // A plain shell, typed into from the phone
  await phone.locator('section', { hasText: DEMO }).getByRole('button', { name: 'Run ▾' }).click()
  await sleep(1200)
  await phone.locator('.sheet-item', { hasText: 'New terminal' }).click()
  await sleep(3000)
  await phone.locator('.xterm-helper-textarea').focus()
  await phone.keyboard.type('echo hello from the phone && ls\n')
  await sleep(1200)
  // Ctrl from the key bar, then "l" (clear) isn't wanted; test Ctrl+C on a sleep instead
  await phone.keyboard.type('sleep 30\n')
  await sleep(700)
  await phone.locator('.keybar .key', { hasText: '^C' }).click()
  await sleep(700)
  await phone.locator('.keybar .key', { hasText: 'Ctrl' }).click()
  await phone.keyboard.type('u')
  await phone.keyboard.type('printf "\\033[32mgreen\\033[0m %s\\n" "$COLUMNS x $LINES"\n')
  await sleep(1200)
  await phone.screenshot({ path: SHOTS + '/phone-5-shell.png' })
  await win.screenshot({ path: SHOTS + '/mac-5-shell.png' })
  const phoneText = await phone.locator('.xterm-rows').innerText()
  check(/hello from the phone/.test(phoneText), 'typing from the phone runs in the shell')
  check(/\^C/.test(phoneText), 'Ctrl-C from the key bar interrupts')
  check(/green \d+ x \d+/.test(phoneText), 'the shell sees the phone-sized terminal')

  // Full-screen app
  await phone.keyboard.type('vi package.json\n')
  await sleep(1500)
  await phone.screenshot({ path: SHOTS + '/phone-6-vi.png' })
  check(/storefront/.test(await phone.locator('.xterm-rows').innerText()), 'vim draws on the phone')
  await phone.locator('.keybar .key', { hasText: 'Esc' }).click()
  await phone.keyboard.type(':q!\n')
  await sleep(800)

  // A coding agent's full-screen interface, started from the phone
  await phone.locator('.key-back').click()
  await sleep(800)
  await phone.locator('section', { hasText: DEMO }).getByRole('button', { name: 'Run ▾' }).click()
  await sleep(1200)
  await phone.locator('.sheet-item', { hasText: 'Claude Code' }).click()
  await sleep(9000)
  await phone.screenshot({ path: SHOTS + '/phone-6b-claude.png' })
  check(/Claude Code|claude/i.test(await phone.locator('.xterm-rows').innerText()), 'an agent starts from the phone')
  await win.screenshot({ path: SHOTS + '/mac-6b-claude.png' })
  await phone.locator('.key-back').click()
  await sleep(800)
  await phone.locator('.term-row', { hasText: path.basename(DEMO) }).first().click()
  await sleep(1500)

  // Fit off: Mac size
  await phone.locator('.bar .key', { hasText: 'Fit' }).click()
  await sleep(1500)
  await phone.screenshot({ path: SHOTS + '/phone-7-mac-size.png' })
  await phone.locator('.bar .key', { hasText: 'Fit' }).click()
  await sleep(800)

  // Reconnect after the page is reloaded (pairing persists)
  await phone.reload()
  await sleep(3000)
  await phone.screenshot({ path: SHOTS + '/phone-8-after-reload.png' })
  check((await phone.locator('.status-dot').getAttribute('data-status')) === 'ready', 'phone reconnects after a reload')

  // The app quits and comes back: the phone waits, then reconnects by itself
  await app.close()
  // Reopen everything without asking, as most people set it.
  const configFile = path.join(HOME, 'config.json')
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  config.settings.restoreOnLaunch = 'resume'
  fs.writeFileSync(configFile, JSON.stringify(config))
  await sleep(1500)
  check((await phone.locator('.status-dot').getAttribute('data-status')) === 'offline', 'phone shows the computer offline')
  await phone.screenshot({ path: SHOTS + '/phone-8b-mac-offline.png' })
  app = await launch()
  win = await app.firstWindow()
  await sleep(6000)
  check((await phone.locator('.status-dot').getAttribute('data-status')) === 'ready', 'phone reconnects when the app is back')
  await phone.screenshot({ path: SHOTS + '/phone-8c-back.png' })

  // Revoke
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu', 'settings'))
  await sleep(500)
  await win.getByRole('tab', { name: 'Phone' }).click()
  await sleep(300)
  await win.screenshot({ path: SHOTS + '/mac-6-phones.png' })
  win.once('dialog', (d) => d.accept())
  await win.getByRole('button', { name: 'Remove', exact: true }).click()
  await sleep(2000)
  await phone.screenshot({ path: SHOTS + '/phone-9-removed.png' })
  check(/removed/.test(await phone.locator('.status-line').textContent()), 'removing the phone cuts it off')
  await phone.reload()
  await sleep(3000)
  check(/not paired/.test(await phone.locator('.status-line').textContent()), 'a removed phone cannot connect again')

  await browser.close()
  await app.close()
  console.log(failures.length ? `${failures.length} failed` : 'all passed', `· screenshots in ${SHOTS}`)
  process.exit(failures.length ? 1 : 0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
