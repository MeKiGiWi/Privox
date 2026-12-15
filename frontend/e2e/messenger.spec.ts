import { expect, test, type Browser, type Page } from '@playwright/test'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const password = 'coursework password'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp2kAAAAASUVORK5CYII=', 'base64')

async function account(page: Page, login: string) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Создать аккаунт' }).click()
  await page.getByLabel('Логин', { exact: true }).fill(login)
  await page.getByLabel('Пароль').fill(password)
  await page.getByRole('button', { name: 'Зарегистрироваться' }).click()
  await expect(page.getByRole('heading', { name: 'Вход', exact: true })).toBeVisible()
  await page.getByLabel('Пароль').fill(password)
  await page.getByRole('button', { name: 'Войти' }).click()
  await expect(page.getByRole('status', { name: 'В сети', exact: true })).toBeVisible()
}

async function openContacts(page: Page) {
  await page.getByRole('button', { name: 'Главное меню' }).click()
  await page.getByRole('button', { name: /^Контакты/ }).click()
}

async function logout(page: Page) {
  const back = page.getByRole('button', { name: 'Назад к чатам' })
  if (await back.isVisible()) await back.click()
  await page.getByRole('button', { name: 'Главное меню' }).click()
  await page.getByRole('button', { name: 'Профиль', exact: true }).click()
  await page.getByRole('dialog', { name: 'Профиль' }).getByRole('button', { name: 'Выйти' }).click()
}

async function openPair(browser: Browser, algorithm: string, prepare?: (a: Page, b: Page) => Promise<void>, mode?: string, padding?: string, sharedContext = false) {
  const aContext = await browser.newContext()
  const bContext = sharedContext ? aContext : await browser.newContext()
  const alice = await aContext.newPage(), bob = await bContext.newPage()
  const suffix = randomBytes(5).toString('hex')
  const aName = 'alice_' + suffix, bName = 'bob_' + suffix
  try {
    await prepare?.(alice, bob)
    await Promise.all([account(alice, aName), account(bob, bName)])
    await Promise.all([alice, bob].map(openContacts))
    await alice.getByRole('button', { name: 'Добавить контакт' }).click()
    const add = alice.getByRole('dialog', { name: 'Добавить контакт' })
    await add.getByLabel('Логин пользователя').fill(bName)
    await add.getByRole('button', { name: 'Добавить', exact: true }).click()
    await expect(add).toHaveCount(0)
    await expect(alice.getByRole('button', { name: 'Отозвать' })).toBeVisible()
    await bob.getByRole('button', { name: 'Принять' }).click()
    await alice.getByLabel('Действия контакта ' + bName).click()
    await alice.getByRole('button', { name: 'Новый секретный чат' }).click()
    await alice.getByLabel('Алгоритм').selectOption(algorithm)
    await alice.getByLabel('Режим').selectOption(mode ?? (algorithm === 'MacGuffin' ? 'RandomDelta' : 'CTR'))
    await alice.getByLabel('Набивка').selectOption(padding ?? (algorithm === 'MacGuffin' ? 'Zeros' : 'PKCS7'))
    await alice.getByRole('button', { name: 'Создать чат' }).click()
    await bob.getByRole('button', { name: 'Назад из контактов' }).click()
    await bob.getByRole('button', { name: new RegExp(aName + '.*' + algorithm) }).click()
    await Promise.all([ready(alice), ready(bob)])
    return { alice, bob, aName, bName, close: () => sharedContext ? aContext.close() : Promise.all([aContext.close(), bContext.close()]) }
  } catch (err) {
    await Promise.all([aContext.close(), sharedContext ? Promise.resolve() : bContext.close()])
    throw err
  }
}
const ready = (page: Page) => expect(page.getByText('онлайн')).toBeVisible()
const history = (page: Page) => page.getByLabel('История сообщений')
async function sendText(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Сообщение' }).fill(text)
  await page.getByRole('button', { name: 'Отправить' }).click()
}
async function sendFile(page: Page, name: string, mimeType: string, buffer: Buffer) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Прикрепить файл' }).click(),
  ])
  await chooser.setFiles({ name, mimeType, buffer })
  await page.getByRole('button', { name: 'Отправить' }).click()
}
async function download(page: Page, name: string) {
  const [downloaded] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('link', { name: 'Скачать ' + name, exact: true }).click(),
  ])
  return readFile(await downloaded.path())
}

