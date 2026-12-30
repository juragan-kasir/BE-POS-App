'use strict'
const { Op } = require('sequelize')
const db = require('../../db/models')
const { getStoreLocalDate } = require('../../utils/businessDate')
const { resolveStoreTimezone } = require('../../utils/storeTimezone')
const { activeEntry: openingEntry } = require('./openingBalanceService')
const { checkDay } = require('./ownerMoneyService')
const { PLACES, accountsFor, fail, formKey, lockRow, oneOf, post, rowId, saveOnce, text, undo, wholeAmount } = require('./wealthBooks')

// BR-FIN-016, BR-FIN-019: equipment, vehicles, furniture. Buying one moves
// money into Fixed Assets (1300); every month that passes, an equal part
// becomes Depreciation (6400) through Accumulated Depreciation (1390).
const PRICE = '1300'
const WORN = '1390'
const WEAR = '6400'
const GAIN = '4900'
const LOSS = '6500'
const PAID_FROM = { ...PLACES, owner: '3000', opening: null }
const MAX_MONTHS = 240
// An entry is unique per (store, sourceType, referenceId): one asset owns a
// block of numbers, one per month, or one per sale that was undone and redone.
const BLOCK = 1000
const MONTHS_PER_COMMIT = 24

const blockOf = (id) => ({ [Op.between]: [id * BLOCK, id * BLOCK + BLOCK - 1] })

/** The same day `n` months later, or the last day of a shorter month. */
const addMonths = (date, n) => {
  const [y, m, d] = date.split('-').map(Number)
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate()
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10)
}

const monthsPassed = (asset, day) => {
  let n = asset.monthsBooked
  while (n < (asset.lifeMonths || 0) && addMonths(asset.date, n + 1) <= day) n += 1
  return n
}

/** Written off after `months`; the last month takes what rounding left over. */
const wornAfter = (asset, months) =>
  asset.lifeMonths ? Math.round((Number(asset.price) * months) / asset.lifeMonths) : 0

const todayAt = async (store) => getStoreLocalDate(await resolveStoreTimezone(store))

const bookAsset = async (asset, day) => {
  if (monthsPassed(asset, day) === asset.monthsBooked) return
  const { store, id } = asset
  const accounts = await accountsFor(store, [WORN, WEAR], asset.createdBy)
  let done = false
  while (!done) {
    done = await db.sequelize.transaction(async (transaction) => {
      const row = await db.fixed_asset.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE })
      if (row.status !== 'active') return true
      const target = monthsPassed(row, day)
      const until = Math.min(target, row.monthsBooked + MONTHS_PER_COMMIT)
      for (let month = row.monthsBooked + 1; month <= until; month += 1) {
        const amount = wornAfter(row, month) - wornAfter(row, month - 1)
        await post({
          store,
          accounts,
          date: addMonths(row.date, month),
          description: `Penyusutan ${row.name} (${month}/${row.lifeMonths})`,
          sourceType: 'asset_depreciation',
          referenceId: id * BLOCK + month,
          sides: [[WEAR, amount], [WORN, -amount]],
          userId: row.createdBy,
          transaction
        })
      }
      await row.update({ monthsBooked: until }, { transaction })
      return until === target
    })
  }
}

/**
 * Books every month that has passed. Called before the books are read, so they
 * are complete for whoever looks, without a scheduler (UAT has none).
 * `stores`: outlet ids, or null for all of them.
 */
const bookDepreciation = async (stores) => {
  const due = await db.fixed_asset.findAll({
    where: {
      ...(stores && { store: stores }),
      status: 'active',
      monthsBooked: { [Op.lt]: db.sequelize.col('lifeMonths') }
    },
    order: [['id', 'ASC']]
  })
  const today = new Map()
  for (const asset of due) {
    if (!today.has(asset.store)) today.set(asset.store, await todayAt(asset.store))
    await bookAsset(asset, today.get(asset.store))
  }
}

const read = (body) => {
  const life = body.lifeMonths
  const lifeMonths = life === null || life === undefined || life === '' ? null : wholeAmount(life, 'lifeMonths')
  if (lifeMonths > MAX_MONTHS) {
    throw fail(400, 'INVALID_LIFE', `lifeMonths can be at most ${MAX_MONTHS}`, 'lifeMonths')
  }
  return {
    name: text(body.name, 'name', { max: 100, required: true }),
    date: body.date,
    price: wholeAmount(body.price, 'price'),
    lifeMonths,
    paidFrom: oneOf(body.paidFrom, Object.keys(PAID_FROM), 'paidFrom'),
    notes: text(body.notes, 'notes') || null,
    idempotencyKey: formKey(body.idempotencyKey)
  }
}

// The opening balance already holds the value of these assets: nothing to book
// but the wear, and together they cannot be worth more than what it says.
const checkOpening = async ({ store, asset, transaction }) => {
  const opening = await openingEntry(store, transaction)
  const line = opening?.lines.find((l) => l.accountData?.code === PRICE)
  const inOpening = Number(line?.debit) || 0
  if (!inOpening) {
    throw fail(409, 'NOT_IN_OPENING_BALANCE', 'The opening balance has no fixed assets', 'paidFrom')
  }
  if (asset.date !== opening.date) {
    throw fail(400, 'OPENING_DATE', `Use the day of the opening balance, ${opening.date}`, 'date')
  }
  const listed = Number(
    await db.fixed_asset.sum('price', {
      where: { store, paidFrom: 'opening', status: { [Op.ne]: 'cancelled' } },
      transaction
    })
  ) || 0
  if (listed + asset.price > inOpening) {
    throw fail(422, 'MORE_THAN_OPENING_BALANCE', `The opening balance has ${inOpening - listed} left for assets`, 'price')
  }
}

