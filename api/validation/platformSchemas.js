'use strict'

const { z } = require('zod')
const { whatsapp } = require('../service/platformSettings')
const { PLANS, unknownModuleKeys } = require('../../utils/moduleCatalog')
const {
  REASON_MESSAGE,
  looksLikeCredential,
  containsPassword,
  mentionsUserName
} = require('../../utils/auditReason')

// VC-01 G1 — POST /platform/tenants/provision payload.
// Required: businessType, tenant{code,name}, owner{fullName,userName}. An
// outlet{name,timezone,openTime,closeTime} is optional; with one, laundry needs outlet.laundry.serviceModel; salon
// needs outlet.salon.salonProfile. Everything else is optional.
const BUSINESS_TYPES = ['fnb', 'retail', 'laundry', 'salon', 'bakery', 'booking']
const SERVICE_MODELS = ['full', 'self', 'hybrid']
const SALON_PROFILES = ['salon', 'barbershop', 'spa']
// DR-33: the demo periods the Console offers (utils/demoExpiry.js).
const DEMO_DURATION_KEYS = ['5d', '14d', '30d', '60d']

// DR-34: per-module overrides { "<module key>": true|false }. Keys are checked
// against the catalogue of the tenant's businessType, which only the caller
// knows (moduleOverrideIssues).
const moduleOverridesSchema = z.record(z.string(), z.boolean())
const moduleOverrideIssues = (businessType, overrides, basePath) =>
  unknownModuleKeys(businessType, overrides).map((key) => ({
    path: [...basePath, key],
    message: `unknown module "${key}" for ${businessType}`
  }))

const provisionOutletSchema = z.object({
  name: z.string().trim().min(1).max(150),
  address: z.string().trim().max(255).nullable().optional(),
  timezone: z.string().trim().min(1).max(50),
  openTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'openTime must be HH:mm'),
  closeTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'closeTime must be HH:mm'),
  laundry: z
    .object({
      serviceModel: z.enum([...SERVICE_MODELS, 'pickup', 'onsite'])
    })
    .optional(),
  salon: z
    .object({
      salonProfile: z.enum(SALON_PROFILES)
    })
    .optional()
})

// BR-PLT-013: 1 primary owner + 4 extra owners.
const MAX_CO_OWNERS = 4

const ownerUserNameSchema = z
  .string()
  .trim()
  .min(3)
  .max(50)
  .regex(/^[a-zA-Z0-9._-]+$/, 'userName may contain letters, digits, dot, underscore or dash')

// The credentials go to this number. Same rule as the contact number in the
// platform settings, but kept as typed. Empty is stored as null.
const ownerPhoneSchema = z
  .string()
  .trim()
  .max(30)
  .refine(
    (value) => value === '' || whatsapp.safeParse(value).success,
    'Nomor WhatsApp tidak valid, contoh 081234567890'
  )
  .nullable()
  .optional()

// Same fields as addOwnerSchema: empty phone/email are accepted, stored as null.
const coOwnerSchema = z.object({
  fullName: z.string().trim().min(1).max(100),
  userName: ownerUserNameSchema,
  phone: ownerPhoneSchema,
  email: z.union([z.string().trim().email().max(100), z.literal('')]).nullable().optional()
})

// Two owners in one request may not share a username or an email.
const duplicateOwnerIssues = (owners) => {
  const issues = []
  for (const field of ['userName', 'email']) {
    const seen = new Set()
    owners.forEach((owner, index) => {
      const value = owner[field] ? owner[field].toLowerCase() : null
      if (!value) return
      if (seen.has(value)) {
        issues.push({ path: ['coOwners', index - 1, field], message: `${field} is used by another owner in this request` })
      }
      seen.add(value)
    })
  }
  return issues
}

