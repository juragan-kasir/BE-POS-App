process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// Buying, receiving, returning, counting and producing for a branch by the
// owner of several outlets who picked no store: the document's own outlet must
// be used, never the first outlet of the owner.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const S = Date.now()
let a, b, owner, foreignOwner, tokens, supplier, ingA, ingB, product

const as = (who, method, url, body) => {
  const r = request(app)[method](url).set('Cookie', `token=${tokens[who]}`).set('Authorization', `Bearer ${tokens[who]}`)
  return body ? r.send(body) : r
}
const user = (name, store) =>
  db.user.create({ userName: `${name}_${S}`, fullName: name, roleType: 'super_admin', store, password: 'x', status: 'active' })
const token = (u) =>
  signSessionToken({ id: u.id, userName: u.userName, roleType: u.roleType, store: u.store }, JWT_SECRET)

let n = 0
const purchase = async (store, ingredient, qty = 10, status = 'ordered') => {
  const po = await db.purchase_order.create({
    store: store.id, orderNumber: `MOP-${S}-${++n}`, totalAmount: qty * 100, finalAmount: qty * 100,
    status, orderDate: new Date(), paymentMethod: 'cash', createdBy: owner.id
  })
  const item = await db.purchase_order_item.create({
    purchaseOrder: po.id, ingredient: ingredient.id, ingredientName: ingredient.name, supplier: supplier.id,
    quantity: qty, unit: 'pcs', price: 100, total: qty * 100, receivedQuantity: 0, conversionToBase: 1
  })
  return { po, item }
}
const receive = (who, po, item, ingredient, qty) =>
  as(who, 'post', '/goods-receipt/create', {
    purchaseOrderId: po.id,
    supplier: supplier.id,
    items: [{
      purchaseOrderItem: item.id, ingredient: ingredient.id, ingredientName: ingredient.name,
      qtyReceived: qty, unit: 'pcs', price: 100
    }]
  })
const stock = async (row) => Number((await row.reload()).stock)

beforeAll(async () => {
  a = await db.location.create(await withTestTenant({ name: `MOP_A_${S}`, timezone: 'Asia/Jakarta', status: 'active' }))
  b = await db.location.create(await withTestTenant({ name: `MOP_B_${S}`, timezone: 'Asia/Jakarta', status: 'active' }))
  const other = await db.tenant.create({ code: `MOP${S}`, name: `MOP other ${S}` })
  const foreign = await db.location.create({ name: `MOP_X_${S}`, timezone: 'Asia/Jakarta', tenantId: other.id })
  owner = await user('mop_owner', a.id)
  foreignOwner = await user('mop_foreign', foreign.id)
  tokens = { owner: await token(owner), foreign: await token(foreignOwner) }
  supplier = await db.supplier.create({ name: `mop-sup-${S}`, store: b.id, tenantId: b.tenantId, status: 'active' })
  const ing = (store, extra) => db.ingredient.create({
    store: store.id, name: `mop-ing-${S}`, unit: 'pcs', stock: 5, minStock: 0, costPrice: 100, status: 'active', supplier: supplier.id, ...extra
  })
  ingA = await ing(a)
  ingB = await ing(b)
  const menu = await db.category.create({ name: `mop-cat-${S}`, status: 'active' })
  product = await db.product.create({ nameProduct: `mop-prod-${S}`, category: menu.id, price: 1000, status: 'active', store: [b.id] })
  await db.product_store.create({ product: product.id, store: b.id })
})

afterAll(async () => {
  await db.sequelize.close()
})

describe('purchase orders of a branch', () => {
  it('open, cancel and delete without picking the branch', async () => {
    const { po } = await purchase(b, ingB, 3, 'pending')
    expect((await as('owner', 'get', `/purchase-order/get-by-id/${po.id}`)).status).toBe(200)
    expect((await as('owner', 'put', `/purchase-order/cancel/${po.id}`)).status).toBe(200)
    const draft = (await purchase(b, ingB, 3, 'draft')).po
    expect((await as('owner', 'delete', `/purchase-order/delete/${draft.id}`)).status).toBe(200)
  })

  it('stay closed to another business', async () => {
    const { po, item } = await purchase(b, ingB, 3)
    expect((await as('foreign', 'get', `/purchase-order/get-by-id/${po.id}`)).status).toBe(404)
    expect((await as('foreign', 'put', `/purchase-order/cancel/${po.id}`)).status).toBe(404)
    expect((await as('foreign', 'delete', `/purchase-order/delete/${po.id}`)).status).toBe(404)
    const before = await stock(ingB)
    expect((await receive('foreign', po, item, ingB, 3)).status).toBe(404)
    expect(await stock(ingB)).toBe(before)
    const paid = await as('foreign', 'post', '/purchase-payment/create', {
      purchaseOrder: po.id, supplier: supplier.id, amount: 100, paymentMethod: 'cash'
    })
    expect([403, 404]).toContain(paid.status)
    expect(await db.purchase_payment.count({ where: { purchaseOrder: po.id } })).toBe(0)
  })
})

