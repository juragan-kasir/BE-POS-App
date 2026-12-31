'use strict'

const express = require('express')
const { getPublicSettings } = require('../controller/platformSettings')

const router = express.Router()

// Public, read-only and cookie-less, so any site may read it. An origin the
// shared CORS policy already answered keeps that answer.
router.use((_req, res, next) => {
  if (!res.get('Access-Control-Allow-Origin'))
    res
      .set('Access-Control-Allow-Origin', '*')
      .removeHeader('Access-Control-Allow-Credentials')
  next()
})

router.get('/site-settings', getPublicSettings)

module.exports = router
