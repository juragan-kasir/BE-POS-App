process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')
const { withTestTenant } = require('../test-helpers/fixtures')

// An owner with several outlets who picks no store ("Semua Toko") must see all
// of their outlets: these reads used to answer with the first outlet only, and
// opening, editing or approving a row of another branch gave 404.

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const S = Date.now()
const DAY = '2026-12-20'
let a, b, foreign, owner, foreignOwner, adminB
let tokens
let categoryA, categoryB, expA, expB, expForeign, ingA, ingB, bomB, product
let registerB

const as = (who, method, url, body) => {
  const r = request(app)[method](url).set('Cookie', `token=${tokens[who]}`).set('Authorization', `Bearer ${tokens[who]}`)
  return body ? r.send(body) : r
}
const user = (name, roleType, store) =>
  db.user.create({ userName: `${name}_${S}`, fullName: name, roleType, store, password: 'x', status: 'active' })
const token = (u) =>
  signSessionToken({ id: u.id, userName: u.userName, roleType: u.roleType, store: u.store }, JWT_SECRET)
const expense = (store, category, amount, extra = {}) =>
  db.expense.create({
    store,
    category,
    expenseNumber: `MO-${S}-${store}-${amount}`,
    description: `mo ${amount}`,
    amount,
    date: new Date(`${DAY}T05:00:00Z`),
    paymentMethod: 'bank',
    status: 'approved',
    isActive: true,
    ...extra
  })

beforeAll(async () => {
  a = await db.location.create(await withTestTenant({ name: `MO_A_${S}`, timezone: 'Asia/Jakarta' }))
  b = await db.location.create(await withTestTenant({ name: `MO_B_${S}`, timezone: 'Asia/Jakarta' }))
  const other = await db.tenant.create({ code: `MO${S}`, name: `MO other ${S}` })
  foreign = await db.location.create({ name: `MO_X_${S}`, timezone: 'Asia/Jakarta', tenantId: other.id })
  owner = await user('mo_owner', 'super_admin', a.id)
  foreignOwner = await user('mo_foreign', 'super_admin', foreign.id)
  adminB = await user('mo_admin_b', 'admin', b.id)
  tokens = { owner: await token(owner), foreign: await token(foreignOwner), adminB: await token(adminB) }

  categoryA = await db.expense_category.create({ store: a.id, name: `Gas ${S}`, status: 'active' })
  categoryB = await db.expense_category.create({ store: b.id, name: `Gas ${S}`, status: 'active' })
  expA = await expense(a.id, categoryA.id, 11000)
  expB = await expense(b.id, categoryB.id, 22000)
  expForeign = await expense(foreign.id, null, 99000)
  ingA = await db.ingredient.create({ store: a.id, name: `mo-ing-a-${S}`, unit: 'pcs', stock: 5, costPrice: 100, status: 'active' })
  ingB = await db.ingredient.create({ store: b.id, name: `mo-ing-b-${S}`, unit: 'pcs', stock: 5, costPrice: 200, status: 'active' })
  const menu = await db.category.create({ name: `mo-cat-${S}`, status: 'active' })
  product = await db.product.create({ nameProduct: `mo-prod-${S}`, category: menu.id, price: 1000, status: 'active', store: [b.id] })
  await db.product_store.create({ product: product.id, store: b.id })
  bomB = await db.bom_header.create({ store: b.id, productId: product.id, name: `mo-bom-${S}`, totalQty: 1, status: 'active' })
  await db.bom_line.create({ bomHeaderId: bomB.id, ingredientId: ingB.id, qty: 1, unit: 'pcs' })
  registerB = await db.cashRegister.create({
    store: b.id, user: adminB.id, openingBalance: 100000, status: 'open', openedAt: new Date(Date.now() - 3600e3)
  })
})

afterAll(async () => {
  await db.sequelize.close()
})

