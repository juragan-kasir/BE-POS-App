'use strict'

// Pure Booking rules (BOOKING-BA BR-BKG-003…012): no database.
const { priceOf, assertRange, slotOf, isOpen, assertTransition } = require('../api/service/bookingRules')

const TZ = 'Asia/Makassar' // UTC+8
const at = (local) => Date.parse(`${local}:00+08:00`)
const weekdays = [1, 2, 3, 4, 5].map((dayOfWeek) => ({ dayOfWeek, startTime: '08:00:00', endTime: '17:00:00', available: true }))
const codeOf = (fn) => {
  try {
    fn()
    return null
  } catch (err) {
    return err.code
  }
}

test('the server computes every total', () => {
  const p = priceOf([{ name: 'A', qty: 2, unitPrice: 150000 }, { name: 'B', qty: 1, unitPrice: 50000 }], 25000, 100000)
  expect(p).toMatchObject({ subtotal: 350000, discount: 25000, total: 325000, depositAmount: 100000 })
  expect(p.lines[0].totalPrice).toBe(300000)
  expect(codeOf(() => priceOf([{ qty: 1, unitPrice: 100 }], 101, 0))).toBe('VALIDATION_FAILED')
  expect(codeOf(() => priceOf([{ qty: 1, unitPrice: 100 }], 0, 101))).toBe('VALIDATION_FAILED')
})

test('a booking ends after it starts and lasts at most 30 days', () => {
  expect(codeOf(() => assertRange(at('2027-01-04T10:00'), at('2027-01-04T10:00')))).toBe('VALIDATION_FAILED')
  expect(codeOf(() => assertRange(at('2027-01-01T10:00'), at('2027-01-31T10:00')))).toBeNull()
  expect(codeOf(() => assertRange(at('2027-01-01T10:00'), at('2027-01-31T10:01')))).toBe('VALIDATION_FAILED')
})

test('the slot includes both buffers', () => {
  const s = slotOf({ bufferBeforeMin: 30, bufferAfterMin: 60 }, at('2027-01-04T10:00'), at('2027-01-04T12:00'))
  expect(s.slotStart.getTime()).toBe(at('2027-01-04T09:30'))
  expect(s.slotEnd.getTime()).toBe(at('2027-01-04T13:00'))
})

describe('availability in outlet time', () => {
  const open = (windows, from, to) => isOpen(windows, at(from), at(to), TZ)

  test('one day must fit one window', () => {
    expect(open(weekdays, '2027-01-04T08:00', '2027-01-04T17:00')).toBe(true) // Monday
    expect(open(weekdays, '2027-01-04T07:59', '2027-01-04T10:00')).toBe(false)
    expect(open(weekdays, '2027-01-04T16:00', '2027-01-04T17:01')).toBe(false)
    expect(open(weekdays, '2027-01-03T10:00', '2027-01-03T11:00')).toBe(false) // Sunday
  })

  test('several days: both ends in a window, every day between open', () => {
    expect(open(weekdays, '2027-01-04T10:00', '2027-01-06T10:00')).toBe(true)
    expect(open(weekdays, '2027-01-08T10:00', '2027-01-11T10:00')).toBe(false) // over the weekend
    expect(open(weekdays, '2027-01-04T10:00', '2027-01-05T20:00')).toBe(false)
  })

  test('23:59 means the end of the day; no windows means always open', () => {
    const allDay = [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, startTime: '00:00', endTime: '23:59', available: true }))
    expect(open(allDay, '2027-01-04T20:00', '2027-01-05T00:00')).toBe(true)
    expect(open(allDay, '2027-01-04T20:00', '2027-01-05T02:00')).toBe(true)
    expect(open([], '2027-01-03T03:00', '2027-01-03T04:00')).toBe(true)
    expect(open([{ ...allDay[0], available: false }], '2027-01-03T03:00', '2027-01-03T04:00')).toBe(false)
  })
})

test('state machine and its money gates', () => {
  const b = (status, paidAmount = 0) => ({ status, paidAmount, depositAmount: 30, total: 100 })
  expect(codeOf(() => assertTransition(b('pending_payment', 29), 'confirmed'))).toBe('DEPOSIT_REQUIRED')
  expect(codeOf(() => assertTransition(b('pending_payment', 30), 'confirmed'))).toBeNull()
  expect(codeOf(() => assertTransition(b('confirmed', 99), 'completed'))).toBe('PAYMENT_REQUIRED')
  expect(codeOf(() => assertTransition(b('in_progress', 100), 'completed'))).toBeNull()
  expect(codeOf(() => assertTransition(b('pending_payment'), 'expired'))).toBe('INVALID_TRANSITION')
  expect(codeOf(() => assertTransition(b('confirmed'), 'rescheduled'))).toBe('INVALID_TRANSITION')
  expect(codeOf(() => assertTransition(b('completed', 100), 'cancelled'))).toBe('INVALID_TRANSITION')
  expect(codeOf(() => assertTransition(b('expired'), 'confirmed'))).toBe('HOLD_EXPIRED')
})
