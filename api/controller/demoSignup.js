'use strict'

const {
  signupSchema,
  requestSignup,
  verifySignup
} = require('../service/demoSignup')

const answer = (res, err) => {
  if (err?.status && err?.body) return res.status(err.status).json(err.body)
  console.error('[demo-signup] failed:', err)
  return res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    message: 'Internal Server Error'
  })
}

// POST /public/demo-signups. Always the same 202, known email or not.
async function createSignup(req, res) {
  const parsed = signupSchema.safeParse(req.body || {})
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_FAILED',
      message: 'Request validation failed',
      details: {
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message
        }))
      }
    })
  }
  try {
    await requestSignup({ input: parsed.data, ip: req.ip })
    return res.status(202).json({ success: true })
  } catch (err) {
    return answer(res, err)
  }
}

// POST /public/demo-signups/verify { token }. A POST behind a button: mail
// scanners that open links must not create accounts.
async function verify(req, res) {
  const token = typeof req.body?.token === 'string' ? req.body.token : ''
  try {
    const result = await verifySignup({ token: token.slice(0, 200), req })
    res.set('Cache-Control', 'no-store')
    return res.status(200).json({ success: true, ...result })
  } catch (err) {
    return answer(res, err)
  }
}

module.exports = { createSignup, verify }