describe('expenses with no store picked', () => {
  const list = (who, q = '') => as(who, 'get', `/expense/get-all?store=&search=${encodeURIComponent('mo ')}&limit=100${q}`)
  const ids = (res) => res.body.data.map((e) => Number(e.id))

  it('lists every outlet of the business, with its name, and nobody else', async () => {
    const res = await list('owner')
    expect(res.status).toBe(200)
    expect(ids(res)).toEqual(expect.arrayContaining([Number(expA.id), Number(expB.id)]))
    expect(ids(res)).not.toContain(Number(expForeign.id))
    expect(res.body.data.find((e) => Number(e.id) === Number(expB.id)).storeData.name).toBe(b.name)
  })

  it('still narrows to the outlet that is asked for', async () => {
    const res = await as('owner', 'get', `/expense/get-all?store=${b.id}&limit=100`)
    expect(ids(res)).toContain(Number(expB.id))
    expect(ids(res)).not.toContain(Number(expA.id))
  })

  it('an outlet admin still sees only their own outlet', async () => {
    const res = await list('adminB')
    expect(ids(res)).toContain(Number(expB.id))
    expect(ids(res)).not.toContain(Number(expA.id))
  })

  it('filters by category across outlets using the key the screen sends', async () => {
    const res = await list('owner', `&categoryId=${categoryA.id}`)
    expect(ids(res).sort()).toEqual([Number(expA.id), Number(expB.id)].sort())
  })

  it('totals every outlet', async () => {
    const q = `startDate=${DAY}&endDate=${DAY}`
    const total = async (store) =>
      Number((await as('owner', 'get', `/expense/get-summary?store=${store}&${q}`)).body.data.total)
    const all = await total('')
    expect(await total(a.id)).toBe(11000)
    expect(await total(b.id)).toBe(22000)
    expect(all).toBeGreaterThanOrEqual(33000)
  })

  it('opens and edits an expense of another branch, even with the home store in the body', async () => {
    expect((await as('owner', 'get', `/expense/get-by-id/${expB.id}`)).status).toBe(200)
    const res = await as('owner', 'put', `/expense/edit/${expB.id}`, { store: a.id, notes: 'dicek' })
    expect(res.status).toBe(200)
    await expB.reload()
    expect(expB.notes).toBe('dicek')
    expect(Number(expB.store)).toBe(Number(b.id))
  })

  it('approves a pending expense of another branch', async () => {
    const pending = await expense(b.id, categoryB.id, 33000, { status: 'pending' })
    expect((await as('owner', 'put', `/expense/approve/${pending.id}`)).status).toBe(200)
    await pending.reload()
    expect(pending.status).toBe('approved')
  })

  it("never opens or edits another business's expense", async () => {
    expect((await as('foreign', 'get', `/expense/get-by-id/${expB.id}`)).status).toBe(404)
    expect((await as('foreign', 'put', `/expense/edit/${expB.id}`, { notes: 'x' })).status).toBe(404)
    expect((await as('foreign', 'delete', `/expense/delete/${expB.id}`)).status).toBe(404)
  })
})

describe('writing an expense', () => {
  const body = (extra) => ({ categoryId: categoryA.id, amount: 5000, description: 'tulis', status: 'approved', paymentMethod: 'bank', ...extra })

  it('is refused when the owner of several outlets names none', async () => {
    const res = await as('owner', 'post', '/expense/add', body())
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('STORE_REQUIRED')
    expect((await as('owner', 'post', '/expense/bulk-create', { items: [body()] })).status).toBe(400)
  })

  it('goes to the named outlet, also row by row in a bulk entry', async () => {
    expect((await as('owner', 'post', '/expense/add', body({ store: b.id, amount: 5001 }))).status).toBe(201)
    const res = await as('owner', 'post', '/expense/bulk-create', {
      items: [body({ store: a.id, amount: 5002 }), body({ store: b.id, amount: 5003 })]
    })
    expect(res.status).toBe(201)
    const rows = await db.expense.findAll({ where: { amount: [5001, 5002, 5003], store: [a.id, b.id] }, order: [['amount', 'ASC']] })
    expect(rows.map((r) => Number(r.store))).toEqual([b.id, a.id, b.id].map(Number))
  })

  it('refuses a bulk row for another business, and writes none of the rows', async () => {
    const res = await as('owner', 'post', '/expense/bulk-create', {
      items: [body({ store: a.id, amount: 5004 }), body({ store: foreign.id, amount: 5005 })]
    })
    expect(res.status).toBe(403)
    expect(await db.expense.count({ where: { amount: [5004, 5005], store: [a.id, foreign.id] } })).toBe(0)
  })

  it('an outlet admin needs no store and cannot name another one', async () => {
    expect((await as('adminB', 'post', '/expense/add', body({ amount: 5006 }))).status).toBe(201)
    expect(await db.expense.count({ where: { amount: 5006, store: b.id } })).toBe(1)
    expect((await as('adminB', 'post', '/expense/bulk-create', { items: [body({ store: a.id })] })).status).toBe(403)
  })
})

