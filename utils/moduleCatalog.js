'use strict'

// DR-34 (BA §35.17, BR-ENT-001…009) — modules per customer. One source for
// which menus each vertical has and which plan includes them; the Console
// reads it from GET /platform/modules instead of copying the list.
//
// Module keys are a contract with the Console and the six apps: add keys,
// never rename one (tenant.moduleOverrides stores them).
//
// `api` (ENT-2) = the BE paths refused with 403 MODULE_DISABLED while the
// module is off. A path covers everything below it; ':id' matches one segment;
// 'POST /x' covers only that method on exactly that path. The longest match
// wins, so one module can own a path below another module's.
//
// `sharedReads` = GETs below these paths stay open while the module is off,
// because a core screen or another module reads them (checkout reads the
// discounts, the ingredient form reads the suppliers). Writes stay refused.
//
// Not listed on purpose, because core menus write through them:
//  - F&B /employee: "Daftar Pengguna" creates accounts with it;
//  - salon /salon/staff: the first-run setup creates the stylists.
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
const mod = (key, label, plans, menus, extra = {}) => ({ key, label, plans, menus, phase2: false, api: [], sharedReads: [], ...extra })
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
      mod('fnb.table', 'Meja & reservasi', ALL, [menu('/table-list', 'Meja'), menu('/reservation', 'Reservasi Meja')], { api: ['/reservation', '/table'], sharedReads: ['/table'] }),
      mod('fnb.qr', 'Pesan lewat QR', MEDIUM_UP, [menu('/qr-order-management', 'QR Orders'), menu('/waiter-request', 'Permintaan Pelayan')], { api: ['/waiter-request'], sharedReads: ['/waiter-request'] }),
      mod('fnb.kds', 'Layar dapur', MEDIUM_UP, [menu('/kitchen-display', 'Dapur (KDS)')], { api: ['/order/kitchen'] }),
      mod('fnb.queue', 'Antrian', MEDIUM_UP, [menu('/queue-list', 'Queue Management')], { api: ['/queue'] }),
      mod('sales.return', 'Retur penjualan', MEDIUM_UP, [menu('/sales-return', 'Sales Return')], { api: ['/sales-return', '/pos/order/:id/return'], sharedReads: ['/sales-return'] }),
      mod('promo', 'Promo & paket', MEDIUM_UP, [
        menu('/bundle', 'Paket / Bundle'),
        menu('/discount-list', 'Diskon & Voucher'),
        menu('/promo-list', 'Kampanye Promo')
      ], { api: ['/promo', '/discount', '/product-bundle'], sharedReads: ['/discount'] }),
      mod('membership', 'Member', MEDIUM_UP, [menu('/member-tier', 'Member Tier'), menu('/member-list', 'Daftar Member')], { api: ['/member', '/member-tier', '/pos/member'], sharedReads: ['/member', '/member-tier'] }),
      mod('inventory', 'Stok bahan baku', MEDIUM_UP, [
        menu('/ingredient-category', 'Kategori Bahan Baku'),
        menu('/ingredient', 'Bahan Baku'),
        menu('/stock-opname', 'Stock Opname'),
        menu('/stock-adjustment', 'Stock Adjustment'),
        menu('/stock-transfer', 'Transfer Stok'),
        menu('/stock-history', 'History Stok'),
        menu('/low-stock', 'Low Stock')
      ], { api: ['/ingredient', '/ingredient-category', '/stock-opname', '/stock-history', '/inventory', '/pos/adjust', '/pos/transfer', '/pos/transfer-history', '/pos/product/add-batch'], sharedReads: ['/ingredient', '/stock-opname', '/inventory/batch'] }),
      mod('production', 'Resep & produksi', FULL_ONLY, [menu('/bom', 'BOM'), menu('/production-order', 'Production Order')], { ...PHASE2, api: ['/bom', '/production-order'], sharedReads: ['/bom'] }),
      mod('multiStore.pricing', 'Harga per toko', FULL_ONLY, [menu('/price-list-template', 'Harga per Toko')], { api: ['/pos/product/price-by-store', '/pos/product/update-price-by-store'], sharedReads: ['/pos/product/price-by-store'] }),
      mod('purchasing', 'Pembelian & supplier', FULL_ONLY, [
        menu('/supplier-category', 'Kategori Supplier'),
        menu('/supplier', 'Supplier'),
        menu('/supplier-score-list', 'Supplier Scores'),
        menu('/purchase-order', 'Purchase Order'),
        // The app receives goods against a purchase order only.
        menu('/goods-receipt', 'Goods Receipt'),
        menu('/goods-request', 'Permintaan Barang'),
        menu('/purchase-return', 'Purchase Return'),
        menu('/ap-dashboard', 'Dashboard Utang (AP)'),
        menu('/purchase-payment', 'Riwayat Pembayaran')
      ], { ...PHASE2, api: ['/supplier', '/supplier-category', '/supplier-contact', '/supplier-bank-account', '/supplier-performance', '/purchase-order', '/goods-receipt', '/goods-request', '/purchase-return', '/purchase-payment', '/pos/purchase-order', '/stock-history/auto-generate-po'], sharedReads: ['/supplier', '/purchase-order', '/goods-receipt', '/purchase-payment/ap-dashboard'] }),
      mod('finance', 'Pengeluaran & arus kas', MEDIUM_UP, [
        menu('/expense-category', 'Kategori Pengeluaran'),
        menu('/expense', 'Daftar Pengeluaran'),
        menu('/report/cash-flow', 'Arus Kas')
      ], { api: ['/expense', '/expense-category', '/report/cash-flow'], sharedReads: ['/expense/upcoming-payments'] }),
      mod('finance.advanced', 'Akuntansi & piutang', FULL_ONLY, [
        menu('/accounting', 'Akuntansi'),
        menu('/accounts-receivable', 'Piutang (AR)'),
        menu('/advanced-reporting', 'Advanced Reporting'),
        menu('/report/settings', 'Pengaturan Laporan')
      ], { ...PHASE2, api: ['/accounting', '/accounts-receivable', '/reports', '/report-config'], sharedReads: ['/accounting/accounts'] }),
      mod('delivery', 'Pengiriman', FULL_ONLY, [menu('/delivery-orders', 'Delivery Orders'), menu('/driver-list', 'Driver')], { ...PHASE2, api: ['/delivery'] }),
      mod('hr', 'Karyawan & shift', MEDIUM_UP, [
        menu('/employee-list', 'Daftar Karyawan'),
        menu('/shift-template-list', 'Template Shift'),
        menu('/shift-list', 'Shift'),
        menu('/my-shift', 'Shift Saya')
      ], { api: ['/shift', '/shift-template', '/shift-swap', '/attendance'], sharedReads: ['/shift', '/shift-swap', '/attendance'] }),
      mod('hr.advanced', 'SDM lanjutan', FULL_ONLY, [
        menu('/department-list', 'Departemen'),
        menu('/position-list', 'Posisi'),
        menu('/business-trip', 'Perjalanan Dinas'),
        menu('/my-overtime', 'Lembur Saya')
      ], { ...PHASE2, api: ['/department', '/position', '/business-trip', '/overtime'], sharedReads: ['/department', '/position'] })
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
      mod('expenses', 'Pengeluaran', ALL, [menu('/finance/expenses', 'Pengeluaran')], { api: ['/expense', '/expense-category'], sharedReads: ['/expense', '/expense-category'] }),
      mod('finance.pnl', 'Laba rugi', ALL, [menu('/finance/profit-loss', 'Laba rugi')], { api: ['/accounting/income-statement'] }),
      mod('promo', 'Promo', MEDIUM_UP, [menu('/management/promos', 'Promo')], { api: ['/promo'], sharedReads: ['/promo'] }),
      mod('finance.cash', 'Kas & bank', MEDIUM_UP, [menu('/finance/cash', 'Kas & bank')], { api: ['/cash-register/:id/movement', '/accounting/owner-money', '/accounting/opening-balance'] }),
      mod('hr', 'Karyawan & shift', MEDIUM_UP, [menu('/management/employees', 'Karyawan'), menu('/management/shifts', 'Rekap shift')], { api: ['/employee'], sharedReads: ['/employee'] }),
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
      menu('/expenses', 'Pengeluaran'),
      menu('/reports', 'Laporan'),
      menu('/employees', 'Karyawan'),
      menu('/tax', 'Pajak'),
      menu('/settings', 'Pengaturan')
    ],
    modules: [
      mod('inventory', 'Stok', ALL, [menu('/stock-in', 'Stok masuk'), menu('/stock-opname', 'Stok opname')], { api: ['/goods-receipt', '/stock-opname', '/stock-history', '/supplier'] }),
      mod('promo', 'Promo', MEDIUM_UP, [menu('/promos', 'Promo')], { api: ['/promo'] }),
      mod('membership', 'Member', MEDIUM_UP, [menu('/members', 'Member'), menu('/tiers', 'Tier member')], { api: ['/member', '/member-tier'], sharedReads: ['/member'] })
    ]
  },
  salon: {
    core: [
      menu('/dashboard', 'Dashboard'),
      menu('/cashier', 'Kasir'),
      menu('/customers', 'Pelanggan'),
      menu('/employees', 'Akun Kasir'),
      menu('/expenses', 'Pengeluaran'),
      menu('/catalog', 'Katalog'),
      menu('/reports', 'Laporan'),
      menu('/settings', 'Pengaturan'),
      menu('/me', 'Jadwal saya (staf)')
    ],
    modules: [
      mod('salon.queue', 'Antrian', ALL, [menu('/queue', 'Antrian')], { api: ['/salon/queue'], sharedReads: ['/salon/queue'] }),
      mod('salon.appointment', 'Jadwal & booking', MEDIUM_UP, [menu('/schedule', 'Jadwal')], { api: ['POST /salon/appointments', '/salon/appointments/:id/reschedule', '/salon/slots'] }),
      mod('hr', 'SDM & komisi', MEDIUM_UP, [menu('/sdm', 'SDM')], { api: ['/salon/positions', '/salon/work-shifts', '/salon/shift-swaps'], sharedReads: ['/salon/work-shifts'] })
    ]
  },
  bakery: {
    core: [
      menu('/dashboard', 'Dashboard'),
      menu('/orders', 'Pesanan'),
      menu('/products', 'Produk'),
      menu('/shift', 'Shift'),
      menu('/employees', 'Karyawan'),
      menu('/expenses', 'Pengeluaran'),
      menu('/settings', 'Pengaturan')
    ],
    modules: [
      mod('bakery.preorder', 'Kalender pre-order', MEDIUM_UP, [menu('/calendar', 'Kalender pesanan')], { api: ['/bakery/calendar'] }),
      mod('bakery.production', 'Produksi', MEDIUM_UP, [menu('/production', 'Produksi')], { api: ['/bakery/production-plan'] })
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
      mod('crm', 'Pelanggan', ALL, [menu('/customers', 'Pelanggan')], { api: ['/booking/customers'], sharedReads: ['/booking/customers'] }),
      mod('booking.resources', 'Sumber daya & tim', MEDIUM_UP, [menu('/resources', 'Sumber daya')], { api: ['/booking/resources'], sharedReads: ['/booking/resources'] }),
      mod('reports', 'Laporan', MEDIUM_UP, [menu('/reports', 'Laporan')], { api: ['/booking/reports'] })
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

const segmentsOf = (path) => String(path).toLowerCase().split('/').filter(Boolean)

const parsePath = (entry) => {
  const [first, second] = entry.split(' ')
  return second ? { method: first, segments: segmentsOf(second) } : { method: null, segments: segmentsOf(first) }
}

const matches = (rule, method, segments) =>
  (rule.method ? rule.method === method && rule.segments.length === segments.length : rule.segments.length <= segments.length) &&
  rule.segments.every((segment, i) => segment.startsWith(':') || segment === segments[i])

const API_RULES = Object.fromEntries(
  Object.entries(CATALOG).map(([type, { modules }]) => [
    type,
    modules
      .flatMap((m) =>
        m.api.map((entry) => ({ key: m.key, ...parsePath(entry), sharedReads: m.sharedReads.map(parsePath) }))
      )
      .sort((a, b) => b.segments.length - a.segments.length)
  ])
)

/** Could this path belong to a module of any vertical? Cheap pre-check, no tenant needed. */
const modulePathExists = (path) => {
  const segments = segmentsOf(path)
  return Object.values(API_RULES).some((rules) => rules.some((rule) => matches({ ...rule, method: null }, null, segments)))
}

/** The module that must be enabled for this request in this vertical, or null. */
const moduleForRequest = (businessType, method, path) => {
  const segments = segmentsOf(path)
  // Express answers HEAD through the GET handler.
  const verb = String(method || 'GET').toUpperCase() === 'HEAD' ? 'GET' : String(method || 'GET').toUpperCase()
  const rule = (API_RULES[typeOf(businessType)] ?? []).find((r) => matches(r, verb, segments))
  if (!rule) return null
  if (verb === 'GET' && rule.sharedReads.some((shared) => matches(shared, verb, segments))) return null
  return rule.key
}

module.exports = {
  moduleForRequest,
  modulePathExists,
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
