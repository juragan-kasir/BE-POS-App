'use strict'

// A demo asked for on the website (B52). The raw token exists only in the
// email; the row keeps its sha256.
//   PENDING  email not verified yet
//   WAITING  verified, but every demo place is taken
//   APPROVED has a place; the account is being made (or that was interrupted)
//   ACTIVE   the demo account exists
module.exports = (sequelize, DataTypes) =>
  sequelize.define(
    'demoSignup',
    {
      businessType: { allowNull: false, type: DataTypes.STRING(20) },
      businessName: { allowNull: false, type: DataTypes.STRING(100) },
      fullName: { allowNull: false, type: DataTypes.STRING(100) },
      email: { allowNull: false, type: DataTypes.STRING(100) },
      phone: { allowNull: false, type: DataTypes.STRING(20) },
      modules: { type: DataTypes.JSONB },
      lang: {
        allowNull: false,
        type: DataTypes.STRING(2),
        defaultValue: 'id'
      },
      status: {
        allowNull: false,
        type: DataTypes.STRING(10),
        defaultValue: 'PENDING'
      },
      tokenHash: { allowNull: false, type: DataTypes.STRING(64) },
      tokenExpiresAt: { allowNull: false, type: DataTypes.DATE },
      tenantId: { type: DataTypes.INTEGER }
    },
    {
      freezeTableName: true,
      modelName: 'demoSignup',
      tableName: 'demo_signup'
    }
  )
