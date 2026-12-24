'use strict'

const express = require('express')
const authorization = require('../../utils/authorization')
const context = require('../controller/booking/context')
const setup = require('../controller/booking/setup')
const bookings = require('../controller/booking/bookings')

// /booking/* — FE-BOOKING-App (BOOKING-BA, DR-32). Each handler states its own
// permission and outlet need (controller/booking/http.js).
const router = express.Router()

router.use(authorization)

router.get('/context', context.getContext)
router.patch('/settings', setup.updateSettings)

router.get('/resources', setup.listResources)
router.post('/resources', setup.createResource)
router.patch('/resources/:id', setup.updateResource)
router.get('/packages', setup.listPackages)
router.post('/packages', setup.createPackage)
router.patch('/packages/:id', setup.updatePackage)
router.get('/customers', setup.listCustomers)
router.post('/customers', setup.createCustomer)

router.get('/bookings', bookings.listBookings)
router.post('/bookings', bookings.createBooking)
router.get('/bookings/:id', bookings.getBooking)
router.patch('/bookings/:id', bookings.updateBooking)
router.delete('/bookings/:id', bookings.deleteBooking)
router.post('/bookings/:id/transition', bookings.transitionBooking)
router.post('/bookings/:id/reschedule', bookings.rescheduleBooking)
router.get('/bookings/:id/payments', bookings.listPayments)
router.post('/bookings/:id/payments', bookings.addPayment)

router.get('/reports/summary', bookings.reportSummary)

module.exports = router
