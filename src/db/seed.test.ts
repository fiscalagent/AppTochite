import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { AppTochiteDB, type Client, type Sharpening, type Stone } from './db'
import { seedDatabaseWith } from './seed'

function makeDB(): AppTochiteDB {
  return new AppTochiteDB(`test-seed-${Math.random().toString(36).slice(2)}`)
}

// ─── Первый запуск (чистая установка) ────────────────────────────────────────

describe('Первый запуск (чистая установка)', () => {
  let db: AppTochiteDB

  beforeEach(async () => {
    db = makeDB()
    await db.open()
  })

  afterEach(async () => {
    db.close()
    await db.delete()
  })

  it('создаёт клиента «Я» (isSelf: true)', async () => {
    await seedDatabaseWith(db)
    const self = await db.clients.filter(c => c.isSelf).first()
    expect(self).toBeDefined()
    expect(self!.name).toBe('Я')
    expect(self!.isSelf).toBe(true)
  })

  it('создаёт ровно одного клиента «Я»', async () => {
    await seedDatabaseWith(db)
    const selfClients = await db.clients.filter(c => c.isSelf).toArray()
    expect(selfClients).toHaveLength(1)
  })

  it('добавляет камни из справочника (≥25)', async () => {
    await seedDatabaseWith(db)
    expect(await db.stones.count()).toBeGreaterThanOrEqual(25)
  })

  it('добавляет стали из справочника (≥50)', async () => {
    await seedDatabaseWith(db)
    expect(await db.steels.count()).toBeGreaterThanOrEqual(50)
  })

  it('добавляет ножи из справочника (≥100)', async () => {
    await seedDatabaseWith(db)
    expect(await db.knives.count()).toBeGreaterThanOrEqual(100)
  })

  it('устанавливает seedVersion = 12 в meta', async () => {
    await seedDatabaseWith(db)
    const meta = await db.meta.get('seedVersion')
    expect(meta?.value).toBe(12)
  })

  it('все seed-камни не кастомные (isCustom: false)', async () => {
    await seedDatabaseWith(db)
    const customCount = await db.stones.filter(s => s.isCustom).count()
    expect(customCount).toBe(0)
  })

  it('все seed-стали не кастомные (isCustom: false)', async () => {
    await seedDatabaseWith(db)
    const customCount = await db.steels.filter(s => s.isCustom).count()
    expect(customCount).toBe(0)
  })

  it('все seed-ножи не кастомные (isCustom: false)', async () => {
    await seedDatabaseWith(db)
    const customCount = await db.knives.filter(k => k.isCustom).count()
    expect(customCount).toBe(0)
  })

  it('seed содержит камни типа ao', async () => {
    await seedDatabaseWith(db)
    const count = await db.stones.where('type').equals('ao').count()
    expect(count).toBeGreaterThan(0)
  })

  // Тип 'galvanic' остаётся валидным в схеме (DMT и др. — гальванический способ
  // изготовления алмазных дисков), но из коробки seed-каталог их больше не
  // поставляет — DMT/Атома реклассифицированы как 'diamond'. Пользователь
  // может пометить свой кастомный камень как 'galvanic'.

  it('seed содержит камни типа natural', async () => {
    await seedDatabaseWith(db)
    const count = await db.stones.where('type').equals('natural').count()
    expect(count).toBeGreaterThan(0)
  })

  it('до вызова seedDatabase таблицы пустые', async () => {
    expect(await db.clients.count()).toBe(0)
    expect(await db.stones.count()).toBe(0)
    expect(await db.steels.count()).toBe(0)
    expect(await db.knives.count()).toBe(0)
    expect(await db.meta.count()).toBe(0)
  })
})

