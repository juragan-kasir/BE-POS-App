'use strict'
const profitPerProduct = require('./profitPerProduct')

const defaultColumns = [
  { key: 'product', label: 'Produk', type: 'string', width: 28, align: 'left' },
  { key: 'quantitySold', label: 'Qty Terjual', type: 'number', width: 14, align: 'right' },
  { key: 'revenue', label: 'Pendapatan', type: 'currency', width: 20, align: 'right' },
  { key: 'cost', label: 'HPP', type: 'currency', width: 20, align: 'right' },
  { key: 'profit', label: 'Laba', type: 'currency', width: 20, align: 'right' }
]
const totals = ['quantitySold', 'revenue', 'cost', 'profit']
const filename = () => 'penjualan-per-produk'
const label = 'Penjualan per Produk'

// Built from the same live order_item query as profitPerProduct (completed
// sales, approved returns netted out, store-local day windows). It used to
// read product_sales_summary, a table no production code ever writes, so the
// report (FE-POS Laporan Lanjutan "Produk" tab + export) was always empty.
const getData = async (req) => {
  const { rows, subtitle } = await profitPerProduct.getData(req)
  const mapRows = rows
    .map((r) => ({
      product: r.productName || '-',
      quantitySold: Number(r.qtySold || 0),
      revenue: Number(r.totalSales || 0),
      cost: Number(r.totalHpp || 0),
      profit: Number(r.profit || 0)
    }))
    .sort((a, b) => b.revenue - a.revenue || b.quantitySold - a.quantitySold)
  return { rows: mapRows, title: label, subtitle }
}

const archetype = 'ranking'
const layout = {"valueKey":"revenue"}

module.exports = { getData, defaultColumns, totals, filename, label, archetype, layout }
