'use strict'
const db = require('../../../db/models')
const profitPerProduct = require('./profitPerProduct')

const defaultColumns = [
  { key: 'category', label: 'Kategori', type: 'string', width: 24, align: 'left' },
  { key: 'quantitySold', label: 'Qty Terjual', type: 'number', width: 14, align: 'right' },
  { key: 'revenue', label: 'Pendapatan', type: 'currency', width: 20, align: 'right' },
  { key: 'cost', label: 'HPP', type: 'currency', width: 20, align: 'right' },
  { key: 'profit', label: 'Laba', type: 'currency', width: 20, align: 'right' }
]
const totals = ['quantitySold', 'revenue', 'cost', 'profit']
const filename = () => 'penjualan-per-kategori'
const label = 'Penjualan per Kategori'

// Per-product live figures (profitPerProduct) rolled up by the product's
// category. It used to read category_sales_summary, a table no production
// code ever writes, so the report was always empty.
const getData = async (req) => {
  const { rows, subtitle } = await profitPerProduct.getData(req)
  const productIds = [...new Set(rows.map((r) => Number(r.productId)).filter(Boolean))]
  const products = productIds.length
    ? await db.product.findAll({
        where: { id: productIds },
        attributes: ['id', 'category'],
        include: [{ model: db.category, as: 'categoryData', attributes: ['id', 'name'], required: false }],
        paranoid: false
      })
    : []
  const categoryOf = new Map(
    products.map((p) => [Number(p.id), p.categoryData?.name || null])
  )
  const byCategory = new Map()
  for (const r of rows) {
    const name = categoryOf.get(Number(r.productId)) || 'Tanpa kategori'
    const acc = byCategory.get(name) || { category: name, quantitySold: 0, revenue: 0, cost: 0, profit: 0 }
    acc.quantitySold += Number(r.qtySold || 0)
    acc.revenue += Number(r.totalSales || 0)
    acc.cost += Number(r.totalHpp || 0)
    acc.profit += Number(r.profit || 0)
    byCategory.set(name, acc)
  }
  const mapRows = [...byCategory.values()].sort((a, b) => b.revenue - a.revenue)
  return { rows: mapRows, title: label, subtitle }
}

const archetype = 'ranking'
const layout = {"valueKey":"revenue"}

module.exports = { getData, defaultColumns, totals, filename, label, archetype, layout }