describe('Seed из двух соединений с одной IndexedDB', () => {
  let db: AppTochiteDB
  let secondConnection: AppTochiteDB
  let reference: AppTochiteDB

  beforeEach(async () => {
    db = makeDB()
    secondConnection = new AppTochiteDB(db.name)
    reference = makeDB()
    await db.open()
    await Promise.all([secondConnection.open(), reference.open()])
  })

  afterEach(async () => {
    secondConnection.close()
    db.close()
    reference.close()
    await Promise.all([db.delete(), reference.delete()])
  })

  async function readSeedState(database: AppTochiteDB) {
    const [stones, steels, knives, meta] = await Promise.all([
      database.stones.toArray(),
      database.steels.toArray(),
      database.knives.toArray(),
      database.meta.toArray(),
    ])
    return { stones, steels, knives, meta }
  }

  it('при одновременном первом запуске создаёт одного клиента «Я» и те же справочники, что один запуск', async () => {
    await seedDatabaseWith(reference)
    await Promise.all([seedDatabaseWith(db), seedDatabaseWith(secondConnection)])

    expect(await db.clients.filter(client => client.isSelf).count()).toBe(1)
    expect(await db.steels.count()).toBe(await reference.steels.count())
    expect(await db.knives.count()).toBe(await reference.knives.count())
    expect(await readSeedState(db)).toEqual(await readSeedState(reference))
  })

  it('продолжает частично выполненный seed один раз и сохраняет пользовательские записи', async () => {
    const date = new Date('2026-01-10')
    const client = {
      id: 8, guid: 'test-self', name: 'Мастер', isSelf: true,
      createdAt: date, updatedAt: date, phone: '+70000000000', company: 'Мастерская',
    } satisfies Client
    const sharpening = {
      id: 3, guid: 'test-sharpening', clientId: client.id, knifeBrand: 'Тестовый нож',
      status: 'done', receivedAt: date, doneAt: date,
    } satisfies Sharpening
    const stone = {
      id: 4, brand: 'TSPROF Alpha', type: 'galvanic', category: 'galvanic',
      description: 'Пользовательская запись', isCustom: true,
    } satisfies Stone
    const steel = { id: 5, name: 'Пользовательская сталь', isCustom: true }
    const knife = { id: 6, brand: 'Тестовый нож', isCustom: true }
    for (const database of [db, reference]) {
      await database.clients.add(client)
      await database.sharpenings.add(sharpening)
      await database.stones.bulkAdd([stone, { brand: 'King KW-65', type: 'ao', isCustom: false }])
      await database.steels.bulkAdd([steel, { name: 'VG-10', isCustom: false }])
      await database.knives.add(knife)
      await database.meta.put({ key: 'seedVersion', value: 1 })
    }

    await seedDatabaseWith(reference)
    await Promise.all([seedDatabaseWith(db), seedDatabaseWith(secondConnection)])

    expect(await db.clients.toArray()).toEqual([client])
    expect(await db.sharpenings.toArray()).toEqual([sharpening])
    expect(await db.steels.count()).toBe(await reference.steels.count())
    expect(await db.knives.count()).toBe(await reference.knives.count())
    expect(await db.stones.get(stone.id)).toEqual(stone)
    expect(await db.steels.get(steel.id)).toEqual(steel)
    expect(await db.knives.get(knife.id)).toEqual(knife)
    expect(await readSeedState(db)).toEqual(await readSeedState(reference))
  })

  it('откатывает прерванный шаг вместе с записью версии и продолжает из второго соединения', async () => {
    let firstStepState: Awaited<ReturnType<typeof readSeedState>> | undefined
    const put = db.meta.put.bind(db.meta)
    const failSecondStep = vi.spyOn(db.meta, 'put').mockImplementation((entry, id) => put(entry, id).then(async (key) => {
      if (entry.key === 'seedVersion' && entry.value === 1) {
        firstStepState = await readSeedState(db)
      }
      if (entry.key === 'seedVersion' && entry.value === 2) {
        throw new Error('Тестовое прерывание seed')
      }
      return key
    }))
    try {
      await expect(seedDatabaseWith(db)).rejects.toThrow('Тестовое прерывание seed')
    } finally {
      failSecondStep.mockRestore()
    }

    expect((await secondConnection.meta.get('seedVersion'))?.value).toBe(1)
    expect(await readSeedState(secondConnection)).toEqual(firstStepState)
    const clients = await secondConnection.clients.toArray()
    expect(clients).toHaveLength(1)
    db.close()

    await seedDatabaseWith(reference)
    await seedDatabaseWith(secondConnection)

    expect(await secondConnection.clients.toArray()).toEqual(clients)
    expect(await readSeedState(secondConnection)).toEqual(await readSeedState(reference))
  })
})