describe('ingredients, recipes, drawer, books and dashboard with no store picked', () => {
  it('lists the ingredients of every outlet and opens, adjusts one of a branch', async () => {
    const res = await as('owner', 'get', `/ingredient/get-all?search=mo-ing&limit=100`)
    const names = res.body.data.map((i) => i.name)
    expect(names).toEqual(expect.arrayContaining([ingA.name, ingB.name]))
    expect((await as('owner', 'get', `/ingredient/get-by-id/${ingB.id}`)).status).toBe(200)
    const adjusted = await as('owner', 'put', `/ingredient/adjust-stock/${ingB.id}`, { type: 'add', quantity: 2 })
    expect(adjusted.status).toBe(200)
    await ingB.reload()
    expect(Number(ingB.stock)).toBe(7)
    expect((await as('foreign', 'put', `/ingredient/adjust-stock/${ingB.id}`, { type: 'add', quantity: 2 })).status).toBe(404)
  })

  it('lists and opens the recipe of a branch', async () => {
    const res = await as('owner', 'get', `/bom/get-all?search=mo-prod-${S}`)
    expect(res.body.data.map((x) => Number(x.id))).toEqual([Number(bomB.id)])
    expect((await as('owner', 'get', `/bom/get-by-id/${bomB.id}`)).status).toBe(200)
    expect((await as('foreign', 'get', `/bom/get-by-id/${bomB.id}`)).status).toBe(404)
  })

  it('shows the shifts of every outlet', async () => {
    const res = await as('owner', 'get', '/cash-register/history?search=mo_admin_b&limit=100')
    expect(res.body.data.map((r) => Number(r.id))).toContain(Number(registerB.id))
  })

  it('trial balance and dashboard hold the figures of a branch', async () => {
    const q = 'startDate=2031-03-01&endDate=2031-03-01'
    const { createJournalEntry, findOrCreateAccount } = require('../api/service/accountingService')
    for (const [store, amount] of [[a.id, 1000], [b.id, 2000]]) {
      const cash = await findOrCreateAccount(store, '1000')
      const capital = await findOrCreateAccount(store, '3000')
      await db.sequelize.transaction((transaction) =>
        createJournalEntry({
          store, date: '2031-03-01', description: 'modal', sourceType: 'manual', createdBy: owner.id, transaction,
          lines: [{ account: cash.id, debit: amount, credit: 0 }, { account: capital.id, debit: 0, credit: amount }]
        })
      )
    }
    const debit = async (store) => (await as('owner', 'get', `/accounting/trial-balance?${q}${store ? `&store=${store}` : ''}`)).body.totalDebit
    expect([await debit(a.id), await debit(b.id), await debit()]).toEqual([1000, 2000, 3000])

    await expense(b.id, categoryB.id, 77000, { date: new Date('2031-03-01T05:00:00Z') })
    const spent = async (store) =>
      Number((await as('owner', 'get', `/pos/dashboard/summary?${q}${store ? `&store=${store}` : ''}`)).body.data.totalExpense)
    expect([await spent(a.id), await spent(b.id), await spent()]).toEqual([0, 77000, 77000])
  })
})

describe('a deleted expense', () => {
  it('leaves the daily report, the cash flow and the open drawer', async () => {
    const at = '2031-04-01'
    const add = (amount) =>
      as('owner', 'post', '/expense/add', { store: b.id, categoryId: categoryB.id, amount, date: at, status: 'approved', paymentMethod: 'cash' })
    await add(40000)
    const wrong = await add(60000)
    const figures = async () => {
      const q = `store=${b.id}&startDate=${at}&endDate=${at}`
      const flow = await as('owner', 'get', `/report/cash-flow?${q}`)
      const daily = await as('owner', 'get', `/report/data/daily?${q}`)
      const drawer = await as('owner', 'get', `/cash-register/history?store=${b.id}`)
      return {
        flow: Number(flow.body.data.pengeluaranExpense),
        daily: Number(daily.body.data.rows[0].operationalExpense),
        drawer: Number(drawer.body.data.find((r) => Number(r.id) === Number(registerB.id)).totalExpenses)
      }
    }
    expect(await figures()).toEqual({ flow: 100000, daily: 100000, drawer: 100000 })
    expect((await as('owner', 'delete', `/expense/delete/${wrong.body.data.id}`)).status).toBe(200)
    expect(await figures()).toEqual({ flow: 40000, daily: 40000, drawer: 40000 })
  })
})