const create = async ({ store, body, userId }) => {
  const asset = read(body)
  await checkDay(store, { date: asset.date })
  const from = PAID_FROM[asset.paidFrom]
  const accounts = from ? await accountsFor(store, [PRICE, from], userId) : null
  const saved = await saveOnce({
    model: 'fixed_asset',
    store,
    values: asset,
    write: async (transaction) => {
      if (!from) {
        // Two assets at once must not both use the same rest.
        await db.sequelize.query('SELECT id FROM location WHERE id = :store FOR NO KEY UPDATE', {
          replacements: { store },
          transaction
        })
        await checkOpening({ store, asset, transaction })
      }
      const row = await db.fixed_asset.create({ ...asset, store, createdBy: userId }, { transaction })
      if (from) {
        await post({
          store,
          accounts,
          date: asset.date,
          description: `Beli aset ${asset.name}`,
          sourceType: 'asset_purchase',
          referenceId: row.id,
          sides: [[PRICE, asset.price], [from, -asset.price]],
          userId,
          transaction
        })
      }
      return row
    }
  })
  await bookDepreciation([store])
  return saved
}

/** Sold, or thrown away when nothing was received for it. */
const dispose = async ({ store, id, body, userId }) => {
  const { date } = body
  await checkDay(store, { date })
  const proceeds = wholeAmount(body.proceeds, 'proceeds', { min: 0 })
  const proceedsTo = proceeds ? oneOf(body.proceedsTo, Object.keys(PLACES), 'proceedsTo') : null
  const known = await db.fixed_asset.findOne({ where: { id: rowId(id), store, status: 'active' } })
  if (known) await bookAsset(known, date)
  const codes = [PRICE, WORN, GAIN, LOSS, ...Object.values(PLACES)]
  const accounts = await accountsFor(store, codes, userId)

  return db.sequelize.transaction(async (transaction) => {
    const asset = await lockRow('fixed_asset', { id, store }, transaction)
    if (asset.status !== 'active') throw fail(409, 'ALREADY_DISPOSED', 'This asset is already gone')
    const lastDay = addMonths(asset.date, asset.monthsBooked)
    if (date < lastDay) {
      throw fail(400, 'BEFORE_DEPRECIATION', `This asset is already booked up to ${lastDay}`, 'date')
    }
    const price = Number(asset.price)
    const worn = wornAfter(asset, asset.monthsBooked)
    const gain = proceeds - (price - worn)
    const nth = await db.journal_entry.count({
      where: { store, sourceType: 'asset_disposal', referenceId: blockOf(asset.id) },
      paranoid: false,
      transaction
    })
    await post({
      store,
      accounts,
      date,
      description: `${proceeds ? 'Jual' : 'Lepas'} aset ${asset.name}`,
      sourceType: 'asset_disposal',
      referenceId: asset.id * BLOCK + nth,
      sides: [
        ...(proceeds ? [[PLACES[proceedsTo], proceeds]] : []),
        [WORN, worn],
        [LOSS, Math.max(-gain, 0)],
        [PRICE, -price],
        [GAIN, -Math.max(gain, 0)]
      ],
      userId,
      transaction
    })
    return asset.update({ status: 'disposed', disposedDate: date, proceeds, proceedsTo }, { transaction })
  })
}

/** Undoes the last step: the sale when it was sold, else the asset itself. */
const cancel = async ({ store, id, userId }) => {
  const row = await db.sequelize.transaction(async (transaction) => {
    const asset = await lockRow('fixed_asset', { id, store }, transaction)
    const sold = asset.status === 'disposed'
    const own = [
      { sourceType: 'asset_purchase', referenceId: asset.id },
      { sourceType: 'asset_depreciation', referenceId: blockOf(asset.id) }
    ]
    await undo({
      store,
      where: sold ? { sourceType: 'asset_disposal', referenceId: blockOf(asset.id) } : { [Op.or]: own },
      sourceType: 'asset_reversal',
      userId,
      transaction
    })
    return asset.update(
      sold ? { status: 'active', disposedDate: null, proceeds: null, proceedsTo: null } : { status: 'cancelled' },
      { transaction }
    )
  })
  if (row.status === 'active') await bookDepreciation([store])
  return row
}

const shape = (asset) => {
  const price = Number(asset.price)
  const worn = wornAfter(asset, asset.monthsBooked)
  return {
    id: asset.id,
    name: asset.name,
    date: asset.date,
    price,
    lifeMonths: asset.lifeMonths,
    monthsBooked: asset.monthsBooked,
    monthly: wornAfter(asset, 1),
    worn,
    value: asset.status === 'active' ? price - worn : 0,
    paidFrom: asset.paidFrom,
    status: asset.status,
    disposedDate: asset.disposedDate,
    proceeds: asset.proceeds === null ? null : Number(asset.proceeds),
    proceedsTo: asset.proceedsTo,
    notes: asset.notes || ''
  }
}

const list = async (store) => {
  const rows = await db.fixed_asset.findAll({
    where: { store, status: { [Op.ne]: 'cancelled' } },
    order: [['date', 'DESC'], ['id', 'DESC']]
  })
  return rows.map(shape)
}

module.exports = { addMonths, bookDepreciation, cancel, create, dispose, list, shape }
