process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const { notificationTypes } = require('../utils/createNotification')

// QA E-37 (part 1) / RV5-3 — cashier notifications must read Indonesian.
// Every entry of notificationTypes is rendered through this module, so the
// only reliable guard is to call every title/description with sample params
// and assert none of the old English phrases survive.

const FORBIDDEN = ['has been', 'New ', 'Added', 'Updated', 'Deleted', 'Alert']
const SAMPLE_PARAMS = ['Contoh', 50000, '2026-12-14']

const renderEntry = (config) =>
  typeof config.description === 'function'
    ? config.description(...SAMPLE_PARAMS)
    : String(config.description)

describe('RV5-3 notification text (E-37 part 1)', () => {
  it('exposes the notification types', () => {
    expect(Object.keys(notificationTypes).length).toBeGreaterThan(0)
  })

  it('every notification type title + description contains no English phrases', () => {
    const offenders = []

    for (const [type, config] of Object.entries(notificationTypes)) {
      const haystack = `${config.title} ${renderEntry(config)}`
      for (const phrase of FORBIDDEN) {
        if (haystack.includes(phrase)) {
          offenders.push(`${type}: "${phrase}" -> "${haystack}"`)
        }
      }
    }

    expect(offenders).toEqual([])
  })

  it('payment_received shows a formatted Rupiah amount, not the raw number', () => {
    const description = notificationTypes.payment_received.description(
      'ORD-001',
      50000
    )

    expect(description).toContain('Rp 50.000')
    expect(description).not.toContain('50000')
  })
})