describe('goods of a branch', () => {
  it('arrive in the stock of the branch that ordered them', async () => {
    const { po, item } = await purchase(b, ingB, 10)
    const [stockA, stockB] = [await stock(ingA), await stock(ingB)]
    const res = await receive('owner', po, item, ingB, 10)
    expect(res.status).toBe(201)
    expect(await stock(ingB)).toBe(stockB + 10)
    expect(await stock(ingA)).toBe(stockA)
    const receipt = await db.goodsReceipt.findOne({ where: { purchaseOrderId: po.id } })
    expect(Number(receipt.store)).toBe(Number(b.id))
  })

  it('go back to the supplier from the branch that holds them', async () => {
    const { po, item } = await purchase(b, ingB, 10)
    expect((await receive('owner', po, item, ingB, 10)).status).toBe(201)
    const [stockA, stockB] = [await stock(ingA), await stock(ingB)]
    const res = await as('owner', 'post', '/purchase-return/create', {
      purchaseOrder: po.id,
      reason: 'rusak',
      items: [{ ingredientName: ingB.name, ingredient: ingB.id, qty: 4, unit: 'pcs', price: 100 }]
    })
    expect(res.status).toBe(201)
    expect(await stock(ingB)).toBe(stockB - 4)
    expect(await stock(ingA)).toBe(stockA)
    const row = await db.purchase_return.findOne({ where: { purchaseOrder: po.id } })
    expect(Number(row.store)).toBe(Number(b.id))
    const list = await as('owner', 'get', '/purchase-return/get-all?limit=100')
    expect(list.body.data.map((r) => Number(r.id))).toContain(Number(row.id))
  })
})

describe('low stock', () => {
  it('lists branches and orders per branch, never for the first outlet only', async () => {
    const low = (store) => db.ingredient.create({
      store: store.id, name: `mop-low-${S}`, unit: 'pcs', stock: 1, minStock: 5, costPrice: 100, status: 'active', supplier: supplier.id
    })
    const lowA = await low(a)
    const lowB = await low(b)
    const res = await as('owner', 'post', '/stock-history/auto-generate-po', {})
    expect(res.status).toBeLessThan(300)
    const lines = await db.purchase_order_item.findAll({ where: { ingredient: [lowA.id, lowB.id] } })
    const stores = {}
    for (const line of lines) stores[line.ingredient] = Number((await db.purchase_order.findByPk(line.purchaseOrder)).store)
    expect(stores).toEqual({ [lowA.id]: Number(a.id), [lowB.id]: Number(b.id) })
  })
})

describe('stock counts', () => {
  const line = (store) => ({ productId: null, kodeBarang: '-', namaBarang: `hitung ${S}`, satuan: 'pcs', lokasiId: store.id, stokAwalJumlah: 1, stokFisikJumlah: 1 })

  it('belong to the outlet that was counted, and show in the list', async () => {
    const res = await as('owner', 'post', '/stock-opname/create', { auditor: 'x', status: 'draft', items: [line(b)] })
    expect(res.status).toBe(201)
    const row = await db.stockOpname.findOne({ where: { store: b.id }, order: [['id', 'DESC']] })
    expect(row).toBeTruthy()
    const list = await as('owner', 'get', '/stock-opname/get-all?limit=100')
    expect(list.body.data.map((r) => Number(r.id))).toContain(Number(row.id))
  })

  it('refuse two outlets in one count', async () => {
    const res = await as('owner', 'post', '/stock-opname/create', { auditor: 'x', status: 'draft', items: [line(a), line(b)] })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('STORE_REQUIRED')
  })
})

describe('new documents without an outlet', () => {
  it('are refused, and accepted once it is named', async () => {
    const production = { productItemId: product.id, plannedQty: 2, status: 'draft' }
    const wish = { requestedBy: 'x', items: [{ ingredient: ingB.id, ingredientName: ingB.name, qty: 1, unit: 'pcs' }] }
    for (const [url, body] of [['/production-order/create', production], ['/goods-request/create', wish]]) {
      const res = await as('owner', 'post', url, body)
      expect([url, res.status, res.body.code]).toEqual([url, 400, 'STORE_REQUIRED'])
      const named = await as('owner', 'post', url, { ...body, store: b.id })
      expect([url, named.status]).toEqual([url, 201])
    }
    const list = await as('owner', 'get', '/production-order/get-all?limit=100')
    expect(list.body.data.some((r) => Number(r.store) === Number(b.id))).toBe(true)
  })
})
