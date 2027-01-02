'use strict'

// QA FIND009 (2027-01-01): an owner could be saved with a WhatsApp number that
// is too short, and the password message then goes nowhere.
const {
  provisionTenantSchema,
  addOwnerSchema
} = require('../api/validation/platformSchemas')

const owner = { fullName: 'Owner Uji', userName: 'owner.uji' }
const provision = (phone, coPhone) =>
  provisionTenantSchema.safeParse({
    businessType: 'retail',
    tenant: { code: 'toko-uji', name: 'Toko Uji' },
    owner: { ...owner, phone },
    coOwners: [{ fullName: 'Owner Dua', userName: 'owner.dua', phone: coPhone }]
  })
const addOwner = (phone) =>
  addOwnerSchema.safeParse({ ...owner, phone, reason: 'Owner kedua' })
const paths = (result) => result.error.issues.map((i) => i.path.join('.'))

test.each(['0813', '12345', 'bukan nomor', '08123456789012345', '0213'])(
  '%s is refused for every owner',
  (phone) => {
    expect(paths(provision(phone, phone))).toEqual([
      'owner.phone',
      'coOwners.0.phone'
    ])
    const added = addOwner(phone)
    expect(paths(added)).toEqual(['phone'])
    expect(added.error.issues[0].message).toMatch(/081234567890/)
  }
)

test.each(['081234567890', '0812-3456-7890', '+62 812 3456 7890'])(
  '%s is accepted and kept as typed',
  (phone) => {
    expect(provision(phone, phone).data.owner.phone).toBe(phone)
    expect(addOwner(phone).data.phone).toBe(phone)
  }
)

test.each(['', null, undefined])('%p: the number stays optional', (phone) => {
  expect(provision(phone, phone).success).toBe(true)
  expect(addOwner(phone).success).toBe(true)
})