const provisionTenantSchema = z
  .object({
    businessType: z.enum(BUSINESS_TYPES),
    tenant: z.object({
      code: z
        .string()
        .trim()
        .min(1)
        .max(50)
        .regex(/^[a-z0-9][a-z0-9-]*$/, 'code must be lowercase letters, digits or dashes'),
      name: z.string().trim().min(1).max(150),
      city: z.string().trim().max(100).nullable().optional(),
      phone: z.string().trim().max(30).nullable().optional(),
      isDemo: z.boolean().optional(),
      demoDuration: z.enum(DEMO_DURATION_KEYS).optional(),
      plan: z.enum(PLANS).optional(),
      moduleOverrides: moduleOverridesSchema.optional()
    }),
    // Optional: a tenant can be registered alone; its owner adds the outlets.
    outlet: provisionOutletSchema.optional(),
    owner: z.object({
      fullName: z.string().trim().min(1).max(100),
      userName: ownerUserNameSchema,
      phone: ownerPhoneSchema,
      email: z.string().trim().email().max(100).nullable().optional(),
      withOwnerPin: z.boolean().optional()
    }),
    coOwners: z.array(coOwnerSchema).max(MAX_CO_OWNERS).optional()
  })
  .superRefine((value, ctx) => {
    for (const issue of duplicateOwnerIssues([value.owner, ...(value.coOwners ?? [])])) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, ...issue })
    }
    if (value.businessType === 'laundry' && value.outlet && !value.outlet.laundry) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['outlet', 'laundry'], message: 'laundry.serviceModel is required for laundry' })
    }
    if (value.tenant.demoDuration && value.tenant.isDemo !== true) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['tenant', 'demoDuration'], message: 'demoDuration needs isDemo: true' })
    }
    for (const issue of moduleOverrideIssues(value.businessType, value.tenant.moduleOverrides, ['tenant', 'moduleOverrides'])) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, ...issue })
    }
    if (value.owner.withOwnerPin && !value.outlet) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['owner', 'withOwnerPin'], message: 'an owner PIN belongs to an outlet' })
    }
    if (value.businessType === 'salon' && value.outlet && !value.outlet.salon) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['outlet', 'salon'], message: 'salon.salonProfile is required for salon' })
    }
  })

// DR-33 — POST /platform/tenants/:id/demo: a new period from now, or null to
// end the demo (the tenant becomes a normal one).
const demoSettingSchema = z.object({ duration: z.enum(DEMO_DURATION_KEYS).nullable() }).strict()

// VC-01 G5/G6: every platform write that changes access or credentials
// carries a reason, stored in the audit row (never a credential).
const platformReasonSchema = z.object({ reason: z.string().trim().min(5).max(500) })
// Password, PIN and new-owner actions also refuse a reason that looks like a
// credential (utils/auditReason.js).
const credentialReason = z
  .string()
  .trim()
  .min(5)
  .max(500)
  .refine((reason) => !looksLikeCredential(reason), REASON_MESSAGE)
const credentialReasonSchema = z.object({ reason: credentialReason })

// CON-9B: the password the owner dictates. No message carries the value.
const setOwnerPasswordSchema = credentialReasonSchema
  .extend({
    password: z.string().min(8, 'Password minimal 8 karakter').max(120, 'Password maksimal 120 karakter')
  })
  .refine((data) => !containsPassword(data.reason, data.password), {
    message: REASON_MESSAGE,
    path: ['reason']
  })

// CON-4: PATCH /platform/tenants/:id — edit name, city, phone (main outlet).
// At least one of the three must be present; every edit carries a reason.
const updateTenantSchema = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    city: z.string().trim().max(100).nullable().optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    reason: z.string().trim().min(5).max(500)
  })
  .refine((data) => data.name !== undefined || data.city !== undefined || data.phone !== undefined, {
    message: 'At least one of name, city or phone is required',
    path: ['name']
  })

// CON-5: POST /platform/tenants/:id/outlets — provisioning outlet shape +
// mandatory reason. Vertical settings requirements are checked against the
// tenant's businessType in the controller.
const createOutletSchema = provisionOutletSchema.extend({
  reason: z.string().trim().min(5).max(500)
})

// CON-6: POST /platform/tenants/:id/owners — same owner fields as
// provisioning (without withOwnerPin) + mandatory reason. Empty phone/email
// from the Console form are accepted and stored as null.
const addOwnerSchema = coOwnerSchema
  .extend({ reason: credentialReason })
  .refine((data) => !mentionsUserName(data.reason, data.userName), {
    message: REASON_MESSAGE,
    path: ['reason']
  })

// CON-7: POST /platform/tenants/:id/owner/reset-pin — outlet + mandatory
// reason. Console sends outletId as a string (contract Id), so coerce it.
const resetPinSchema = z.object({
  outletId: z.coerce.number().int().positive(),
  reason: credentialReason
})

// ENT-1: PUT /platform/tenants/:id/modules — the full new setting (not a
// patch). plan null = every module, as for tenants from before DR-34.
const tenantModulesSchema = z.object({
  plan: z.enum(PLANS).nullable(),
  overrides: moduleOverridesSchema,
  reason: z.string().trim().min(5).max(500)
})

module.exports = {
  tenantModulesSchema,
  moduleOverrideIssues,
  provisionTenantSchema,
  provisionOutletSchema,
  createOutletSchema,
  addOwnerSchema,
  resetPinSchema,
  demoSettingSchema,
  platformReasonSchema,
  credentialReasonSchema,
  setOwnerPasswordSchema,
  updateTenantSchema,
  BUSINESS_TYPES,
  SERVICE_MODELS,
  SALON_PROFILES,
  DEMO_DURATION_KEYS
}
