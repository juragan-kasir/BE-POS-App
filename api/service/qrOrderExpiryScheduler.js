'use strict'
const db = require('../../db/models')
const { tryAcquireSchedulerLock } = require('../../utils/schedulerLock')
const { ACTOR_TYPES } = require('../../utils/auditLog')
const { expireStaleQrOrders, qrPendingExpiryMinutes } = require('./qrOrderExpiry')

// G-07 (DR-09, L-04): an abandoned unpaid QR order must release its table
// within minutes of QR_PENDING_EXPIRY_MINUTES, not whenever an external cron
// happens to fire. The other jobs (outbox, backup, expenses, swaps, AP
// reminders) already run in-process on a long-lived host; QR expiry only had
// the cron endpoint and the lazy sweep when a table is scanned. On serverless
// (VERCEL) this never starts; /internal/qr-orders/expire stays the trigger.

const MAX_ORDERS_PER_TICK = 200

let timer = null
let running = false

// One sweep: no-op while expiry is off, otherwise expires up to one bounded
// batch under the cross-process lease. Returns what it did, for logs/tests.
async function runQrOrderExpiryTick({ intervalMs = 60000, now = new Date() } = {}) {
  const minutes = qrPendingExpiryMinutes()
  if (!minutes) return { enabled: false, expired: 0 }
  // The lease is reclaimable only once expired, so it stays just under the
  // interval: a longer lease would make every other tick lose to itself and
  // halve the cadence. Overlap is harmless: expireOne re-checks each order
  // under its row lock.
  const gotLock = await tryAcquireSchedulerLock(db, 'qr-order-expiry', Math.round(intervalMs * 0.9))
  if (!gotLock) return { enabled: true, locked: false, expired: 0 }
  const expired = await expireStaleQrOrders({
    now,
    actorType: ACTOR_TYPES.JOB,
    limit: MAX_ORDERS_PER_TICK
  })
  return { enabled: true, locked: true, expired: expired.length, orders: expired.map((o) => o.id) }
}

const startQrOrderExpiryScheduler = (intervalMs = 60000) => {
  if (timer) return
  if (!qrPendingExpiryMinutes()) {
    // Say it once at boot: an unset value silently disables DR-09.
    console.warn('QR order expiry is OFF: QR_PENDING_EXPIRY_MINUTES is not a positive whole number')
  }
  timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      const result = await runQrOrderExpiryTick({ intervalMs })
      if (result.expired > 0) {
        console.log(`QR order expiry: expired ${result.expired} unpaid QR order(s)`)
      }
    } catch (err) {
      console.error('QR order expiry scheduler tick error:', err)
    } finally {
      running = false
    }
  }, intervalMs)
  if (timer.unref) timer.unref()
  console.log(`QR order expiry scheduler started (every ${intervalMs}ms)`)
}

const stopQrOrderExpiryScheduler = () => {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

module.exports = {
  MAX_ORDERS_PER_TICK,
  runQrOrderExpiryTick,
  startQrOrderExpiryScheduler,
  stopQrOrderExpiryScheduler
}
