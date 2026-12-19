'use strict'

const express = require('express')
const authorization = require('../../utils/authorization')
const context = require('../controller/booking/context')

// /booking/* — FE-BOOKING-App (BOOKING-BA, DR-32). P1: context only; the
// resource/package/customer/booking/payment routes follow in P3–P5
// (docs/product/booking/BOOKING-BE-PLAN.md).
const router = express.Router()

router.use(authorization)

router.get('/context', context.getContext)

module.exports = router