const exec = promisify(execFile)
async function queues() {
  const { stdout } = await exec('docker', [
    'compose', 'exec', '-T', 'rabbitmq', 'rabbitmqctl', 'list_queues', '--formatter=json',
    'name', 'messages', 'messages_ready', 'messages_unacknowledged', 'consumers',
  ], { cwd: fileURLToPath(new URL('../..', import.meta.url)) })
  return JSON.parse(stdout) as { name: string; messages: number; messages_unacknowledged: number; messages_ready: number; consumers: number }[]
}

async function expectDrained() {
  await expect.poll(async () => {
    const list = (await queues()).filter(queue => queue.name.startsWith('deliveries.') && queue.consumers > 0)
    return { present: list.length >= 2, empty: list.every(q => q.messages === 0 && q.messages_unacknowledged === 0 && q.messages_ready === 0) }
  }, { timeout: 18000 }).toEqual({ present: true, empty: true })
}

for (const algorithm of ['Camellia', 'MacGuffin']) {
  test(`${algorithm}: contacts, DH, encrypted chat, attachments, local history and chat lifecycle`, async ({ browser }) => {
    const errors: string[] = []
    let duplicate = true
    const traffic: { type: string; epoch?: string; data?: string }[] = []
    const pair = await openPair(browser, algorithm, async (a, b) => {
      for (const page of [a, b]) page.on('pageerror', error => errors.push(error.message))
      await b.addInitScript(() => {
        Object.defineProperty(window, 'showSaveFilePicker', {
          configurable: true,
          value: async ({ suggestedName }: { suggestedName: string }) => ({
            createWritable: async () => ({
              write: async (file: Blob | Uint8Array<ArrayBuffer>) => {
                const data = file instanceof Blob ? await file.arrayBuffer() : file
                const hash = await crypto.subtle.digest('SHA-256', data)
                const hex = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
                document.documentElement.dataset.savedHash = hex
                document.documentElement.dataset.savedName = suggestedName
              },
              close: async () => {},
            }),
          }),
        })
      })
      await b.routeWebSocket('**/ws*', ws => {
        const server = ws.connectToServer()
        server.onMessage(message => {
          const frame = JSON.parse(String(message))
          traffic.push(frame)
          ws.send(message)
          if (frame.type === 'fragment' && duplicate) { duplicate = false; ws.send(message) }
        })
      })
    })
    const { alice, bob, aName, bName } = pair
    try {
      await sendText(alice, 'Привет, Bob!')
      await expect(history(bob).getByText('Привет, Bob!')).toHaveCount(1)
      await expect(history(alice).getByText('Привет, Bob!')).toHaveCount(1)
      await sendText(bob, 'Привет, Alice!')
      await expect(history(alice).getByText('Привет, Alice!')).toBeVisible()
      await expect(history(bob).getByText('Привет, Alice!')).toBeVisible()

      await sendFile(alice, 'picture.png', 'image/png', png)
      const image = history(bob).getByRole('img', { name: 'picture.png' })
      await expect(image).toBeVisible()
      await expect.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1)
      await expect(history(alice).getByRole('img', { name: 'picture.png' })).toBeVisible()
      const binary = randomBytes(50 * 1024 * 1024 - 1)
      await sendFile(alice, 'example.bin', 'application/octet-stream', binary)
      await expect(history(bob).getByRole('link', { name: 'Скачать example.bin' })).toBeVisible({ timeout: 120000 })
      expect((await download(bob, 'example.bin')).equals(binary)).toBe(true)
      await history(bob).getByRole('article').filter({ hasText: 'Скачать example.bin' })
        .getByRole('button', { name: 'Сохранить как…' }).click()
      await expect(bob.locator('html')).toHaveAttribute('data-saved-name', 'example.bin')
      await expect(bob.locator('html')).toHaveAttribute('data-saved-hash', createHash('sha256').update(binary).digest('hex'))
      await expect(history(alice).getByRole('link', { name: 'Скачать example.bin' })).toBeVisible()
      const fragmentEpoch = traffic.find(f => f.type === 'fragment')?.epoch
      expect(fragmentEpoch).toBeTruthy()
      expect(traffic.filter(f => f.type === 'fragment').length).toBeGreaterThan(4)
      for (const frame of traffic.filter(f => f.type === 'fragment')) {
        const bytes = Buffer.from(frame.data!, 'base64')
        expect(bytes.includes(Buffer.from('Привет, Bob!'))).toBe(false)
        expect(bytes.includes(Buffer.from('example.bin'))).toBe(false)
      }
      await expectDrained()

      await Promise.all([alice.reload(), bob.reload()])
      await alice.getByRole('button', { name: new RegExp(bName + '.*' + algorithm) }).click()
      await bob.getByRole('button', { name: new RegExp(aName + '.*' + algorithm) }).click()
      await expect(history(alice).getByText('Привет, Bob!')).toBeVisible()
      await expect(history(bob).getByText('Привет, Alice!')).toBeVisible()
      expect((await download(bob, 'example.bin')).equals(binary)).toBe(true)
      await Promise.all([ready(alice), ready(bob)])
      await sendText(alice, 'После перезагрузки')
      await expect(history(bob).getByText('После перезагрузки')).toBeVisible()
      await expect(history(alice).getByText('После перезагрузки')).toBeVisible()
      expect(traffic.filter(f => f.type === 'fragment').at(-1)?.epoch).not.toBe(fragmentEpoch)

      await alice.locator('summary').click()
      await alice.getByRole('button', { name: 'Отключиться', exact: true }).click()
      await sendText(bob, 'Сообщение после повторного подключения')
      await expect(bob.getByText('оффлайн')).toBeVisible()
      await expect(history(alice).getByText('Сообщение после повторного подключения')).toHaveCount(0)
      await alice.getByRole('button', { name: 'Возобновить доставку' }).click()
      await Promise.all([ready(alice), ready(bob)])
      await expect(history(alice).getByText('Сообщение после повторного подключения')).toBeVisible()
      await bob.locator('summary').click()
      await bob.getByRole('button', { name: 'Отключить обоих' }).click()
      await expect(alice.getByText('оффлайн')).toBeVisible()
      await expect(bob.getByText('оффлайн')).toBeVisible()
      alice.once('dialog', dialog => void dialog.accept())
      await alice.getByRole('button', { name: 'Закрыть чат' }).click()
      await expect(bob.getByRole('button', { name: new RegExp(aName + '.*' + algorithm) })).toHaveCount(0)
      await expectDrained()
      await logout(alice)
      await expect(alice.getByRole('heading', { name: 'Вход' })).toBeVisible()
      expect(errors).toEqual([])
    } finally { await pair.close() }
  })
}

