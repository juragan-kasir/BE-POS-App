'use strict'

// G-02 (V1 gap register, DR-13, DR-23 §G): how a sales-return refund is
// split over the order's settlements when staff keep the default method.
//
// Refunds are allocated LIFO over the settlements (newest money first),
// the same order a void uses. Earlier refunds on the order are assumed to
// have consumed the newest settlements first, so a second partial return
// continues where the first one stopped. Each part keeps the tender of the
// settlement it comes from.

// The method label as FE-POS sends it (`normalizeRefundMethod`): lower case,
// spaces/underscores → dashes, a few Indonesian/legacy aliases.
const ALIASES = Object.freeze({ tunai: 'cash', ewallet: 'e-wallet', 'bank-transfer': 'transfer' })
const looseMethod = (value) => {
  const code = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
  return Object.prototype.hasOwnProperty.call(ALIASES, code) ? ALIASES[code] : code
}

// True when the stored refund method is just the order's header method —
// the default FE-POS and the create route fill in — rather than a method
// staff picked on purpose. 'original' is accepted as an explicit request.
const isOrderHeaderMethod = (refundMethod, headerMethod) => {
  const requested = looseMethod(refundMethod)
  if (!requested || requested === 'original') return true
  const header = looseMethod(headerMethod)
  return header !== '' && requested === header
}

// settlements: positive ledger rows in creation order ({ id, amount, typePayment, … })
// alreadyRefunded: Σ refunds already on the order (positive number)
// amount: the refund to allocate (positive integer rupiah)
const planOriginalTenderRefund = ({ settlements, alreadyRefunded, amount }) => {
  let skip = Math.max(0, Number(alreadyRefunded) || 0)
  let left = Math.max(0, Number(amount) || 0)
  const parts = []
  for (const row of [...(settlements || [])].reverse()) {
    if (left <= 0) break
    let available = Number(row.amount) || 0
    if (skip > 0) {
      const used = Math.min(skip, available)
      skip -= used
      available -= used
    }
    if (available <= 0) continue
    const take = Math.min(available, left)
    parts.push({ row, amount: take })
    left -= take
  }
  if (left > 0) {
    return {
      ok: false,
      code: 'REFUND_EXCEEDS_COLLECTED',
      message: `Refund amount exceeds what is left to refund on the original payments (short by ${left})`
    }
  }
  return { ok: true, parts }
}

module.exports = { planOriginalTenderRefund, isOrderHeaderMethod, looseMethod }
