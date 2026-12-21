'use strict'

// DR-34 (BA §35.17, BR-ENT-001…009) — modules per customer. One source for
// which menus each vertical has and which plan includes them; the Console
// reads it from GET /platform/modules instead of copying the list.
//
// Module keys are a contract with the Console and the six apps: add keys,
// never rename one (tenant.moduleOverrides stores them).
//
// `core` menus are always on and are not modules. F&B "Backup & Restore" is
// in neither list: it belongs to the platform team (BA-12), not to a plan.

const PLANS = Object.freeze(['small', 'medium', 'full'])
const PLAN_LABELS = Object.freeze({ small: 'Kecil', medium: 'Menengah', full: 'Lengkap' })
const DEFAULT_PLAN = 'medium'

const ALL = ['small', 'medium', 'full']
const MEDIUM_UP = ['medium', 'full']
const FULL_ONLY = ['full']

const menu = (href, label) => ({ href, label })
const mod = (key, label, plans, menus, extra = {}) => ({ key, label, plans, menus, phase2: false, ...extra })
const PHASE2 = { phase2: true } // DR-24: outside the V1 scope

const CATALOG = {
  fnb: {
    core: [
      menu('/dashboard-super-admin', 'Dashboard'),
      menu('/home', 'Kasir'),
      menu('/cash-register/current', 'Kasir (Register)'),
      menu('/cash-register/xz-report', 'Laporan X/Z'),
      menu('/category-list', 'Kategori'),
      menu('/product-list', 'Daftar Produk'),
      menu('/location-list', 'Master Data Lokasi'),
      menu('/type-payment-list', 'Metode Pembayaran'),
      menu('/tax-list', 'Pajak'),
      menu('/invoice-page', 'Invoice & Struk'),
      menu('/user-list', 'Daftar Pengguna'),
      menu('/role-management', 'Manajemen Role & Izin'),
      menu('/report/sales', 'Penjualan'),
      menu('/best-selling', 'Produk Terlaris'),
      menu('/report/daily', 'Laporan Harian')
    ],
    modules: [
      mod('fnb.table', 'Meja & reservasi', ALL, [menu('/table-list', 'Meja'), menu('/reservation', 'Reservasi Meja')]),
      mod('fnb.qr', 'Pesan lewat QR', MEDIUM_UP, [menu('/qr-order-management', 'QR Orders'), menu('/waiter-request', 'Permintaan Pelayan')]),
      mod('fnb.kds', 'Layar dapur', MEDIUM_UP, [menu('/kitchen-display', 'Dapur (KDS)')]),
      mod('fnb.queue', 'Antrian', MEDIUM_UP, [menu('/queue-list', 'Queue Management')]),
      mod('sales.return', 'Retur penjualan', MEDIUM_UP, [menu('/sales-return', 'Sales Return')]),
      mod('promo', 'Promo & paket', MEDIUM_UP, [
        menu('/bundle', 'Paket / Bundle'),
        menu('/discount-list', 'Diskon & Voucher'),
        menu('/promo-list', 'Kampanye Promo')
      ]),
      mod('membership', 'Member', MEDIUM_UP, [menu('/member-tier', 'Member Tier'), menu('/member-list', 'Daftar Member')]),
      mod('inventory', 'Stok bahan baku', MEDIUM_UP, [
        menu('/ingredient-category', 'Kategori Bahan Baku'),
        menu('/ingredient', 'Bahan Baku'),
        menu('/stock-opname', 'Stock Opname'),
        menu('/stock-adjustment', 'Stock Adjustment'),
        menu('/stock-transfer', 'Transfer Stok'),
        menu('/stock-history', 'History Stok'),
        menu('/low-stock', 'Low Stock'),
        menu('/goods-receipt', 'Goods Receipt')
      ]),
      mod('production', 'Resep & produksi', FULL_ONLY, [menu('/bom', 'BOM'), menu('/production-order', 'Production Order')], PHASE2),
      mod('multiStore.pricing', 'Harga per toko', FULL_ONLY, [menu('/price-list-template', 'Harga per Toko')]),
      mod('purchasing', 'Pembelian & supplier', FULL_ONLY, [
        menu('/supplier-category', 'Kategori Supplier'),
        menu('/supplier', 'Supplier'),
        menu('/supplier-score-list', 'Supplier Scores'),
        menu('/purchase-order', 'Purchase Order'),
        menu('/goods-request', 'Permintaan Barang'),
        menu('/purchase-return', 'Purchase Return'),
        menu('/ap-dashboard', 'Dashboard Utang (AP)'),
        menu('/purchase-payment', 'Riwayat Pembayaran')
      ], PHASE2),
      mod('finance', 'Pengeluaran & arus kas', MEDIUM_UP, [
        menu('/expense-category', 'Kategori Pengeluaran'),
        menu('/expense', 'Daftar Pengeluaran'),
        menu('/report/cash-flow', 'Arus Kas')
      ]),
      mod('finance.advanced', 'Akuntansi & piutang', FULL_ONLY, [
        menu('/accounting', 'Akuntansi'),
        menu('/accounts-receivable', 'Piutang (AR)'),
        menu('/advanced-reporting', 'Advanced Reporting'),
        menu('/report/settings', 'Pengaturan Laporan')
      ], PHASE2),
      mod('delivery', 'Pengiriman', FULL_ONLY, [menu('/delivery-orders', 'Delivery Orders'), menu('/driver-list', 'Driver')], PHASE2),
      mod('hr', 'Karyawan & shift', MEDIUM_UP, [
        menu('/employee-list', 'Daftar Karyawan'),
        menu('/shift-template-list', 'Template Shift'),
        menu('/shift-list', 'Shift'),
        menu('/my-shift', 'Shift Saya')
      ]),
      mod('hr.advanced', 'SDM lanjutan', FULL_ONLY, [
        menu('/department-list', 'Departemen'),
        menu('/position-list', 'Posisi'),
        menu('/business-trip', 'Perjalanan Dinas'),
        menu('/my-overtime', 'Lembur Saya')
      ], PHASE2)
    ]
  },
  laundry: {
    core: [
      menu('/dashboard', 'Dashboard'),
      menu('/cashier', 'Kasir'),
      menu('/laundry/services', 'Layanan'),
      menu('/laundry/turnaround', 'Turnaround'),
      menu('/management/customers', 'Pelanggan'),
      menu('/management/outlets', 'Outlet'),
      menu('/management/roles', 'Role'),
      menu('/management/tenant', 'Tenant'),
      menu('/settings', 'Pengaturan'),
      menu('/laundry/reports', 'Laporan'),
      menu('/support', 'Bantuan'),
      menu('/guide', 'Panduan')
    ],
    modules: [
      mod('expenses', 'Pengeluaran', ALL, [menu('/finance/expenses', 'Pengeluaran')]),
      mod('finance.pnl', 'Laba rugi', ALL, [menu('/finance/profit-loss', 'Laba rugi')]),
      mod('promo', 'Promo', MEDIUM_UP, [menu('/management/promos', 'Promo')]),
      mod('finance.cash', 'Kas & bank', MEDIUM_UP, [menu('/finance/cash', 'Kas & bank')]),
      mod('hr', 'Karyawan & shift', MEDIUM_UP, [menu('/management/employees', 'Karyawan'), menu('/management/shifts', 'Rekap shift')]),
      mod('finance.budget', 'Anggaran', FULL_ONLY, [menu('/finance/budgets', 'Anggaran')])
    ]
  },
  retail: {
    core: [
      menu('/dashboard', 'Dashboard'),
      menu('/cashier', 'Kasir'),
      menu('/transactions', 'Transaksi'),
      menu('/shift', 'Shift'),
      menu('/products', 'Produk'),
      menu('/reports', 'Laporan'),
      menu('/tax', 'Pajak'),
      menu('/settings', 'Pengaturan')
    ],
    modules: [
      mod('inventory', 'Stok', ALL, [menu('/stock-in', 'Stok masuk'), menu('/stock-opname', 'Stok opname')]),
      mod('promo', 'Promo', MEDIUM_UP, [menu('/promos', 'Promo')]),
      mod('membership', 'Member', MEDIUM_UP, [menu('/members', 'Member'), menu('/tiers', 'Tier member')])
    ]
  },
  salon: {
    core: [
      menu('/dashboard', 'Dashboard'),
      menu('/cashier', 'Kasir'),
      menu('/customers', 'Pelanggan'),
      menu('/catalog', 'Katalog'),
      menu('/reports', 'Laporan'),
      menu('/settings', 'Pengaturan'),
      menu('/me', 'Jadwal saya (staf)')
    ],
    modules: [
      mod('salon.queue', 'Antrian', ALL, [menu('/queue', 'Antrian')]),
      mod('salon.appointment', 'Jadwal & booking', MEDIUM_UP, [menu('/schedule', 'Jadwal')]),
      mod('hr', 'SDM & komisi', MEDIUM_UP, [menu('/sdm', 'SDM')])
    ]
  },
  bakery: {
    core: [
      menu('/dashboard', 'Dashboard'),
      menu('/orders', 'Pesanan'),
      menu('/products', 'Produk'),
      menu('/shift', 'Shift'),
      menu('/settings', 'Pengaturan')
    ],
    modules: [
      mod('bakery.preorder', 'Kalender pre-order', MEDIUM_UP, [menu('/calendar', 'Kalender pesanan')]),
      mod('bakery.production', 'Produksi', MEDIUM_UP, [menu('/production', 'Produksi')])
    ]
  },
  booking: {
    core: [
      menu('/schedule', 'Jadwal'),
      menu('/bookings', 'Booking'),
      menu('/catalog', 'Katalog'),
      menu('/payments', 'Pembayaran'),
      menu('/settings', 'Pengaturan'),
      menu('/me', 'Saya (staf)')
    ],
    modules: [
      mod('crm', 'Pelanggan', ALL, [menu('/customers', 'Pelanggan')]),
      mod('booking.resources', 'Sumber daya & tim', MEDIUM_UP, [menu('/resources', 'Sumber daya')]),
      mod('reports', 'Laporan', MEDIUM_UP, [menu('/reports', 'Laporan')])
    ]
  }
}

