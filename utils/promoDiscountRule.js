'use strict'

// One discount definition for promo campaigns across verticals.
// Laundry saves the rule on the campaign fields; F&B/Retail may save the same
// fields and/or a reward row. Campaign-level fields win for Laundry (unchanged
// order of preference), and checkout uses this rule only when a campaign has
// no active reward (a reward keeps its existing behaviour, including free
// items and buy-x-get-y).
const discountRuleOf = (campaign) => {
  const value = Number(campaign.discountValue) || 0
  if (value > 0 && ['percentage', 'fixed'].includes(campaign.discountType)) {
    return {
      kind: campaign.discountType === 'percentage' ? 'percent' : 'fixed',
      value,
      cap: Number(campaign.maxDiscount) || 0
    }
  }
  const reward = (campaign.rewards || []).find(
    (r) => r.isActive !== false && ['discount_percentage', 'discount_fixed'].includes(r.rewardType)
  )
  if (!reward || !(Number(reward.rewardValue) > 0)) return null
  return {
    kind: reward.rewardType === 'discount_percentage' ? 'percent' : 'fixed',
    value: Number(reward.rewardValue),
    cap: Number(reward.maxRewardValue) || 0
  }
}

const amountFor = (rule, base) => {
  if (!rule || base <= 0) return 0
  if (rule.kind === 'percent') {
    const raw = Math.round((base * rule.value) / 100)
    const capped = rule.cap > 0 ? Math.min(raw, rule.cap) : raw
    return Math.max(0, Math.min(base, capped))
  }
  return Math.max(0, Math.min(base, Math.round(rule.value)))
}

module.exports = { discountRuleOf, amountFor }
