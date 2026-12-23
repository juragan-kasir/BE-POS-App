'use strict'

// Owner accounts before and after their tenant has an outlet (see
// utils/firstOutletOwner for the rule). No authorization import here:
// utils/authorization needs this file through utils/moduleGate.
const { Op } = require('sequelize')
const db = require('../db/models')

const isStorelessAdmin = (user) => user?.roleType === 'admin' && user.store == null

const ownerRoleId = async (transaction) => {
  const role = await db.role.findOne({
    where: { roleType: 'super_admin', store: null },
    order: [['id', 'ASC']],
    attributes: ['id'],
    transaction
  })
  return role?.id ?? null
}

const bindOwners = async (userIds, storeId, transaction) => {
  const roleId = await ownerRoleId(transaction)
  const [count] = await db.user.update(
    { store: storeId, roleType: 'super_admin', ...(roleId ? { roleId } : {}) },
    { where: { id: { [Op.in]: userIds }, roleType: 'admin', store: null }, transaction }
  )
  return count
}

// The tenant's first outlet becomes the home outlet of every owner who is
// still waiting for one, whoever created it (an owner, a co-owner or the
// Console). Owners who already have a home outlet are not touched.
const bindTenantOwners = async ({ tenantId, storeId, transaction }) => {
  const owners = await db.tenantMembership.findAll({
    where: { tenantId, role: 'tenant_admin', status: 'ACTIVE' },
    attributes: ['userId'],
    raw: true,
    transaction
  })
  return owners.length ? bindOwners(owners.map((m) => m.userId), storeId, transaction) : 0
}

// Account fields of an owner. Without an outlet the account must be a
// store-less `admin`: `super_admin` without a store is the platform admin.
const ownerAccountFields = async (storeId, transaction) => ({
  roleType: storeId ? 'super_admin' : 'admin',
  roleId: await ownerRoleId(transaction),
  userType: 'admin',
  store: storeId ?? null
})

// The tenant of an owner who has no outlet yet, else null.
const tenantOfStorelessOwner = async (user, options = {}) => {
  if (!isStorelessAdmin(user)) return null
  const membership = await db.tenantMembership.findOne({
    where: { userId: user.id, role: 'tenant_admin', status: 'ACTIVE' },
    attributes: ['tenantId'],
    order: [['id', 'ASC']]
  })
  return membership ? db.tenant.findByPk(membership.tenantId, options) : null
}

module.exports = { isStorelessAdmin, bindOwners, bindTenantOwners, ownerAccountFields, tenantOfStorelessOwner }
