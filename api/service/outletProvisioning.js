'use strict'

// Shared outlet builder for tenant provisioning (first outlet) and CON-5
// (additional outlets): openingHours, vertical settings and optional owner PIN.

const db = require('../../db/models')
const { normalizeLaundrySettings } = require('./laundryPricing')

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
const LAUNDRY_MODEL_MAP = { pickup: 'full', onsite: 'self' }

const buildOpeningHours = (openTime, closeTime) =>
  DAYS.map((day) => ({
    day,
    open: openTime,
    close: closeTime,
    isOpen: true,
    is24Hours: false
  }))

const buildOutletSettings = ({ businessType, outlet, pinHash = null }) => {
  let laundrySettings = null
  let salonSettings = null
  if (businessType === 'laundry') {
    const serviceModel = LAUNDRY_MODEL_MAP[outlet.laundry.serviceModel] || outlet.laundry.serviceModel
    laundrySettings = normalizeLaundrySettings({ serviceModel })
    if (pinHash) laundrySettings.ownerPinHash = pinHash
  }
  if (businessType === 'salon') {
    salonSettings = { salonProfile: outlet.salon.salonProfile }
    if (pinHash) salonSettings.ownerPinHash = pinHash
  }
  return { laundrySettings, salonSettings }
}

async function createOutletForTenant({
  tenantId,
  businessType,
  outlet,
  city = null,
  phone = null,
  pinHash = null,
  transaction
}) {
  const [{ id: rawStoreId }] = await db.sequelize.query(
    "SELECT nextval('location_id_seq') AS id",
    { type: db.Sequelize.QueryTypes.SELECT, transaction }
  )
  const storeId = Number(rawStoreId)
  const { laundrySettings, salonSettings } = buildOutletSettings({ businessType, outlet, pinHash })
  return db.location.create(
    {
      id: storeId,
      store: storeId,
      tenantId,
      name: outlet.name,
      address: outlet.address ?? null,
      city,
      phoneNumber: phone,
      businessType,
      timezone: outlet.timezone,
      openingHours: buildOpeningHours(outlet.openTime, outlet.closeTime),
      status: 'active',
      laundrySettings,
      salonSettings
    },
    { transaction }
  )
}

module.exports = { DAYS, LAUNDRY_MODEL_MAP, buildOpeningHours, buildOutletSettings, createOutletForTenant }
