'use strict'

const express = require('express')
const rateLimit = require('express-rate-limit')
const { getPublicSettings } = require('../controller/platformSettings')

const { createSignup, verify } = require('../controller/demoSignup')

const router = express.Router()

// Public and cookie-less, so any site may call it. The website posts plain
// form fields: that needs no preflight, which the shared policy would refuse. An origin the
// shared CORS policy already answered keeps that answer.
router.use((_req, res, next) => {
  if (!res.get('Access-Control-Allow-Origin'))
    res
      .set('Access-Control-Allow-Origin', '*')
      .removeHeader('Access-Control-Allow-Credentials')
  next()
})

router.get('/site-settings', getPublicSettings)

// BR-DEMO-003, per address. The service adds limits that hold across processes.
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Terlalu banyak percobaan. Coba lagi satu jam lagi.'
  }
})
router.post('/demo-signups', signupLimiter, createSignup)
router.post('/demo-signups/verify', signupLimiter, verify)

module.exports = router