// ─── Повторный запуск (идемпотентность) ──────────────────────────────────────

describe('Повторный запуск (идемпотентность)', () => {
  let db: AppTochiteDB

  beforeEach(async () => {
    db = makeDB()
    await db.open()
    await seedDatabaseWith(db)
  })

  afterEach(async () => {
    db.close()
    await db.delete()
  })

  it('повторный вызов не дублирует клиента «Я»', async () => {
    const countBefore = await db.clients.count()
    await seedDatabaseWith(db)
    expect(await db.clients.count()).toBe(countBefore)
  })

  it('повторный вызов не дублирует камни', async () => {
    const countBefore = await db.stones.count()
    await seedDatabaseWith(db)
    expect(await db.stones.count()).toBe(countBefore)
  })

  it('повторный вызов не дублирует стали', async () => {
    const countBefore = await db.steels.count()
    await seedDatabaseWith(db)
    expect(await db.steels.count()).toBe(countBefore)
  })

  it('повторный вызов не дублирует ножи', async () => {
    const countBefore = await db.knives.count()
    await seedDatabaseWith(db)
    expect(await db.knives.count()).toBe(countBefore)
  })

  it('seedVersion остаётся 12 после повторного запуска', async () => {
    await seedDatabaseWith(db)
    const meta = await db.meta.get('seedVersion')
    expect(meta?.value).toBe(12)
  })
})

// ─── Переустановка (полная очистка данных) ────────────────────────────────────

describe('Переустановка (удаление всех данных — «Очистить данные сайта»)', () => {
  let db: AppTochiteDB
  let stonesAfterFirstInstall: number
  let steelsAfterFirstInstall: number
  let knivesAfterFirstInstall: number

  beforeEach(async () => {
    db = makeDB()
    await db.open()
    await seedDatabaseWith(db)

    stonesAfterFirstInstall = await db.stones.count()
    steelsAfterFirstInstall = await db.steels.count()
    knivesAfterFirstInstall = await db.knives.count()

    // Имитируем полную очистку хранилища браузера (все данные удалены)
    await db.clients.clear()
    await db.sharpenings.clear()
    await db.stones.clear()
    await db.steels.clear()
    await db.knives.clear()
    await db.meta.clear()
  })

  afterEach(async () => {
    db.close()
    await db.delete()
  })

  it('после очистки все основные таблицы пустые', async () => {
    expect(await db.clients.count()).toBe(0)
    expect(await db.stones.count()).toBe(0)
    expect(await db.steels.count()).toBe(0)
    expect(await db.knives.count()).toBe(0)
    expect(await db.meta.count()).toBe(0)
  })

  it('переустановка создаёт клиента «Я»', async () => {
    await seedDatabaseWith(db)
    const self = await db.clients.filter(c => c.isSelf).first()
    expect(self).toBeDefined()
    expect(self!.name).toBe('Я')
  })

  it('переустановка создаёт ровно одного клиента «Я»', async () => {
    await seedDatabaseWith(db)
    const selfClients = await db.clients.filter(c => c.isSelf).toArray()
    expect(selfClients).toHaveLength(1)
  })

  it('переустановка восстанавливает то же количество камней', async () => {
    await seedDatabaseWith(db)
    expect(await db.stones.count()).toBe(stonesAfterFirstInstall)
  })

  it('переустановка восстанавливает то же количество сталей', async () => {
    await seedDatabaseWith(db)
    expect(await db.steels.count()).toBe(steelsAfterFirstInstall)
  })

  it('переустановка восстанавливает то же количество ножей', async () => {
    await seedDatabaseWith(db)
    expect(await db.knives.count()).toBe(knivesAfterFirstInstall)
  })

  it('после переустановки seedVersion = 12', async () => {
    await seedDatabaseWith(db)
    const meta = await db.meta.get('seedVersion')
    expect(meta?.value).toBe(12)
  })

  it('пользовательские заточки не восстанавливаются после переустановки', async () => {
    // Данные пользователя из первой установки были уничтожены вместе с очисткой
    await seedDatabaseWith(db)
    expect(await db.sharpenings.count()).toBe(0)
  })
})

