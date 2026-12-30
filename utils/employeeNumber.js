'use strict'
const crypto = require('crypto')
const db = require('../db/models')

const TRIES = 20
const draw = () => String(crypto.randomInt(100000, 1000000))

/**
 * A 6-digit employee number nobody has yet. The column is unique across every
 * business, deleted accounts included, so a plain random number now and then
 * hit a taken one and adding the employee failed with a 500.
 */
const freeEmployeeNumber = async (transaction) => {
  for (let i = 0; i < TRIES; i++) {
    const employeeID = draw()
    const taken = await db.user.findOne({
      where: { employeeID },
      paranoid: false,
      attributes: ['id'],
      transaction
    })
    if (!taken) return employeeID
  }
  // Practically every 6-digit number is in use: use a longer one.
  return String(crypto.randomInt(1000000, 1000000000))
}

module.exports = { freeEmployeeNumber }