test('progress and all four cancellation phases with RabbitMQ delivery acknowledgements', async ({ browser }) => {
  let holdAfterFirst = false
  let holdPublish = false
  let holdAck = false
  let received = 0
  let releaseAck: (() => void) | undefined
  const pair = await openPair(browser, 'MacGuffin', async (a, b) => {
    for (const page of [a, b]) await page.addInitScript(() => {
      const flags = window as Window & { holdCrypto?: string }
      const native = Worker.prototype.postMessage
      Worker.prototype.postMessage = function(message: { type?: string }, options?: Transferable[] | StructuredSerializeOptions) {
        if (flags.holdCrypto && flags.holdCrypto === message.type) return
        native.call(this, message, Array.isArray(options) ? { transfer: options } : options)
      }
    })
    await a.routeWebSocket('**/ws*', ws => {
      const server = ws.connectToServer()
      ws.onMessage(message => {
        const frame = JSON.parse(String(message))
        if (holdPublish && frame.type === 'fragment' && frame.index > 0) return
        server.send(message)
      })
    })
    await b.routeWebSocket('**/ws*', ws => {
      const server = ws.connectToServer()
      server.onMessage(message => {
        const frame = JSON.parse(String(message))
        if (frame.type === 'fragment' && holdAfterFirst && received++ > 0) return
        ws.send(message)
      })
      ws.onMessage(message => {
        const frame = JSON.parse(String(message))
        if (holdAck && frame.type === 'ack' && !releaseAck) {
          releaseAck = () => server.send(message)
          return
        }
        server.send(message)
      })
    })
  })
  const { alice, bob } = pair
  const hold = (page: Page, phase: string) => page.evaluate(value => Object.assign(window, { holdCrypto: value }) && undefined, phase)
  const binary = randomBytes(800000)
  try {
    await hold(alice, 'encrypt')
    await sendFile(alice, 'cancel-encrypt.bin', 'application/octet-stream', binary)
    await expect(alice.getByRole('progressbar', { name: 'Шифрование' })).toBeVisible()
    await alice.getByRole('button', { name: 'Отменить: Шифрование' }).click()
    await expect(alice.getByRole('progressbar', { name: 'Шифрование' })).toHaveCount(0)
    await hold(alice, '')

    holdPublish = true
    await sendFile(alice, 'cancel-send.bin', 'application/octet-stream', binary)
    const sending = alice.getByRole('progressbar', { name: 'Отправка' })
    await expect(sending).toBeVisible()
    await expect.poll(() => sending.evaluate(p => (p as HTMLProgressElement).value)).toBeGreaterThan(0)
    await alice.getByRole('button', { name: 'Отменить: Отправка' }).click()
    await expect(sending).toHaveCount(0)
    await expect(bob.getByRole('progressbar', { name: 'Получение' })).toHaveCount(0)
    holdPublish = false

    holdAfterFirst = true
    await sendFile(alice, 'cancel-receive.bin', 'application/octet-stream', binary)
    const receiving = bob.getByRole('progressbar', { name: 'Получение' })
    await expect(receiving).toBeVisible()
    const ratio = await receiving.evaluate(p => (p as HTMLProgressElement).value)
    expect(ratio).toBeGreaterThan(0)
    expect(ratio).toBeLessThan(1)
    await bob.getByRole('button', { name: 'Отменить: Получение' }).click()
    await expect(receiving).toHaveCount(0)
    await expect(alice.getByRole('progressbar', { name: 'Отправка' })).toHaveCount(0)
    holdAfterFirst = false

    await hold(bob, 'decrypt')
    await sendFile(alice, 'cancel-decrypt.bin', 'application/octet-stream', binary)
    await expect(bob.getByRole('progressbar', { name: 'Дешифрование' })).toBeVisible()
    await bob.getByRole('button', { name: 'Отменить: Дешифрование' }).click()
    await expect(bob.getByRole('progressbar', { name: 'Дешифрование' })).toHaveCount(0)
    await expect(alice.getByRole('progressbar', { name: 'Отправка' })).toHaveCount(0)
    await hold(bob, '')
    await expect(history(bob).getByRole('link')).toHaveCount(0)

    holdAck = true
    await sendText(alice, 'Брокер ждёт подтверждения')
    await expect(history(bob).getByText('Брокер ждёт подтверждения')).toBeVisible()
    await expect.poll(async () => (await queues()).some(q => q.messages_unacknowledged > 0), { timeout: 18000 }).toBe(true)
    expect(releaseAck).toBeDefined()
    releaseAck!()
    await expectDrained()
    for (const page of [alice, bob]) {
      expect(await page.evaluate(async () => {
        const [{ name }] = (await indexedDB.databases()).filter(db => db.name?.startsWith('coursework-history-'))
        return await new Promise<number>((resolve, reject) => {
          const req = indexedDB.open(name!)
          req.onerror = () => reject(req.error)
          req.onsuccess = () => {
            const db = req.result
            const get = db.transaction('chunks').objectStore('chunks').count()
            get.onsuccess = () => { db.close(); resolve(get.result) }
            get.onerror = () => { db.close(); reject(get.error) }
          }
        })
      })).toBe(0)
    }
  } finally { await pair.close() }
})