// ─── Потеря только таблицы meta ───────────────────────────────────────────────

describe('Неполное удаление: очищена только meta (данные БД остались)', () => {
  let db: AppTochiteDB
  let stonesBefore: number

  beforeEach(async () => {
    db = makeDB()
    await db.open()
    await seedDatabaseWith(db)
    stonesBefore = await db.stones.count()
    // Имитируем ситуацию, когда пользователь удалил только cookies/localStorage,
    // но IndexedDB уцелела (нетипичный сценарий, но возможный в некоторых браузерах)
    await db.meta.clear()
  })

  afterEach(async () => {
    db.close()
    await db.delete()
  })

  it('без meta seedVersion читается как undefined', async () => {
    const stored = await db.meta.get('seedVersion')
    expect(stored).toBeUndefined()
  })

  it('при потере meta seedDatabase не дублирует системные камни (catalog-sync идемпотентен)', async () => {
    // syncStonesCatalog сравнивает хэш STONES_CATALOG с meta.stonesCatalogHash.
    // При потере meta хэш тоже исчез — поэтому sync пересчитывает: удаляет все
    // системные (isCustom=false) камни и заливает каталог заново.
    // Итог: ровно STONES_CATALOG.length камней, без дублирования.
    await seedDatabaseWith(db)
    const stonesAfter = await db.stones.count()
    expect(stonesAfter).toBe(stonesBefore)
  })

  it('после повторного запуска seedVersion восстанавливается в 12', async () => {
    await seedDatabaseWith(db)
    const meta = await db.meta.get('seedVersion')
    expect(meta?.value).toBe(12)
  })
})

// ─── Пользовательские данные при переустановке ───────────────────────────────

describe('Пользовательские данные при переустановке', () => {
  let db: AppTochiteDB

  beforeEach(async () => {
    db = makeDB()
    await db.open()
    await seedDatabaseWith(db)
  })

  afterEach(async () => {
    db.close()
    await db.delete()
  })

  it('пользовательские заточки удаляются при полной очистке и не возвращаются', async () => {
    const self = await db.clients.filter(c => c.isSelf).first()
    await db.sharpenings.add({
      clientId: self!.id!,
      knifeBrand: 'Victorinox Fibrox',
      receivedAt: new Date('2026-01-10'),
      status: 'done',
      doneAt: new Date('2026-01-11'),
    })
    expect(await db.sharpenings.count()).toBe(1)

    // Полная очистка (унистолляция)
    await db.clients.clear()
    await db.sharpenings.clear()
    await db.stones.clear()
    await db.steels.clear()
    await db.knives.clear()
    await db.meta.clear()

    await seedDatabaseWith(db)

    // Заточки пользователя не восстанавливаются
    expect(await db.sharpenings.count()).toBe(0)
  })

  it('кастомные камни пользователя удаляются при переустановке', async () => {
    await db.stones.add({ brand: 'Мой Naniwa Pro 400', gritFepa: 400, type: 'ao', isCustom: true })
    const countWithCustom = await db.stones.count()

    await db.clients.clear()
    await db.stones.clear()
    await db.steels.clear()
    await db.knives.clear()
    await db.meta.clear()

    await seedDatabaseWith(db)

    const countAfter = await db.stones.count()
    // Кастомный камень исчез, только seed-данные
    expect(countAfter).toBeLessThan(countWithCustom)
    const custom = await db.stones.filter(s => s.isCustom).count()
    expect(custom).toBe(0)
  })

  it('кастомные клиенты удаляются при переустановке', async () => {
    await db.clients.add({ name: 'Сидоров А.В.', isSelf: false, createdAt: new Date() })
    expect(await db.clients.count()).toBe(2) // «Я» + Сидоров

    await db.clients.clear()
    await db.sharpenings.clear()
    await db.stones.clear()
    await db.steels.clear()
    await db.knives.clear()
    await db.meta.clear()

    await seedDatabaseWith(db)

    // После переустановки только «Я»
    expect(await db.clients.count()).toBe(1)
    const self = await db.clients.filter(c => c.isSelf).first()
    expect(self?.name).toBe('Я')
  })
})
