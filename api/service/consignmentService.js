'use strict'

const crypto = require('crypto')
const db = require('../../db/models')
const { adjustProductStock } = require('./stockMutationService')
const { applyStoreInventoryModes } = require('./recipeModeService')
const { enqueueAccountingJob } = require('./accountingOutboxService')

// "Titip Jual": a neighbour leaves 50 gorengan in the morning at Rp1.500
// each and is paid at night for what is gone.
//
// Receiving puts the pieces in stock at that price, with no money moving, so
// every sale already carries the right cost. Settling counts what is left:
//
//   to pay = (received − left) × price
//
// Pieces that are gone but were never rung up are still paid for; their
// value is booked as a loss, otherwise the profit would look too high.
//
// A consigned product holds consigned pieces only (one open consignment at a
// time, starting from an empty stock). That is what makes "sold" countable.

class ConsignmentError extends Error {
  constructor(statusCode, code, message, extra = {}) {
    super(message)
    this.statusCode = statusCode
    this.code = code
    this.extra = extra
  }
}
const fail = (statusCode, code, message, extra) => {
  throw new ConsignmentError(statusCode, code, message, extra)
}

const makeNumber = (date) =>
  `TTP-${date.replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`

// The outlet's own count; a product never stocked here falls back to the
// aggregate, the same baseline adjustProductStock starts from.
const outletStock = async (product, store, transaction) => {
  const row = await db.product_store_stock.findOne({
    where: { product: product.id, store },
    transaction,
    lock: transaction?.LOCK.UPDATE
  })
  return Number(row ? row.stock : product.stock) || 0
}

const lockProducts = (ids, transaction) =>
  db.product.findAll({ where: { id: ids }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE })

const lockOpen = async (where, transaction) => {
  const header = await db.consignment.findOne({ where, transaction, lock: transaction.LOCK.UPDATE })
  if (!header) fail(404, 'CONSIGNMENT_NOT_FOUND', 'Titipan tidak ditemukan')
  if (header.status !== 'open') fail(409, 'CONSIGNMENT_CLOSED', 'Titipan ini sudah ditutup')
  const items = await db.consignment_item.findAll({
    where: { consignmentId: header.id },
    order: [['productId', 'ASC']],
    transaction
  })
  const products = await lockProducts(items.map((i) => i.productId), transaction)
  return { header, items, productById: new Map(products.map((p) => [p.id, p])) }
}

/** @returns {Promise<{ id: number, replayed: boolean }>} */
async function receiveConsignment({ store, date, input, userId }) {
  const { consignorName, items, notes, idempotencyKey } = input
  const replay = async (transaction) =>
    idempotencyKey ? db.consignment.findOne({ where: { store, idempotencyKey }, transaction }) : null
  const existing = await replay()
  if (existing) return { id: existing.id, replayed: true }

  try {
    return await db.sequelize.transaction(async (transaction) => {
      const ids = items.map((i) => i.productId)
      const sold = await db.product_store.count({ where: { product: ids, store }, transaction })
      if (sold !== ids.length) fail(404, 'PRODUCT_NOT_FOUND', 'Produk tidak ditemukan di outlet ini')
      const products = await lockProducts(ids, transaction)
      // A double click waited for the lock and now finds the first one saved.
      const saved = await replay(transaction)
      if (saved) return { id: saved.id, replayed: true }
      const byId = new Map(products.map((p) => [p.id, p]))
      const modes = await db.product.findAll({ where: { id: ids }, attributes: ['id', 'inventoryMode'], transaction })
      await applyStoreInventoryModes(modes, store, transaction)
      for (const mode of modes) {
        if ((mode.inventoryMode || 'stocked') !== 'stocked') {
          const name = byId.get(mode.id).nameProduct
          fail(409, 'PRODUCT_NOT_STOCKED', `"${name}" memakai resep atau item persediaan. Pilih produk dengan stok produk jadi`)
        }
      }
      for (const product of products) {
        if ((await outletStock(product, store, transaction)) !== 0) {
          fail(409, 'PRODUCT_HAS_STOCK', `Stok "${product.nameProduct}" belum kosong. Tutup titipan sebelumnya atau nolkan stoknya dulu`, { productId: product.id })
        }
      }

      const header = await db.consignment.create(
        {
          store,
          consignNo: makeNumber(date),
          consignorName,
          receivedDate: date,
          notes: notes || null,
          idempotencyKey: idempotencyKey || null,
          createdBy: userId
        },
        { transaction }
      )
      await db.consignment_item.bulkCreate(
        items.map((i) => ({
          consignmentId: header.id,
          productId: i.productId,
          productName: byId.get(i.productId).nameProduct,
          qtyIn: i.qty,
          unitCost: i.unitCost
        })),
        { transaction }
      )
      for (const item of [...items].sort((a, b) => a.productId - b.productId)) {
        await adjustProductStock({
          productId: item.productId,
          store,
          deltaQty: item.qty,
          referenceType: 'adjustment',
          referenceId: header.id,
          notes: `Titipan ${consignorName} (${header.consignNo})`,
          createdBy: userId,
          transaction
        })
        // The cost every sale of this product snapshots from now on.
        await db.product.update({ costPrice: item.unitCost }, { where: { id: item.productId }, transaction })
      }
      return { id: header.id, replayed: false }
    })
  } catch (error) {
    if (error.name === 'SequelizeUniqueConstraintError') {
      const saved = await replay()
      if (saved) return { id: saved.id, replayed: true }
    }
    throw error
  }
}

/**
 * Counts what is left, pays the owner of the goods and closes the
 * consignment. With `keepLeftovers` the unsold pieces stay as a new open
 * consignment; otherwise they are handed back.
 */