const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    Object.values(value).forEach(deepFreeze)
  }
  return value
}
deepFreeze(CATALOG)

// A tenant without a businessType predates the verticals and is F&B, as in
// the rest of the platform API.
const typeOf = (businessType) => businessType || 'fnb'

const catalogFor = (businessType) => {
  const type = typeOf(businessType)
  return Object.hasOwn(CATALOG, type) ? CATALOG[type] : null
}

const moduleKeys = (businessType) => (catalogFor(businessType)?.modules ?? []).map((m) => m.key)

/** Override keys that are not a module of this vertical (core menus included). */
const unknownModuleKeys = (businessType, overrides) => {
  const known = new Set(moduleKeys(businessType))
  return Object.keys(overrides || {}).filter((key) => !known.has(key))
}

/** Is the module part of the plan? No plan = a tenant from before DR-34 = everything (BR-ENT-004). */
const inPlan = (module, plan) => !plan || module.plans.includes(plan)

/**
 * Keep only overrides that differ from the plan, so "customized" always means
 * a real difference. Null when nothing differs.
 */
const normalizeOverrides = (businessType, plan, overrides) => {
  const out = {}
  for (const module of catalogFor(businessType)?.modules ?? []) {
    const value = overrides?.[module.key]
    if (typeof value === 'boolean' && value !== inPlan(module, plan)) out[module.key] = value
  }
  return Object.keys(out).length ? out : null
}

/** Enabled module keys of a tenant, in catalogue order. Core menus are never listed. */
const effectiveModules = (tenant) =>
  (catalogFor(tenant?.businessType)?.modules ?? [])
    .filter((module) => tenant.moduleOverrides?.[module.key] ?? inPlan(module, tenant.plan))
    .map((module) => module.key)

module.exports = {
  PLANS,
  PLAN_LABELS,
  DEFAULT_PLAN,
  CATALOG,
  catalogFor,
  moduleKeys,
  unknownModuleKeys,
  normalizeOverrides,
  effectiveModules
}
