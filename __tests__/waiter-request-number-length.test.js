process.env.NODE_ENV = 'test'

// Batch B29: waiter_request.requestNumber VARCHAR(20) -> VARCHAR(40).
// WR-<storeId>-<yymmdd>-<seq> overflowed 20 characters once a store id had
// 6 digits; the N-5 customer-create suite hit it on the test DB
// (400 VALUE_TOO_LONG).
const db = require('../db/models')
const migration = require('../db/migrations/20261129000001-waiter-request-number-length')

const width = async () => {
  const [rows] = await db.sequelize.query(
    `SELECT character_maximum_length AS n FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'waiter_request' AND column_name = 'requestNumber'`
  )
  return Number(rows[0].n)
}

afterAll(() => db.sequelize.close())

describe('B29 waiter_request.requestNumber widen', () => {
  test('only ever widens a narrower VARCHAR', () => {
    expect(migration.needsWidening({ dataType: 'character varying', length: 20 })).toBe(true)
    expect(migration.needsWidening({ dataType: 'character varying', length: 40 })).toBe(false)
    expect(migration.needsWidening({ dataType: 'character varying', length: 255 })).toBe(false)
    expect(migration.needsWidening({ dataType: 'text', length: null })).toBe(false)
    expect(migration.needsWidening(null)).toBe(false)
  })

  test('the longest generated number fits (INTEGER store id, 6-digit sequence)', () => {
    const longest = `WR-${2147483647}-261129-${'9'.repeat(6)}`
    expect(longest.length).toBeLessThanOrEqual(migration.LENGTH)
    expect(db.waiter_request.rawAttributes.requestNumber.type.options.length).toBe(migration.LENGTH)
  })

  test('up() leaves the column at 40 and replays as a no-op', async () => {
    await migration.up(db.sequelize.getQueryInterface())
    expect(await width()).toBe(40)
    await migration.up(db.sequelize.getQueryInterface())
    expect(await width()).toBe(40)
  })
})
