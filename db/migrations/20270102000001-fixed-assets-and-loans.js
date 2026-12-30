'use strict'

// Batch B50. What the outlet owns for years (fixed_asset) and what it borrowed
// (loan, loan_payment): BR-FIN-016, BR-FIN-019…021. New tables only;
// replay-safe.

const ASSET = 'fixed_asset'
const LOAN = 'loan'
const PAYMENT = 'loan_payment'

module.exports = {
  async up(queryInterface, Sequelize) {
    const q = (sql) => queryInterface.sequelize.query(sql)
    const fk = (model) => ({
      allowNull: false,
      type: Sequelize.INTEGER,
      references: { model, key: 'id' },
      onUpdate: 'CASCADE',
      onDelete: 'RESTRICT'
    })
    const money = (rest = {}) => ({ type: Sequelize.DECIMAL(15, 2), ...rest })
    const place = (rest = {}) => ({ type: Sequelize.STRING(10), ...rest })
    const required = { allowNull: false }
    const common = () => {
      const stamp = { ...required, type: Sequelize.DATE, defaultValue: Sequelize.literal('CURRENT_TIMESTAMP') }
      return {
        id: { ...required, autoIncrement: true, primaryKey: true, type: Sequelize.INTEGER },
        tenantId: fk('tenant'),
        store: fk('location'),
        date: { ...required, type: Sequelize.DATEONLY },
        status: { ...required, type: Sequelize.STRING(12), defaultValue: 'active' },
        notes: { type: Sequelize.STRING(500) },
        idempotencyKey: { ...required, type: Sequelize.STRING(255) },
        createdBy: { type: Sequelize.INTEGER },
        createdAt: stamp,
        updatedAt: stamp
      }
    }
    const create = async (table, columns, check) => {
      await queryInterface.createTable(table, { ...common(), ...columns })
      await q(`ALTER TABLE "${table}" ADD CONSTRAINT "${table}_values_check" CHECK (${check})`)
      await q(`CREATE UNIQUE INDEX "uq_${table}_store_key" ON "${table}" ("store", "idempotencyKey")`)
    }

    const tables = await queryInterface.showAllTables()
    if (!tables.includes(ASSET)) {
      await create(
        ASSET,
        {
          name: { ...required, type: Sequelize.STRING(100) },
          price: money(required),
          // empty = never written off (land)
          lifeMonths: { type: Sequelize.INTEGER },
          monthsBooked: { ...required, type: Sequelize.INTEGER, defaultValue: 0 },
          paidFrom: place(required),
          disposedDate: { type: Sequelize.DATEONLY },
          proceeds: money(),
          proceedsTo: place()
        },
        `status IN ('active','disposed','cancelled') AND price > 0
         AND ("lifeMonths" IS NULL OR "lifeMonths" BETWEEN 1 AND 240)
         AND "monthsBooked" BETWEEN 0 AND COALESCE("lifeMonths", 0)
         AND "paidFrom" IN ('cash','bank','owner','opening')
         AND (proceeds IS NULL OR proceeds >= 0)
         AND ("proceedsTo" IS NULL OR "proceedsTo" IN ('cash','bank'))`
      )
    }
    if (!tables.includes(LOAN)) {
      await create(
        LOAN,
        {
          lender: { ...required, type: Sequelize.STRING(100) },
          amount: money(required),
          receivedTo: place(required),
          dueDate: { type: Sequelize.DATEONLY }
        },
        `status IN ('active','cancelled') AND amount > 0 AND "receivedTo" IN ('cash','bank','before')`
      )
    }
    if (!tables.includes(PAYMENT)) {
      await create(
        PAYMENT,
        {
          loanId: fk(LOAN),
          principal: money(required),
          interest: money(required),
          paidFrom: place(required)
        },
        `status IN ('active','cancelled') AND principal >= 0 AND interest >= 0
         AND principal + interest > 0 AND "paidFrom" IN ('cash','bank')`
      )
      await q(`CREATE INDEX "${PAYMENT}_loan_idx" ON "${PAYMENT}" ("loanId")`)
    }
  },

  async down(queryInterface) {
    await queryInterface.dropTable(PAYMENT)
    await queryInterface.dropTable(LOAN)
    await queryInterface.dropTable(ASSET)
  }
}