async function settleConsignment({ where, input, date, userId }) {
  const { paymentMethod, keepLeftovers } = input
  const leftByProduct = new Map(input.items.map((i) => [i.productId, i.qtyLeft]))
  return db.sequelize.transaction(async (transaction) => {
    const { header, items, productById } = await lockOpen(where, transaction)
    const { store, consignorName, consignNo } = header
    if (leftByProduct.size !== items.length || items.some((i) => !leftByProduct.has(i.productId))) {
      fail(400, 'CONSIGNMENT_ITEMS_MISMATCH', 'Isi sisa untuk semua barang titipan')
    }

    let paidAmount = 0
    let lostValue = 0
    const leftovers = []
    for (const item of items) {
      const qtyLeft = leftByProduct.get(item.productId)
      const inSystem = await outletStock(productById.get(item.productId), store, transaction)
      if (qtyLeft > inSystem) {
        fail(409, 'CONSIGNMENT_LEFT_TOO_MANY', `Sisa "${item.productName}" paling banyak ${Math.max(0, inSystem)}, karena ${item.qtyIn - inSystem} sudah terjual di kasir`, { productId: item.productId, max: Math.max(0, inSystem) })
      }
      const qtyMissing = inSystem - qtyLeft
      const value = qtyMissing * item.unitCost
      const move = (deltaQty, notes, wasteValue = null) =>
        adjustProductStock({
          productId: item.productId,
          store,
          deltaQty,
          referenceType: 'adjustment',
          referenceId: header.id,
          notes,
          wasteValue,
          createdBy: userId,
          transaction
        })
      await move(-qtyMissing, `Titipan ${consignorName} tidak tercatat di kasir (${consignNo})`, value)
      if (keepLeftovers) {
        if (qtyLeft > 0) leftovers.push({ ...item.get({ plain: true }), qtyLeft })
      } else {
        await move(-qtyLeft, `Sisa titipan dikembalikan ke ${consignorName} (${consignNo})`)
      }
      await item.update({ qtyLeft, qtyMissing }, { transaction })
      paidAmount += (item.qtyIn - qtyLeft) * item.unitCost
      lostValue += value
    }

    let cashMovementId = null
    if (paidAmount > 0 && paymentMethod === 'drawer') {
      // Locked against a close happening at the same moment.
      const register = await db.cashRegister.findOne({
        where: { store, status: 'open' },
        transaction,
        lock: transaction.LOCK.UPDATE
      })
      if (!register) {
        fail(409, 'CASH_REGISTER_CLOSED', 'Shift kasir belum dibuka, jadi uang laci tidak bisa dipakai. Buka shift atau pilih cara bayar lain')
      }
      const movement = await db.cashMovement.create(
        {
          store,
          cashRegisterId: register.id,
          type: 'cash_out',
          reasonCode: 'petty_cash',
          amount: paidAmount,
          notes: `Bayar titipan ${consignorName} (${consignNo})`,
          status: 'active',
          createdBy: userId,
          approvedBy: userId,
          approvedAt: new Date(),
          idempotencyKey: `consignment:${header.id}`
        },
        { transaction }
      )
      cashMovementId = movement.id
    }

    await header.update(
      {
        status: 'settled',
        paidAmount,
        paymentMethod: paidAmount > 0 ? paymentMethod : null,
        cashMovementId,
        settledAt: new Date(),
        settledBy: userId
      },
      { transaction }
    )

    if (leftovers.length > 0) {
      const next = await db.consignment.create(
        { store, consignNo: makeNumber(date), consignorName, receivedDate: date, carriedFromId: header.id, createdBy: userId },
        { transaction }
      )
      await db.consignment_item.bulkCreate(
        leftovers.map((i) => ({
          consignmentId: next.id,
          productId: i.productId,
          productName: i.productName,
          qtyIn: i.qtyLeft,
          unitCost: i.unitCost
        })),
        { transaction }
      )
    }

    const journalJob =
      paidAmount > 0
        ? await enqueueAccountingJob({
            jobType: 'consignment_journal',
            store,
            referenceType: 'consignment',
            referenceId: header.id,
            payload: {
              store,
              consignmentId: header.id,
              name: `${consignorName} (${consignNo})`,
              paid: paidAmount,
              lost: lostValue,
              method: paymentMethod,
              date,
              createdBy: userId
            },
            transaction
          })
        : null
    return { id: header.id, journalJob }
  })
}

/** Undo of a wrong entry: only while nothing was sold. */
async function cancelConsignment({ where, userId }) {
  return db.sequelize.transaction(async (transaction) => {
    const { header, items, productById } = await lockOpen(where, transaction)
    for (const item of items) {
      if ((await outletStock(productById.get(item.productId), header.store, transaction)) !== item.qtyIn) {
        fail(409, 'CONSIGNMENT_ALREADY_SOLD', `"${item.productName}" sudah ada yang terjual. Tutup titipannya, jangan dibatalkan`)
      }
    }
    for (const item of items) {
      await adjustProductStock({
        productId: item.productId,
        store: header.store,
        deltaQty: -item.qtyIn,
        referenceType: 'adjustment',
        referenceId: header.id,
        notes: `Batal titipan ${header.consignorName} (${header.consignNo})`,
        createdBy: userId,
        transaction
      })
    }
    await header.update({ status: 'cancelled', settledAt: new Date(), settledBy: userId }, { transaction })
    return header
  })
}

module.exports = { ConsignmentError, receiveConsignment, settleConsignment, cancelConsignment, outletStock }