test('socket loss invalidates in-flight data and stale epochs', async ({ browser }) => {
  let offline = false
  let gate = false
  let firstFrame: string | undefined
  let closeBobSocket: (() => void) | undefined
  let replay: ((message: string) => void) | undefined
  const pair = await openPair(browser, 'Camellia', async (_, b) => {
    await b.routeWebSocket('**/ws*', ws => {
      if (offline) { ws.close({ code: 4002 }); return }
      const server = ws.connectToServer()
      closeBobSocket = () => { server.close({ code: 4002 }); ws.close({ code: 4002 }) }
      replay = message => ws.send(message)
      server.onMessage(message => {
        const frame = JSON.parse(String(message))
        if (frame.type === 'fragment' && gate) {
          if (firstFrame) return
          firstFrame = String(message)
        }
        ws.send(message)
      })
    })
  })
  const { alice, bob } = pair
  try {
    gate = true
    await sendFile(alice, 'interrupted.bin', 'application/octet-stream', randomBytes(450000))
    await expect(bob.getByRole('progressbar', { name: 'Получение' })).toBeVisible()
    offline = true
    closeBobSocket!()
    await expect(alice.getByText('оффлайн')).toBeVisible()
    await expect(bob.getByRole('progressbar', { name: 'Получение' })).toHaveCount(0)
    gate = false
    offline = false
    await Promise.all([ready(alice), ready(bob)])
    await expect(history(bob).getByRole('link', { name: 'Скачать interrupted.bin' })).toBeVisible({ timeout: 60000 })
    replay!(firstFrame!)
    await expect(history(bob).getByRole('link')).toHaveCount(1)

    await sendText(alice, 'Снова на связи')
    await expect(history(bob).getByText('Снова на связи')).toBeVisible()
    await expect(history(alice).getByText('Снова на связи')).toBeVisible()
    await expectDrained()
  } finally { await pair.close() }
})

