'use strict'

// VC-01 G1: a provision request carries a one-time password in its 201
// response. A retried request with the same Idempotency-Key must replay the
// created ids answered as `credentialsShown: true` WITHOUT ever persisting or
// re-emitting the credential — so only the ids and a payload hash are stored.
module.exports = (sequelize, DataTypes) => {
  const ProvisioningIdempotency = sequelize.define(
    'provisioningIdempotency',
    {
      id: {
        allowNull: false,
        autoIncrement: true,
        primaryKey: true,
        type: DataTypes.INTEGER
      },
      idempotencyKey: {
        type: DataTypes.STRING(255),
        allowNull: false,
        unique: true
      },
      // sha256(normalized payload): same key + same hash = replay; same key +
      // different hash = IDEMPOTENCY_MISMATCH.
      requestHash: {
        type: DataTypes.STRING(64),
        allowNull: false
      },
      tenantId: { type: DataTypes.INTEGER, allowNull: false },
      outletId: { type: DataTypes.INTEGER, allowNull: false },
      ownerId: { type: DataTypes.INTEGER, allowNull: false }
    },
    {
      paranoid: false,
      freezeTableName: true,
      modelName: 'provisioningIdempotency',
      tableName: 'provisioning_idempotency'
    }
  )

  return ProvisioningIdempotency
}
