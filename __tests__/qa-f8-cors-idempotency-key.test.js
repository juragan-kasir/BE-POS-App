'use strict'

process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

// QA review R-1 (F-8 follow-up) — the Console sends POST /platform/tenants/provision
// with an `Idempotency-Key` header (VC-01 G1 reads it via req.get). A browser
// preflights that request; when the header is missing from
// Access-Control-Allow-Headers the browser blocks the POST, so the provisioning
// wizard can never reach the BE from the Console origin.

const request = require('supertest')
const app = require('../api/index')
const { corsOptions } = require('../api/utils/corsOptions')

const CONSOLE_ORIGIN = 'https://fe-platform-admin-app.vercel.app'

const allowHeadersOf = (res) =>
  String(res.headers['access-control-allow-headers'] || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())

describe('QA R-1 — CORS preflight lets the Console send Idempotency-Key', () => {
  it('preflight for POST /platform/tenants/provision allows the Idempotency-Key header', async () => {
    const res = await request(app)
      .options('/platform/tenants/provision')
      .set('Origin', CONSOLE_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,authorization,idempotency-key')

    expect(res.status).toBe(204)
    expect(res.headers['access-control-allow-origin']).toBe(CONSOLE_ORIGIN)
    expect(allowHeadersOf(res)).toEqual(
      expect.arrayContaining(['content-type', 'authorization', 'idempotency-key'])
    )
  })

  it('the shared corsOptions (Express + Socket.IO) list Idempotency-Key', () => {
    expect(corsOptions.allowedHeaders.map((h) => h.toLowerCase())).toContain('idempotency-key')
  })
})