test('an undeliverable chat does not block messages to another online chat', async ({ browser }) => {
  const aliceContext = await browser.newContext()
  const bobContext = await browser.newContext()
  const carolContext = await browser.newContext()
  const alice = await aliceContext.newPage()
  const bob = await bobContext.newPage()
  const carol = await carolContext.newPage()
  const suffix = randomBytes(5).toString('hex')
  const names = { bob: 'bob_' + suffix, carol: 'carol_' + suffix }

  async function createChat(peer: Page, name: string) {
    await openContacts(alice)
    await alice.getByRole('button', { name: 'Добавить контакт' }).click()
    const add = alice.getByRole('dialog', { name: 'Добавить контакт' })
    await add.getByLabel('Логин пользователя').fill(name)
    await add.getByRole('button', { name: 'Добавить', exact: true }).click()
    await expect(add).toHaveCount(0)
    await openContacts(peer)
    await peer.getByRole('button', { name: 'Принять' }).click()
    await alice.getByLabel('Действия контакта ' + name).click()
    await alice.getByRole('button', { name: 'Новый секретный чат' }).click()
    await alice.getByRole('button', { name: 'Создать чат' }).click()
  }

  try {
    await Promise.all([account(alice, 'alice_' + suffix), account(bob, names.bob), account(carol, names.carol)])
    await createChat(bob, names.bob)
    await bob.close()
    await expect(alice.getByText('оффлайн')).toBeVisible()
    await sendText(alice, 'Ждёт обмена ключами')
    await expect(history(alice).getByText('Ждёт обмена ключами')).toBeVisible()

    await createChat(carol, names.carol)
    await carol.getByRole('button', { name: 'Назад из контактов' }).click()
    await carol.getByRole('button', { name: new RegExp('alice_' + suffix + '.*Camellia') }).click()
    await Promise.all([ready(alice), ready(carol)])
    await sendText(alice, 'Доставлено в другой чат')
    await expect(history(carol).getByText('Доставлено в другой чат')).toBeVisible()
    await expect(history(alice).getByText('Доставлено в другой чат')).toBeVisible()
    await sendText(carol, 'Ответ из другого чата')
    await expect(history(alice).getByText('Ответ из другого чата')).toBeVisible()

    await alice.getByRole('button', { name: new RegExp(names.bob + '.*Camellia') }).click()
    await expect(history(alice).getByText('Ждёт обмена ключами')).toBeVisible()
    await expect(history(alice).getByText('Ожидает отправки')).toBeVisible()
  } finally {
    await Promise.all([aliceContext.close(), bobContext.close(), carolContext.close()])
  }
})

