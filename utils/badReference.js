'use strict'

// The form points at a row that does not exist (deleted in another tab, or a
// wrong id): the user can fix that, so it is a 400, not a server error.
const isBadReference = (error) =>
  error?.name === 'SequelizeForeignKeyConstraintError' || error?.original?.code === '23503'

const badReference = (res) =>
  res.status(400).json({
    success: false,
    code: 'REFERENCE_NOT_FOUND',
    message: 'Data yang dipilih tidak ditemukan. Muat ulang halaman lalu pilih lagi'
  })

module.exports = { isBadReference, badReference }
