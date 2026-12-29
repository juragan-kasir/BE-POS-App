const s = require('../api/validation/schemas')
const { isBadReference } = require('../utils/badReference')

// Wrong input the server used to save. Found by the Playwright form catalog
// (POS-APP qa/e2e aturan-formulir, 2026-12-29).
const day = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10)
const promo = { store: 1, name: 'P', type: 'manual', discountType: 'percentage', discountValue: 10, startDate: day(0), endDate: day(1) }
const product = { nameProduct: 'A', price: 1000, costPrice: 500 }
const po = { store: 1, items: [{ ingredient: 1, quantity: 1, price: 1 }] }
const tier = { name: 'Gold', minPoints: 100, maxPoints: 500, discountPercent: 5 }
const template = { name: 'Pagi', startTime: '08:00', endTime: '16:00' }

const cases = [
  ['name of spaces only', 'createIngredientSchema', { name: 'Gula' }, { name: '   ' }],
  ['name of spaces only', 'createMemberSchema', { nameMember: 'Ani' }, { nameMember: '  ' }],
  ['name of spaces only', 'createTableSchema', { name: 'M1' }, { name: ' ' }],
  ['name of spaces only', 'createLocationSchema', { name: 'Pusat', category: 'Branch' }, { name: ' ' }],
  ['name of spaces only', 'createPositionSchema', { name: 'Koki' }, { name: '  ' }],
  // 0 kg was billed as the 3 kg minimum.
  ['laundry of 0 kg', 'laundryQuoteSchema', { items: [{ product: 1, quantity: 0.5 }] }, { items: [{ product: 1, quantity: 0 }] }],
  ['units per pack 0', 'createIngredientSchema', { name: 'Gula', conversionFactor: 1000 }, { conversionFactor: 0 }],
  ['units per pack negative', 'updateIngredientSchema', { conversionFactor: '0.5' }, { conversionFactor: -10 }],
  ['price with a fraction', 'createProductSchema', product, { price: 1000.5 }],
  ['order quantity 0', 'createPurchaseOrderSchema', po, { items: [{ ingredient: 1, quantity: 0, price: 1 }] }],
  ['requested quantity 0', 'createGoodsRequestSchema', { items: [{ ingredient: 1, qty: 1 }] }, { items: [{ ingredient: 1, qty: 0 }] }],
  ['discount above 100%', 'createDiscountSchema', { name: 'D', type: 'percent', value: 100 }, { value: 101 }],
  ['discount above 100% on edit', 'updateDiscountSchema', { type: 'percent', value: 100 }, { value: 101 }],
  ['discount ends before it starts', 'createDiscountSchema', { name: 'D', startDate: day(0), endDate: day(0) }, { endDate: day(-1) }],
  ['promo above 100%', 'createPromoCampaignSchema', promo, { discountValue: 120 }],
  ['promo reward above 100%', 'createPromoCampaignSchema', { ...promo, rewards: [{ rewardType: 'discount_percentage', rewardValue: 100 }] }, { rewards: [{ rewardType: 'discount_percentage', rewardValue: 101 }] }],
  ['promo ends before it starts', 'createPromoCampaignSchema', promo, { endDate: day(-1) }],
  ['negative tax', 'createTaxConfigSchema', { name: 'PPN', rate: 0 }, { rate: -1 }],
  ['tax above 100%', 'createTaxConfigSchema', { name: 'PPN', rate: '100' }, { rate: 101 }],
  ['tax 7.5% (would be stored as 8)', 'updateTaxConfigSchema', { rate: 7 }, { rate: 7.5 }],
  ['tier discount above 100%', 'createMemberTierSchema', tier, { discountPercent: 150 }],
  ['tier discount negative', 'createMemberTierSchema', tier, { discountPercent: -1 }],
  ['tier points negative', 'createMemberTierSchema', tier, { minPoints: -1 }],
  ['tier maximum below minimum', 'createMemberTierSchema', tier, { maxPoints: 50 }],
  ['clock 99:99', 'createShiftTemplateSchema', template, { startTime: '99:99' }],
  ['table with 0 seats', 'createTableSchema', { name: 'M1', capacity: 1 }, { capacity: 0 }],
  ['reservation for 0 guests', 'createReservationSchema', { store: 1, customerName: 'Ani', reservationDate: day(1), startTime: '10:00', guestCount: 1 }, { guestCount: 0 }],
  ['unknown payment type', 'createTypePaymentSchema', { name: 'QRIS', type: 'e-wallet' }, { type: 'kerang' }],
  ['expense with a fraction', 'createExpenseSchema', { amount: 100 }, { amount: 100.5 }]
]
test.each(cases)('%s is refused (%s)', (_label, name, good, wrong) => {
  expect(s[name].safeParse(good).success).toBe(true)
  expect(s[name].safeParse({ ...good, ...wrong }).success).toBe(false)
})

test('fields between two rules may still be sent alone on an edit', () => {
  expect(s.updateDiscountSchema.parse({ value: 5000 })).toEqual({ value: 5000 })
  expect(s.updateMemberTierSchema.parse({ minPoints: 900 })).toEqual({ minPoints: 900 })
  expect(s.updatePromoCampaignSchema.parse({ endDate: day(-5) })).toEqual({ endDate: day(-5) })
})
test('empty and optional values keep working', () => {
  expect(s.createDiscountSchema.parse({ name: 'D', type: 'nominal', value: 5000 }).value).toBe(5000)
  expect(s.createMemberTierSchema.parse({ name: 'Silver', minPoints: '', maxPoints: null }).minPoints).toBe(0)
  expect(s.createDiscountSchema.safeParse({ name: 'D', startDate: '', endDate: '' }).success).toBe(true)
})
test('only a missing reference counts as one', () => {
  expect(isBadReference({ name: 'SequelizeForeignKeyConstraintError' })).toBe(true)
  expect(isBadReference(new Error('boom'))).toBe(false)
})

test('a product name of spaces only counts as empty (the controller refuses an empty name)', () => {
  expect(s.createProductSchema.parse({ ...product, nameProduct: '   ' }).nameProduct).toBe('')
})