test('a second account on the same browser gets its own history and pre-DH data is queued', async ({ browser }) => {
  let rejected: Promise<boolean> | undefined
  const attempted = randomBytes(16).toString('hex')
  const pair = await openPair(browser, 'Camellia', async (alice, bob) => {
    // Hold Bob's join at the socket until Alice's pre-DH transfer has been queued.
    let resolveAttempt: (ok: boolean) => void
    rejected = new Promise(resolve => { resolveAttempt = resolve })
    await alice.routeWebSocket('**/ws*', ws => {
      const server = ws.connectToServer()
      let attemptedOnce = false
      server.onMessage(message => {
        const frame = JSON.parse(String(message))
        ws.send(message)
        if (frame.type === 'waiting' && !attemptedOnce) {
          attemptedOnce = true
          server.send(JSON.stringify({
            type: 'fragment', chat: frame.chat, epoch: frame.epoch,
            id: attempted, index: 0, count: 1, data: 'AAAA',
          }))
        }
        if (frame.id === attempted) resolveAttempt(frame.type === 'error')
      })
    })
    await bob.routeWebSocket('**/ws*', ws => {
      const server = ws.connectToServer()
      ws.onMessage(async message => {
        const frame = JSON.parse(String(message))
        if (frame.type === 'join') await rejected
        server.send(message)
      })
    })
  })
  const { alice, bob, aName, bName } = pair
  try {
    expect(await rejected).toBe(false)
    await expectDrained()
    const marker = 'История первого аккаунта'
    await sendText(alice, marker)
    await expect(history(alice).getByText(marker)).toBeVisible()
    await expect(history(bob).getByText(marker)).toBeVisible()
    const userID = (page: Page) => page.evaluate(async () => (await (await fetch('/api/me')).json()).id as number)
    const firstID = await userID(alice)
    await logout(alice)
    await expect(alice.getByRole('heading', { name: 'Вход', exact: true })).toBeVisible()
    await account(alice, 'other_' + randomBytes(5).toString('hex'))
    const otherID = await userID(alice)
    expect(otherID).not.toBe(firstID)
    await expect(alice.getByText('Чатов пока нет')).toBeVisible()
    await expect(alice.getByText(marker)).toHaveCount(0)
    await expect.poll(() => alice.evaluate(async prefix =>
      (await indexedDB.databases()).some(db => db.name === 'coursework-history-' + prefix), otherID)).toBe(true)
    await logout(alice)
    await alice.getByLabel('Логин', { exact: true }).fill(aName)
    await alice.getByLabel('Пароль').fill(password)
    await alice.getByRole('button', { name: 'Войти' }).click()
    await alice.getByRole('button', { name: new RegExp(bName + '.*Camellia') }).click()
    await expect(history(alice).getByText(marker)).toBeVisible()
  } finally { await pair.close() }
})

