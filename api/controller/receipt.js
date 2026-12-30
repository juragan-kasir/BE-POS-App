const db = require('../../db/models')
const { recordAudit, AUDIT_ACTIONS } = require('../../utils/auditLog')
const { STORE_CREDIT } = require('../service/canonicalPayment')
const { orderDebt } = require('../service/storeCreditService')

const receiptController = {
  async getOrderReceipt(req, res) {
    try {
      const { orderId } = req.params
      const store = req.storeId || req.cookies.store || req.user?.store

      const order = await db.order.findOne({
        where: { id: orderId, ...(store ? { store } : {}) },
        include: [
          {
            model: db.order_item,
            as: 'items'
          },
          {
            model: db.location,
            as: 'storeData',
            attributes: ['id', 'name', 'address', 'phoneNumber']
          },
          {
            model: db.transaction,
            as: 'transactions',
            attributes: ['id', 'amount', 'typePayment', 'cashReceived', 'changeGiven']
          }
        ]
      })

      if (!order) {
        return res
          .status(404)
          .json({ success: false, message: 'Order not found' })
      }

      await recordAudit({
        req,
        action: AUDIT_ACTIONS.RECEIPT_READ,
        entity: 'order',
        entityId: Number(order.id),
        description: `Receipt read for order ${order.orderNumber || order.id}`,
        storeId: req.storeId ?? req.user?.store ?? store
      })

      // What the customer handed over lives on the payment rows, not on the
      // order. Only money in counts: refunds are negative rows. A split bill
      // may mix cash (tender recorded) and non-cash (amount only).
      const payments = (order.transactions || []).filter((row) => Number(row.amount) > 0)
      const changeAmount = payments.reduce((sum, row) => sum + Number(row.changeGiven || 0), 0)
      const cashAmount = payments.reduce(
        (sum, row) => sum + Number(row.cashReceived ?? row.amount),
        0
      )

      // Kas bon: what was still owed when the sale was made is not money handed over.
      const owed = payments
        .filter((row) => row.typePayment === STORE_CREDIT)
        .reduce((sum, row) => sum + Number(row.amount), 0)
      const debt = owed ? await orderDebt(order) : null

      const receipt = {
        storeName: order.storeData?.name || 'Toko',
        storeAddress: order.storeData?.address || '',
        storePhone: order.storeData?.phoneNumber || '',
        orderNumber: order.orderNumber || `INV-${order.id}`,
        cashier: order.cashierName || '-',
        customer: order.customerName || 'Umum',
        // ISO on purpose: the app formats it in the outlet's own time. A string
        // from toLocaleString() is server time (UTC on Vercel) and unparsable.
        date: order.createdAt ? new Date(order.createdAt).toISOString() : '',
        items: (order.items || []).map((item) => ({
          name: item.productName || '-',
          qty: item.quantity || 0,
          price: item.price || 0,
          total: item.totalPrice || item.quantity * item.price || 0
        })),
        subtotal: order.subTotal || 0,
        discount: order.discountAmount || 0,
        tax: order.taxAmount || 0,
        serviceCharge: order.serviceChargeAmount || 0,
        total: order.totalPrice || order.finalAmount || 0,
        paymentMethod: order.paymentMethodName || order.paymentMethod || order.typePayment || 'Tunai',
        cashAmount: cashAmount - owed,
        changeAmount,
        storeCredit: owed
          ? { amount: owed, downPayment: Number(order.totalPrice) - owed, dueDate: debt?.dueDate ?? null }
          : null,
        footer: 'Terima kasih atas kunjungan Anda'
      }

      return res.status(200).json({
        success: true,
        message: 'Success get receipt data',
        data: receipt
      })
    } catch (error) {
      console.error('Error =>', error)
      return res
        .status(500)
        .json({ success: false, message: 'Internal server error' })
    }
  }
}

module.exports = receiptController
