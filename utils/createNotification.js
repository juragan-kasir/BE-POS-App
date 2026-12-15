const db = require('../db/models')
const { emitNotification } = require('../api/service/socket')

const notificationTypes = {
  employee_created: {
    title: 'Karyawan Baru',
    description: (name) => `Karyawan ${name} telah ditambahkan.`
  },
  employee_updated: {
    title: 'Karyawan Diperbarui',
    description: (name) => `Karyawan ${name} telah diperbarui.`
  },
  employee_deleted: {
    title: 'Karyawan Dihapus',
    description: (name) => `Karyawan ${name} telah dihapus.`
  },
  location_created: {
    title: 'Toko Baru Dibuat',
    description: (name) => `Toko "${name}" telah dibuat.`
  },
  location_updated: {
    title: 'Toko Diperbarui',
    description: (name) => `Toko "${name}" telah diperbarui.`
  },
  location_deleted: {
    title: 'Toko Dihapus',
    description: (name) => `Toko "${name}" telah dihapus.`
  },
  product_created: {
    title: 'Produk Baru',
    description: (name) => `Produk "${name}" telah ditambahkan.`
  },
  product_updated: {
    title: 'Produk Diperbarui',
    description: (name) => `Produk "${name}" telah diperbarui.`
  },
  product_deleted: {
    title: 'Produk Dihapus',
    description: (name) => `Produk "${name}" telah dihapus.`
  },
  category_created: {
    title: 'Kategori Baru',
    description: (name) => `Kategori "${name}" telah ditambahkan.`
  },
  category_updated: {
    title: 'Kategori Diperbarui',
    description: (name) => `Kategori "${name}" telah diperbarui.`
  },
  category_deleted: {
    title: 'Kategori Dihapus',
    description: (name) => `Kategori "${name}" telah dihapus.`
  },
  supplier_created: {
    title: 'Supplier Baru',
    description: (name) => `Supplier "${name}" telah ditambahkan.`
  },
  supplier_updated: {
    title: 'Supplier Diperbarui',
    description: (name) => `Supplier "${name}" telah diperbarui.`
  },
  supplier_deleted: {
    title: 'Supplier Dihapus',
    description: (name) => `Supplier "${name}" telah dihapus.`
  },
  order_created: {
    title: 'Pesanan Baru',
    description: (orderNumber) => `Pesanan #${orderNumber} telah dibuat.`
  },
  payment_received: {
    title: 'Pembayaran Diterima',
    description: (orderNumber, amount) =>
      `Pembayaran sejumlah Rp ${Number(amount).toLocaleString('id-ID')} untuk pesanan #${orderNumber} telah diterima.`
  },
  low_stock: {
    title: 'Stok Rendah',
    description: (name, stock) =>
      `Produk "${name}" stok rendah (${stock} tersisa).`
  },
  stock_opname_created: {
    title: 'Stock Opname Dibuat',
    description: (name) => `Stock opname "${name}" telah dibuat.`
  },
  expense_created: {
    title: 'Pengeluaran Baru',
    description: (amount) => `Pengeluaran sejumlah ${amount} telah tercatat.`
  },
  member_created: {
    title: 'Anggota Baru',
    description: (name) => `Anggota "${name}" telah terdaftar.`
  },
  shift_created: {
    title: 'Shift Dibuat',
    description: (name) => `Shift "${name}" telah dibuat.`
  },
  discount_created: {
    title: 'Diskon Baru',
    description: (name) => `Diskon "${name}" telah dibuat.`
  },
  shift_swap_requested: {
    title: 'Permintaan Tukar Shift',
    description: (requesterName, targetName, date) =>
      `${requesterName || 'Seseorang'} ingin bertukar shift dengan ${targetName || 'rekan kerja'}${date ? ` pada ${date}` : ''}.`
  },
  shift_swap_approved: {
    title: 'Pertukaran Shift Disetujui',
    description: (requesterName, targetName) =>
      `Pertukaran shift antara ${requesterName || 'Kamu'} dan ${targetName || 'rekan kerja'} telah disetujui.`
  },
  shift_swap_rejected: {
    title: 'Pertukaran Shift Ditolak',
    description: (requesterName, targetName) =>
      `Permintaan pertukaran shift antara ${requesterName || 'Kamu'} dan ${targetName || 'rekan kerja'} telah ditolak.`
  },
  shift_swap_cancelled: {
    title: 'Pertukaran Shift Dibatalkan',
    description: (requesterName, targetName) =>
      `Permintaan pertukaran shift antara ${requesterName || 'Kamu'} dan ${targetName || 'rekan kerja'} telah dibatalkan.`
  },
  shift_swap_expired: {
    title: 'Pertukaran Shift Kedaluwarsa',
    description: (requesterName, targetName) =>
      `Permintaan pertukaran shift antara ${requesterName || 'Kamu'} dan ${targetName || 'rekan kerja'} kedaluwarsa karena tanggal shift sudah lewat.`
  },
  overtime_requested: {
    title: 'Pengajuan Lembur Baru',
    description: (employeeName, date, duration) =>
      `${employeeName || 'Karyawan'} mengajukan lembur ${date || ''}${duration ? ` selama ${duration} jam` : ''}.`
  },
  overtime_approved: {
    title: 'Lembur Disetujui',
    description: (employeeName, date, note) =>
      `Lembur ${employeeName || 'Kamu'} pada ${date || ''} telah disetujui${note ? `. Catatan: ${note}` : '.'}`
  },
  overtime_rejected: {
    title: 'Lembur Ditolak',
    description: (employeeName, date, note) =>
      `Lembur ${employeeName || 'Kamu'} pada ${date || ''} ditolak${note ? `. Catatan: ${note}` : '.'}`
  },
  ap_reminder: {
    title: 'Pengingat Jatuh Tempo Utang',
    description: (orderNumber, classification, outstanding) =>
      `PO ${orderNumber || ''} (${classification}) — outstanding Rp ${Number(outstanding || 0).toLocaleString('id-ID')}.`
  }
}

const createNotification = async ({
  type,
  store,
  referenceId,
  referenceType,
  params = [],
  createdBy
}) => {
  try {
    const config = notificationTypes[type]
    if (!config) return null

    const title = config.title
    const description =
      typeof config.description === 'function'
        ? config.description(...params)
        : config.description

    const notification = await db.notification.create({
      store: store || null,
      type,
      title,
      description,
      referenceId,
      referenceType,
      createdBy
    })

    if (store) {
      emitNotification(store, notification)
    }

    return notification
  } catch (error) {
    console.error('Error creating notification:', error)
    return null
  }
}

module.exports = { createNotification, notificationTypes }