test('repeated WebSocket replacement keeps the AMQP connection healthy', async ({ page }) => {
  const credentials = { login: 'reconnect_' + randomBytes(5).toString('hex'), password }
  expect((await page.request.post('/api/register', { data: credentials })).ok()).toBe(true)
  expect((await page.request.post('/api/login', { data: credentials })).ok()).toBe(true)
  // Keep the app's automatic reconnect out of the raw WebSocket stress test.
  await page.goto('/api/me')
  const connected = await page.evaluate(async () => {
    let count = 0
    for (let round = 0; round < 6; round++) {
      await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((resolve, reject) => {
        const url = new URL('/ws', location.href)
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
        const ws = new WebSocket(url)
        ws.onmessage = event => {
          if (JSON.parse(event.data).type === 'connected') { count++; ws.close(1000) }
        }
        ws.onerror = () => reject(new Error('WebSocket upgrade failed'))
        ws.onclose = event => {
          if (event.code === 1000 || event.code === 4001) resolve()
          else reject(new Error('Unexpected close code ' + event.code))
        }
      })))
    }
    return count
  })
  expect(connected).toBe(36)
  expect((await page.request.get('/api/me')).ok()).toBe(true)
})

test('durable broker delivery works while sender stays logged out', async ({ browser }) => {
  const pair = await openPair(browser, 'Camellia', undefined, 'PCBC', 'ANSI-X923', true)
  const { alice, bob } = pair
  try {
    await alice.setViewportSize({ width: 390, height: 844 })
    await expect(alice.getByRole('button', { name: 'Назад к чатам' })).toBeVisible()
    const receiver = bob.context()
    const bobID = await bob.evaluate(async () => (await (await fetch('/api/me', { headers: { Authorization: 'Bearer ' + sessionStorage.getItem('coursework-session') } })).json()).id)
    const aliceID = await alice.evaluate(async () => (await (await fetch('/api/me', { headers: { Authorization: 'Bearer ' + sessionStorage.getItem('coursework-session') } })).json()).id)
    expect(aliceID).not.toBe(bobID)
    await expect.poll(async () => (await queues()).some(queue => queue.name === 'deliveries.' + bobID)).toBe(true)
    await logout(bob)
    await expect(bob.getByRole('heading', { name: 'Вход', exact: true })).toBeVisible()
    await bob.close()
    await expect(alice.getByText('оффлайн')).toBeVisible()
    const text = 'Сообщение из очереди брокера'
    const attachment = Buffer.concat([randomBytes(150000), Buffer.alloc(23)])
    await sendText(alice, text)
    await sendFile(alice, 'offline.bin', 'application/octet-stream', attachment)
    await expect(history(alice).getByRole('article').filter({ hasText: text }).getByText('Принято сервером')).toBeVisible()
    await expect(history(alice).getByRole('article').filter({ hasText: 'offline.bin' }).getByText('Принято сервером')).toBeVisible()
    await expect.poll(async () => {
      const inbox = (await queues()).find(queue => queue.name === 'deliveries.' + bobID)
      return inbox?.messages_ready ?? 0
    }).toBeGreaterThanOrEqual(4)

    await logout(alice)
    await expect(alice.getByRole('heading', { name: 'Вход', exact: true })).toBeVisible()
    await alice.close()
    if (process.env.VERIFY_BROKER_RESTART === '1') {
      const cwd = fileURLToPath(new URL('../..', import.meta.url))
      await exec('docker', ['compose', 'restart', 'rabbitmq'], { cwd })
      await exec('docker', ['compose', 'up', '-d', '--wait'], { cwd })
      await expect.poll(async () => {
        const inbox = (await queues()).find(queue => queue.name === 'deliveries.' + bobID)
        return inbox?.messages_ready ?? 0
      }).toBeGreaterThanOrEqual(4)
    }
    const page = await receiver.newPage()
    await page.goto('/')
    await page.getByLabel('Логин', { exact: true }).fill(pair.bName)
    await page.getByLabel('Пароль').fill(password)
    await page.getByRole('button', { name: 'Войти' }).click()
    await page.getByRole('button', { name: new RegExp(pair.aName + '.*Camellia') }).click()
    await expect(history(page).getByText(text)).toHaveCount(1)
    await expect(history(page).getByRole('link', { name: 'Скачать offline.bin' })).toBeVisible()
    expect((await download(page, 'offline.bin')).equals(attachment)).toBe(true)
    await expect.poll(async () => (await queues()).find(queue => queue.name === 'deliveries.' + bobID)?.messages).toBe(0)
    await page.reload()
    await page.getByRole('button', { name: new RegExp(pair.aName + '.*Camellia') }).click()
    await expect(history(page).getByText(text)).toHaveCount(1)
  } finally { await pair.close() }
})

