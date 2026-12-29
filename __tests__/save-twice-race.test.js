process.env.NODE_ENV = 'test'
process.env.VERCEL = 'true'

const request = require('supertest')
const { signSessionToken } = require('../test-helpers/authSession')
const app = require('../api/index')
const db = require('../db/models')

const JWT_SECRET = process.env.JWT_SECRET_KEY || 'secret-key-user'
const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`

// The controllers check the name and then insert; five saves at the same
// moment used to pass that check together (POS-APP qa/e2e aturan-balapan).
describe('the same record saved five times at once is stored once', () => {
  let tenant, store, user, token, category

  beforeAll(async () => {
    tenant = await db.tenant.create({ code: `twice-${tag}`, name: 'Twice' })
    user = await db.user.create({ userName: `twice_${tag}`, email: `twice_${tag}@test.com`, password: 'x', fullName: 'Twice', roleType: 'super_admin', userType: 'super_admin', status: 'active' })
    store = await db.location.create({ name: `Twice ${tag}`, status: 'active', phoneNumber: '081234567890', email: `twice_${tag}@test.com`, tenantId: tenant.id, createdBy: user.id })
    await user.update({ store: store.id })
    token = await signSessionToken({ id: user.id, userName: user.userName, roleType: 'super_admin', userType: 'super_admin', store: store.id }, JWT_SECRET)
    category = await db.category.create({ name: `Base ${tag}`, value: `base-${tag}`, status: 'active' })
    await db.category_store.create({ category: category.id, store: store.id })
  })

  const FORMS = {
    category: ['/category/add-new-category', () => ({ name: `Minuman ${tag}`, status: 'active', store: [store.id] }), 'name'],
    product: ['/product/add-product', () => ({ nameProduct: `Kopi ${tag}`, category: category.id, price: 5000, costPrice: 0, status: 'active', stores: [store.id] }), 'nameProduct'],
    ingredient: ['/ingredient/add', () => ({ name: `Gula ${tag}`, store: store.id, unit: 'kg', baseUnit: 'gram', conversionFactor: 1000, status: 'active' }), 'name'],
    supplier: ['/supplier', () => ({ name: `Pasar ${tag}`, store: [store.id], phone: '081200000001', status: 'active' }), 'name'],
    table: ['/table/create', () => ({ name: `M1 ${tag}`, store: store.id, capacity: 4 }), 'name'],
    account: ['/accounting/accounts', () => ({ store: store.id, code: tag, name: `Akun ${tag}`, type: 'asset', normalBalance: 'debit' }), 'name']
  }

  afterAll(async () => {
    await db.product_store.destroy({ where: { store: store.id }, force: true })
    await db.category_store.destroy({ where: { store: store.id }, force: true })
    for (const [name, [, , field]] of Object.entries(FORMS).reverse()) {
      const { Op } = db.Sequelize
      await db[name].destroy({ where: { [field]: { [Op.like]: `%${tag}` } }, force: true })
    }
    await db.account.destroy({ where: { store: store.id }, force: true })
    await db.sequelize.query('DELETE FROM auth_session WHERE "userId" = :id', { replacements: { id: user.id } }).catch(() => {})
    await user.update({ store: null })
    await store.destroy({ force: true })
    await user.destroy({ force: true }).catch(() => {})
    await tenant.destroy({ force: true }).catch(() => {})
  })

  const save = (url, body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body)

  test.each(Object.keys(FORMS))('%s', async (name) => {
    const [url, body, field] = FORMS[name]
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => save(url, body())))
    const statuses = answers.map((r) => r.status)
    expect(statuses.filter((s) => s < 300)).toHaveLength(1)
    expect(statuses.filter((s) => s >= 500)).toEqual([])
    expect(await db[name].count({ where: { [field]: body()[field] } })).toBe(1)
  })

  test('the lease is gone with the answer: a refused form can be corrected and saved at once', async () => {
    const wrong = await save('/table/create', { name: `M2 ${tag}`, store: store.id, capacity: 4 })
    expect(wrong.status).toBe(201)
    const again = await save('/table/create', { name: `M2 ${tag}`, store: store.id, capacity: 4 })
    expect([again.status, again.body.code]).toEqual([400, undefined]) // the name check, not SAVE_IN_PROGRESS
    const [rows] = await db.sequelize.query("SELECT count(*)::int AS n FROM scheduler_lock WHERE name LIKE 'save:table:%'")
    expect(rows[0].n).toBe(0)
  })
  test.each(['ingredient', 'supplier'])('%s: a second click just after the first answered is refused too', async (name) => {
    const [url, body, field] = FORMS[name]
    const own = { ...body(), [field]: `Klik ${tag}`, ...(name === 'supplier' && { phone: '081200000002' }) }
    expect((await save(url, own)).status).toBeLessThan(300)
    const second = await save(url, own)
    expect([second.status, second.body.code]).toEqual([409, 'SAVE_IN_PROGRESS'])
    expect((await save(url, { ...own, [field]: `Klik lain ${tag}`, ...(name === 'supplier' && { phone: '081200000003' }) })).status).toBeLessThan(300)
  })
})
