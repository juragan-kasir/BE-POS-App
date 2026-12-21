'use strict'

const { z } = require('zod')

// VC-01 G1 — POST /platform/tenants/provision payload.
// Required: businessType, tenant{code,name}, outlet{name,timezone,openTime,closeTime},
// owner{fullName,userName}. Laundry needs outlet.laundry.serviceModel; salon
// needs outlet.salon.salonProfile. Everything else is optional.
const BUSINESS_TYPES = ['fnb', 'retail', 'laundry', 'salon', 'bakery', 'booking']
const SERVICE_MODELS = ['full', 'self', 'hybrid']
const SALON_PROFILES = ['salon', 'barbershop', 'spa']
// DR-33: the demo periods the Console offers (utils/demoExpiry.js).
const DEMO_DURATION_KEYS = ['5d', '14d', '30d', '60d']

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
      demoDuration: z.enum(DEMO_DURATION_KEYS).optional()
    }),
    outlet: provisionOutletSchema,
    owner: z.object({
      fullName: z.string().trim().min(1).max(100),
      userName: z
        .string()
        .trim()
        .min(3)
        .max(50)
        .regex(/^[a-zA-Z0-9._-]+$/, 'userName may contain letters, digits, dot, underscore or dash'),
      phone: z.string().trim().max(30).nullable().optional(),
      email: z.string().trim().email().max(100).nullable().optional(),
      withOwnerPin: z.boolean().optional()
    })
  })
  .superRefine((value, ctx) => {
    if (value.businessType === 'laundry' && !value.outlet.laundry) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['outlet', 'laundry'], message: 'laundry.serviceModel is required for laundry' })
    }
    if (value.tenant.demoDuration && value.tenant.isDemo !== true) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['tenant', 'demoDuration'], message: 'demoDuration needs isDemo: true' })
    }
    if (value.businessType === 'salon' && !value.outlet.salon) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['outlet', 'salon'], message: 'salon.salonProfile is required for salon' })
    }
  })

// DR-33 — POST /platform/tenants/:id/demo: a new period from now, or null to
// end the demo (the tenant becomes a normal one).
const demoSettingSchema = z.object({ duration: z.enum(DEMO_DURATION_KEYS).nullable() }).strict()

// VC-01 G5/G6: every platform write that changes access or credentials
// carries a reason, stored in the audit row (never a credential).
const platformReasonSchema = z.object({ reason: z.string().trim().min(5).max(500) })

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
const addOwnerSchema = z.object({
  fullName: z.string().trim().min(1).max(100),
  userName: z
    .string()
    .trim()
    .min(3)
    .max(50)
    .regex(/^[a-zA-Z0-9._-]+$/, 'userName may contain letters, digits, dot, underscore or dash'),
  phone: z.string().trim().max(30).nullable().optional(),
  email: z.union([z.string().trim().email().max(100), z.literal('')]).nullable().optional(),
  reason: z.string().trim().min(5).max(500)
})

// CON-7: POST /platform/tenants/:id/owner/reset-pin — outlet + mandatory
// reason. Console sends outletId as a string (contract Id), so coerce it.
const resetPinSchema = z.object({
  outletId: z.coerce.number().int().positive(),
  reason: z.string().trim().min(5).max(500)
})

module.exports = {
  provisionTenantSchema,
  provisionOutletSchema,
  createOutletSchema,
  addOwnerSchema,
  resetPinSchema,
  demoSettingSchema,
  platformReasonSchema,
  updateTenantSchema,
  BUSINESS_TYPES,
  SERVICE_MODELS,
  SALON_PROFILES,
  DEMO_DURATION_KEYS
}