test('a failed publication is visible and can be retried', async ({ browser }) => {
  let rejectNext = true
  const pair = await openPair(browser, 'Camellia', async alice => {
    await alice.routeWebSocket('**/ws*', ws => {
      const server = ws.connectToServer()
      ws.onMessage(message => {
        const frame = JSON.parse(String(message))
        if (frame.type === 'fragment' && rejectNext) {
          rejectNext = false
          ws.send(JSON.stringify({ type: 'error', chat: frame.chat, epoch: frame.epoch, id: frame.id, index: frame.index }))
          return
        }
        server.send(message)
      })
    })
  })
  const { alice, bob } = pair
  try {
    const text = 'Сообщение после повтора'
    await sendText(alice, text)
    const bubble = history(alice).getByRole('article').filter({ hasText: text })
    await expect(bubble.getByText('Не отправлено')).toBeVisible()
    await expect(history(bob).getByText(text)).toHaveCount(0)
    await bubble.getByRole('button', { name: 'Повторить' }).click()
    await expect(history(bob).getByText(text)).toHaveCount(1)
    await expect(bubble.getByText('Не отправлено')).toHaveCount(0)
  } finally { await pair.close() }
})

test('mobile navigation exposes contact creation only from the contacts panel', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await account(page, 'menu_' + randomBytes(5).toString('hex'))
  const addButton = page.getByRole('button', { name: 'Добавить контакт' })
  await expect(page.getByRole('textbox', { name: 'Поиск', exact: true })).toBeVisible()
  await expect(addButton).toHaveCount(0)

  const menu = page.getByRole('button', { name: 'Главное меню' })
  await menu.click()
  const choices = page.getByRole('group', { name: 'Главное меню' })
  await expect(choices.getByRole('button')).toHaveText(['Профиль', 'Контакты'])
  await choices.getByRole('button', { name: 'Профиль' }).click()
  const profile = page.getByRole('dialog', { name: 'Профиль' })
  await expect(profile.getByRole('button', { name: 'Выйти' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(profile).toHaveCount(0)

  await openContacts(page)
  const contacts = page.getByRole('complementary', { name: 'Контакты' })
  await expect(addButton).toBeVisible()
  const panel = (await contacts.boundingBox())!
  const button = (await addButton.boundingBox())!
  expect(panel.x + panel.width - (button.x + button.width)).toBeLessThan(32)
  expect(panel.y + panel.height - (button.y + button.height)).toBeLessThan(32)
  await addButton.click()
  const dialog = page.getByRole('dialog', { name: 'Добавить контакт' })
  await expect(dialog.getByRole('textbox')).toHaveCount(1)
  await expect(dialog.getByLabel('Логин пользователя')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Добавить', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Назад из контактов' }).click()
  await expect(addButton).toHaveCount(0)
})
