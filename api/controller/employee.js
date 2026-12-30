const crypto = require('crypto')
const db = require('../../db/models')
const User = db.user
const Location = db.location
const Position = db.position
const Department = db.department
const { Op } = require('sequelize')
const {
  uploadToCloudinaryWithDedup,
  deleteFromCloudinary
} = require('../../utils/cloudinaryStorage')
const { createNotification } = require('../../utils/createNotification')
const { createAudit } = require('../../utils/auditLog')
const { enrichAuditFields } = require('../../utils/auditFields')
const { freeEmployeeNumber } = require('../../utils/employeeNumber')
const {
  syncEmployeeShift,
  validateShiftMembership,
  ShiftAssignmentError
} = require('../../utils/shiftChain')
const { scalarStoreScope } = require('../../utils/tenantScope')
const { authorizedWriteStore, normalizeStoreIds } = require('../../utils/storeValidation')
const { revokeAllUserSessions } = require('../../utils/authorizationContextMiddleware')
const { disconnectUser } = require('../service/socket')

const dateOrNull = (value, fallback) =>
  value === undefined ? fallback : value ? value : null

const parseAccessMenu = (menu) => {
  if (Array.isArray(menu)) return menu
  if (typeof menu === 'string') {
    try {
      return JSON.parse(menu)
    } catch {
      return []
    }
  }
  return []
}

// P0-2: only a global super_admin (no store claim, the rule already used by
// backup.js requireGlobalSuperAdmin and authContext legacySuperAdminScopeOf)
// administers employees across stores or hands out the super_admin role.
// Everyone else, a store-bound super_admin included, is held to its own store.
const isGlobalSuperAdmin = (req) =>
  req.user?.roleType === 'super_admin' && req.user?.store == null

const ownStoreOf = (req) => {
  const store = Number(req.user?.store)
  return Number.isInteger(store) && store > 0 ? store : null
}

// authorizedWriteStore and scalarStoreScope treat every super_admin as global.
// Evaluate a store-bound super_admin with the single-store rule instead.
const asStoreConfined = (req) =>
  req.user?.roleType === 'super_admin' && !isGlobalSuperAdmin(req)
    ? { user: { ...req.user, roleType: 'admin' }, body: req.body, query: req.query }
    : req

const tenantStoreIdsOf = async (storeId) => {
  const home = await Location.findByPk(storeId, { attributes: ['id', 'tenantId'] })
  if (home?.tenantId == null) return [storeId]
  const rows = await Location.findAll({ where: { tenantId: home.tenantId }, attributes: ['id'] })
  return rows.map((row) => Number(row.id))
}

// The outlets whose staff the caller reads and edits: every outlet of the
// business for its recorded owner (ACTIVE owner membership, never the role
// claim alone), otherwise only the caller's own outlet.
const staffStoreIdsOf = async (req) => {
  const ownStore = ownStoreOf(req)
  if (ownStore == null) return []
  const home = await Location.findByPk(ownStore, { attributes: ['id', 'tenantId'] })
  if (home?.tenantId == null) return [ownStore]
  const membership = await db.tenantMembership.findOne({
    where: {
      userId: req.user.id,
      tenantId: home.tenantId,
      role: ['owner', 'tenant_admin'],
      status: 'ACTIVE'
    },
    attributes: ['id']
  })
  return membership ? tenantStoreIdsOf(ownStore) : [ownStore]
}

const employeeScope = async (req, where) => {
  if (req.user?.roleType !== 'super_admin' || isGlobalSuperAdmin(req)) {
    return scalarStoreScope(asStoreConfined(req), where)
  }
  return { ...where, store: await staffStoreIdsOf(req) }
}

// The destination store of an employee write comes from here, never straight
// from body.store. It runs in the controller, after multer and validate(), so
// it also covers multipart and `data`-wrapped bodies: the route-level
// validateStoreAccess runs before both and never sees their store.
const employeeWriteStore = async (req, currentStore = null) => {
  if (isGlobalSuperAdmin(req)) return authorizedWriteStore(req)
  const ownStore = ownStoreOf(req)
  if (ownStore == null) return { ok: false }

  // A tenant owner/admin may place staff at any outlet of ITS tenant, not
  // only at the outlet on its own user row. The writable set comes from the
  // persisted tenant roster (req.storeIds when validateStoreAccess resolved
  // it), never from client input.
  let scope = Array.isArray(req.storeIds)
    ? req.storeIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : []
  if (scope.length === 0) {
    scope = await tenantStoreIdsOf(ownStore)
  }
  if (scope.length === 0) scope = [ownStore]
  if (!scope.includes(ownStore)) scope.push(ownStore)

  const raw =
    req.body?.store !== undefined
      ? req.body.store
      : req.body?.storeId !== undefined
        ? req.body.storeId
        : req.body?.location !== undefined
          ? req.body.location
          : req.query?.store
  if (raw === undefined || raw === null || raw === '' || raw === 'all') {
    // An edit that names no outlet leaves the employee where they are.
    return { ok: true, storeId: currentStore ?? ownStore }
  }
  const requested = normalizeStoreIds(raw)
  if (requested.length === 0 || requested.some((id) => !scope.includes(id))) {
    return { ok: false }
  }
  return { ok: true, storeId: requested[0] }
}

const STORE_DENIED = 'Anda hanya dapat menetapkan karyawan ke toko Anda sendiri'

// P1: store-confined employee reads use the same global/bound distinction as
// P0-2 writes. A location filter is never authority: omitted/null/'' means
// the actor's own store; an explicit value must equal it, otherwise 403
// before any employee row is queried. Arrays/multi-values and malformed
// values fail closed.
const LIST_DENIED = 'Anda hanya dapat mengakses data di toko Anda'

const normalizeLocationFilter = (value) => {
  if (value === undefined || value === null || value === '') return { absent: true }
  if (Array.isArray(value)) return { ok: false }
  const n = typeof value === 'number' ? value : Number(String(value).trim())
  if (!Number.isInteger(n) || n <= 0) return { ok: false }
  return { ok: true, storeId: n }
}

// Same grant rule as auth.js change-profile-user, applied to the RESOLVED
// role: only a global super_admin may assign a super_admin role. An unknown
// roleId is rejected instead of silently falling back to another role.
// R-11: an inactive or draft role cannot be newly granted; a user who
// already holds it keeps it (`currentRoleId`), so re-saving them still works.
const resolveGrantableRole = async (req, roleId, currentRoleId = null) => {
  const role = await db.role.findByPk(roleId)
  if (!role) return { status: 400, message: 'Role tidak ditemukan' }
  if (role.status !== 'active' && Number(roleId) !== Number(currentRoleId)) {
    return { status: 400, message: 'Role tidak aktif dan tidak dapat diberikan' }
  }
  if (role.roleType === 'super_admin' && !isGlobalSuperAdmin(req)) {
    return {
      status: 403,
      message: 'Anda tidak memiliki izin untuk memberikan role Super Admin'
    }
  }
  return { role }
}

// What a cashier needs to sell, plus their own shift and overtime requests;
// owners can change it in Role Management.
const CASHIER_MENU = [
  { menu: '/home', view: true, add: true },
  { menu: '/dashboard-user', view: true },
  { menu: '/cash-register/current', view: true, add: true },
  { menu: '/my-shift', view: true },
  { menu: '/my-overtime', view: true }
]

// The vertical apps have no Role Management, so they send only the account
// type. "admin" maps to the built-in outlet admin role; "kasir" to the
// outlet's cashier role, created on first use (no global one exists). Without
// this the account silently became roleType "user" and could not work a till.
const roleForType = async (req, userType, storeId) => {
  if (userType === 'admin' || userType === 'user') {
    const builtIn = await db.role.findOne({
      where: { roleType: userType, store: null, status: 'active' },
      order: [['id', 'ASC']]
    })
    // Without a seeded built-in role the account still gets the type.
    return builtIn || { id: null, roleType: userType }
  }
  if (userType !== 'kasir' || storeId == null) return null
  const existing = await db.role.findOne({
    where: { roleType: 'kasir', store: storeId, status: 'active' },
    order: [['id', 'ASC']]
  })
  if (existing) return existing
  const taken = await db.role.findOne({ where: { name: 'Kasir', store: storeId } })
  const role = await db.role.create({
    name: taken ? 'Kasir (bawaan)' : 'Kasir',
    roleType: 'kasir',
    store: storeId,
    status: 'active',
    accessMenu: CASHIER_MENU,
    createdBy: req.user?.id ?? null
  })
  createAudit(req, 'create', 'role', role.id, `Created role: ${role.id}`)
  return role
}

exports.addEmployee = async (req, res) => {
  const body = req.body
  const imageFile = req.files?.['image']?.[0]
  const documentFiles = req.files?.['documents'] || []

  try {
    if (body?.status !== 'draft' && (!body?.password || !body?.userName)) {
      return res.status(400).json({
        success: false,
        message: 'User Name dan Password wajib diisi'
      })
    }

    // P0-2: authorize the destination store and the role before any lookup,
    // upload or write.
    const destination = await employeeWriteStore(req)
    if (!destination.ok) {
      return res.status(403).json({ success: false, message: STORE_DENIED })
    }

    if (body?.shift) {
      if (destination.storeId == null) {
        return res.status(403).json({
          success: false,
          message: 'Tetapkan toko karyawan sebelum memilih shift'
        })
      }
      const check = await validateShiftMembership({
        shiftId: body.shift,
        storeId: destination.storeId
      })
      if (!check.ok) {
        return res.status(check.status).json({
          success: false,
          message: check.message
        })
      }
    }

    let role = null
    if (body?.roleId) {
      const grant = await resolveGrantableRole(req, body.roleId)
      if (!grant.role) {
        return res
          .status(grant.status)
          .json({ success: false, message: grant.message })
      }
      role = grant.role
    } else {
      role =
        (await roleForType(req, body?.userType, destination.storeId)) ||
        (await db.role.findOne({ where: { roleType: 'user' } }))
    }

    const userName = body?.userName || null
    const password = body?.password || null

    const existingUser = await User.findOne({
      paranoid: false,
      where: {
        [Op.or]: [
          ...(body?.userName ? [{ userName: body.userName }] : []),
          ...(body?.email ? [{ email: body.email }] : [])
        ]
      }
    })

    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: 'Username atau Email sudah terdaftar'
      })
    }

    if (body?.email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
      if (!emailRegex.test(body.email)) {
        return res.status(400).json({
          success: false,
          message: 'Format email tidak valid'
        })
      }
    }

    const employeeID = body?.employeeID || body?.employeeId
    if (employeeID) {
      const existingEmployeeID = await User.findOne({
        where: { employeeID },
        paranoid: false
      })
      if (existingEmployeeID) {
        return res.status(409).json({
          success: false,
          message: 'Employee ID sudah digunakan'
        })
      }
    }

    if (body?.phoneNumber) {
      const existingPhone = await User.findOne({
        where: { phoneNumber: body.phoneNumber }
      })
      if (existingPhone) {
        return res.status(409).json({
          success: false,
          message: 'Nomor telepon sudah digunakan'
        })
      }
    }

    let imageUrl = null
    if (imageFile) {
      const { url } = await uploadToCloudinaryWithDedup(
        imageFile.path,
        'pos-app-users'
      )
      const duplicate = await User.findOne({
        where: { image: url }
      })
      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: 'Gambar sudah digunakan oleh karyawan lain'
        })
      }
      imageUrl = url
    }

    let documentUrls = []
    if (documentFiles.length > 0) {
      for (const doc of documentFiles) {
        const { url } = await uploadToCloudinaryWithDedup(
          doc.path,
          'pos-app-documents'
        )
        documentUrls.push(url)
      }
    }

    const employeeId =
      body?.employeeID ||
      body?.employeeId ||
      (await freeEmployeeNumber())

    const isDraft = (body?.status || 'active') === 'draft'
    const draftSuffix = isDraft ? `draft-${employeeId}` : null
    const draftPassword = isDraft ? crypto.randomBytes(32).toString('hex') : null

    const createUser = await User.create({
      image: imageUrl,
      roleType: role?.roleType || 'user',
      roleId: role?.id || null,
      userType: 'user',
      fullName: body?.fullName || draftSuffix || '',
      userName: userName || draftSuffix || '',
      password: password || draftPassword || '',
      // NULL, not '': the column is unique, so '' fits only one account.
      email: body?.email || (isDraft ? `${draftSuffix}@placeholder.local` : null),
      address: body?.address || '',
      gender: body?.gender || '',
      phoneNumber: body?.phoneNumber || '',
      employeeID: employeeId,
      department: body?.department || '',
      departmentId: body?.departmentId || null,
      employmentType: body?.employmentType || '',
      startDate: body?.startDate || null,
      dateOfBirth: body?.dateOfBirth || null,
      placeOfBirth: body?.placeOfBirth || '',
      status: isDraft ? 'draft' : body?.status || 'active',
      disabledAt: isDraft ? new Date() : null,
      store: destination.storeId || null,
      shift: body?.shift ? Number(body.shift) : null,
      position: body?.position || null,
      accessMenu: body?.accessMenu ? parseAccessMenu(body.accessMenu) : null,
      contractDuration: body?.contractDuration || null,
      endDate: body?.endDate || null,
      monthlySalary: body?.monthlySalary || null,
      dailySalary: body?.dailySalary || null,
      overtimeRate: body?.overtimeRate || 0,
      documents: documentUrls.length > 0 ? JSON.stringify(documentUrls) : null,
      createdBy: req.user?.id || null
    })

    if (body?.shift) {
      await syncEmployeeShift({
        userId: createUser.id,
        newShiftId: Number(body.shift)
      })
    }

    createAudit(
      req,
      'create',
      'employee',
      createUser.id,
      `Created employee: ${createUser.id}`
    )

    const result = createUser.toJSON()
    delete result.password

    createNotification({
      type: 'employee_created',
      store: createUser.store,
      referenceId: createUser.id,
      referenceType: 'employee',
      params: [req.body.fullName],
      createdBy: req.user?.fullName || 'System'
    }).catch(console.error)

    return res.status(200).json({
      success: true,
      message: 'Karyawan berhasil ditambahkan',
      data: result
    })
  } catch (error) {
    if (error instanceof ShiftAssignmentError) {
      return res.status(error.status).json({
        success: false,
        message: error.message
      })
    }
    console.error('Error add employee:', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

// Salary is payroll data: only admins see it. A kasir/staff account can still
// list colleagues (e.g. shift pickers) but never their pay.
const SALARY_FIELDS = ['monthlySalary', 'dailySalary', 'overtimeRate']
const STAFF_VISIBLE_FIELDS = [
  'id',
  'image',
  'roleType',
  'roleId',
  'userType',
  'fullName',
  'userName',
  'employeeID',
  'department',
  'departmentId',
  'employmentType',
  'startDate',
  'endDate',
  'status',
  'store',
  'shift',
  'position',
  'gender',
  'createdAt',
  'updatedAt',
  'createdBy',
  'modifiedBy'
]
const hiddenEmployeeFields = (req) =>
  ['admin', 'super_admin'].includes(req.user?.roleType)
    ? ['password']
    : ['password', ...SALARY_FIELDS]
const employeeReadAttributes = (req) =>
  ['admin', 'super_admin'].includes(req.user?.roleType)
    ? { exclude: hiddenEmployeeFields(req) }
    : STAFF_VISIBLE_FIELDS

exports.getAllEmployee = async (req, res) => {
  try {
    const {
      page: rawPage = 1,
      limit: rawLimit = 10,
      search,
      status,
      location: rawLocation,
      store: rawStore
    } = req.query
    // `store` is accepted as an alias for `location` so this endpoint matches
    // the rest of the API (expense/attendance/shift all use `store`).
    const location = rawLocation ?? rawStore
    const page = Math.max(1, parseInt(rawPage) || 1)
    const limit = Math.max(1, Math.min(100, parseInt(rawLimit) || 10))
    const offset = (page - 1) * limit

    const whereCondition = { userType: 'user' }

    if (status) {
      whereCondition.status = status
    }

    if (search) {
      whereCondition[Op.or] = [
        { fullName: { [Op.iLike]: `%${search}%` } },
        { email: { [Op.iLike]: `%${search}%` } },
        { userName: { [Op.iLike]: `%${search}%` } }
      ]
    }

    // P1: list confinement. Global super_admin keeps unrestricted behavior
    // (explicit location honored as a filter). Confined actors (admin +
    // store-bound super_admin, plus any other non-global role reaching this
    // route) default to their own store; location can select another outlet of
    // the same tenant for its owner only (staffStoreIdsOf), never beyond it. validateStoreAccess does not inspect
    // query.location, so the check lives here before any employee query.
    if (isGlobalSuperAdmin(req)) {
      if (location) {
        whereCondition.store = location
      }
    } else {
      const ownStore = ownStoreOf(req)
      if (ownStore == null) {
        return res.status(403).json({ success: false, message: LIST_DENIED })
      }
      const normalized = normalizeLocationFilter(location)
      if (normalized.absent) {
        whereCondition.store = ownStore
      } else {
        const allowed =
          req.user?.roleType === 'super_admin' ? await staffStoreIdsOf(req) : [ownStore]
        if (!normalized.ok || !allowed.includes(normalized.storeId)) {
          return res.status(403).json({ success: false, message: LIST_DENIED })
        }
        whereCondition.store = normalized.storeId
      }
    }

    const [employees, total, activeCount, inactiveCount, draftCount] =
      await Promise.all([
        User.findAll({
          where: whereCondition,
          attributes: employeeReadAttributes(req),
          include: [
            { model: Location, as: 'storeData', attributes: ['id', 'name'] },
            { model: Position, as: 'positionData', attributes: ['id', 'name'] },
            {
              model: Department,
              as: 'departmentData',
              attributes: ['id', 'name']
            },
            { model: db.role, as: 'role', attributes: ['id', 'name', 'roleType'] }
          ],
          limit,
          offset,
          order: [['updatedAt', 'DESC']]
        }),
        User.count({ where: whereCondition }),
        User.count({ where: { ...whereCondition, status: 'active' } }),
        User.count({ where: { ...whereCondition, status: 'inactive' } }),
        User.count({ where: { ...whereCondition, status: 'draft' } }),
        User.findAll({
          where: { ...whereCondition, store: { [Op.ne]: null } },
          attributes: ['store'],
          group: ['store']
        })
      ])

    const totalPages = Math.ceil(total / limit)

    await enrichAuditFields(db, employees)

    return res.status(200).json({
      success: true,
      message: 'Success',
      data: employees,
      total,
      pagination: {
        total,
        totalPages,
        page,
        limit
      },
      stats: {
        total,
        active: activeCount,
        draft: draftCount,
        inactive: inactiveCount
      }
    })
  } catch (error) {
    console.error('Error get all employee:', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

exports.getEmployeeById = async (req, res) => {
  const { id } = req.params

  try {
    // P1: confine single-resource reads to the authorized store. A bound
    // super_admin is evaluated with the single-store rule so it cannot read
    // another store's employee; misses stay indistinguishable (404).
    const employee = await User.findOne({
      where: await employeeScope(req, { id }),
      attributes: employeeReadAttributes(req),
      include: [
        { model: Location, as: 'storeData', attributes: ['id', 'name'] },
        { model: Position, as: 'positionData', attributes: ['id', 'name'] },
        { model: Department, as: 'departmentData', attributes: ['id', 'name'] },
        { model: db.role, as: 'role', attributes: ['id', 'name', 'roleType'] }
      ]
    })

    if (!employee || employee.userType !== 'user') {
      return res.status(404).json({
        success: false,
        message: 'Karyawan tidak ditemukan'
      })
    }

    await enrichAuditFields(db, [employee])

    return res.status(200).json({
      success: true,
      message: 'Success',
      data: employee
    })
  } catch (error) {
    console.error('Error get employee by id:', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

exports.getEmployeeByEmployeeID = async (req, res) => {
  const { employeeID } = req.params

  try {
    // P1: employeeID lookup carries the same store scope as the numeric-ID
    // lookup; without it any actor could pull another store's PII by
    // guessing a globally-unique employeeID.
    const employee = await User.findOne({
      where: await employeeScope(req, { employeeID }),
      attributes: employeeReadAttributes(req),
      include: [
        { model: Location, as: 'storeData', attributes: ['id', 'name'] },
        { model: Position, as: 'positionData', attributes: ['id', 'name'] },
        { model: Department, as: 'departmentData', attributes: ['id', 'name'] },
        { model: db.role, as: 'role', attributes: ['id', 'name', 'roleType'] }
      ]
    })

    if (!employee || employee.userType !== 'user') {
      return res.status(404).json({
        success: false,
        message: 'Karyawan tidak ditemukan'
      })
    }

    await enrichAuditFields(db, [employee])

    return res.status(200).json({
      success: true,
      message: 'Success',
      data: employee
    })
  } catch (error) {
    console.error('Error get employee by employeeID:', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

exports.updateEmployee = async (req, res) => {
  const body = req.body
  const imageFile = req.files?.['image']?.[0]
  const documentFiles = req.files?.['documents'] || []

  try {
    const employeeId = req.body.id || req.query.id || req.params.id
    // IDOR fix: was findByPk(employeeId) with no store filter, allowing a
    // Store A admin to edit another store's staff record (id taken from
    // req.body, not the URL, but the same bug either way).
    const employee = await User.findOne({
      where: await employeeScope(req, { id: employeeId })
    })

    if (!employee || employee.userType !== 'user') {
      return res.status(404).json({
        success: false,
        message: 'Karyawan tidak ditemukan'
      })
    }

    // P0-2: a super_admin account is managed only by a global super_admin
    // (auth.js change-profile-user precedent), whichever field is changed.
    if (!isGlobalSuperAdmin(req) && employee.roleType === 'super_admin') {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat mengubah Super Admin'
      })
    }

    const destination = await employeeWriteStore(req, employee.store)
    if (!destination.ok) {
      return res.status(403).json({ success: false, message: STORE_DENIED })
    }

    const targetStore = destination.storeId ?? employee.store
    if (body?.shift) {
      const check = await validateShiftMembership({
        shiftId: body.shift,
        storeId: targetStore,
        employeeIds: [employee.id]
      })
      if (!check.ok) {
        return res.status(check.status).json({
          success: false,
          message: check.message
        })
      }
    }

    let grantedRole = null
    if (body?.roleId) {
      const grant = await resolveGrantableRole(req, body.roleId, employee.roleId)
      if (!grant.role) {
        return res
          .status(grant.status)
          .json({ success: false, message: grant.message })
      }
      grantedRole = grant.role
    } else if (body?.userType && body.userType !== employee.roleType) {
      grantedRole = await roleForType(req, body.userType, targetStore)
    }

    if (body?.userName && body.userName !== employee.userName) {
      const existing = await User.findOne({
        where: { userName: body.userName, id: { [Op.ne]: employeeId } }
      })
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'Username sudah digunakan'
        })
      }
    }

    if (body?.email && body.email !== employee.email) {
      const existing = await User.findOne({
        where: { email: body.email, id: { [Op.ne]: employeeId } }
      })
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'Email sudah digunakan'
        })
      }
    }

    if (body?.employeeID && body.employeeID !== employee.employeeID) {
      const existing = await User.findOne({
        where: { employeeID: body.employeeID, id: { [Op.ne]: employeeId } }
      })
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'Employee ID sudah digunakan'
        })
      }
    }

    const updateEmployeeID =
      body?.employeeID || body?.employeeId || employee.employeeID

    if (body?.phoneNumber && body.phoneNumber !== employee.phoneNumber) {
      const existing = await User.findOne({
        where: { phoneNumber: body.phoneNumber, id: { [Op.ne]: employeeId } }
      })
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'Nomor telepon sudah digunakan'
        })
      }
    }

    let imageUrl = employee.image
    if (imageFile) {
      const { url } = await uploadToCloudinaryWithDedup(
        imageFile.path,
        'pos-app-users'
      )
      const duplicate = await User.findOne({
        where: { image: url, id: { [Op.ne]: employeeId } }
      })
      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: 'Gambar sudah digunakan oleh karyawan lain'
        })
      }
      if (employee.image && employee.image !== url) {
        await deleteFromCloudinary(employee.image)
      }
      imageUrl = url
    }

    let documentUrls = employee.documents ? JSON.parse(employee.documents) : []

    const deletedDocuments = body?.deletedDocuments
      ? typeof body.deletedDocuments === 'string'
        ? JSON.parse(body.deletedDocuments)
        : body.deletedDocuments
      : []

    if (deletedDocuments.length > 0) {
      const ownedDocuments = new Set(documentUrls)
      const deletableDocuments = deletedDocuments.filter((url) =>
        ownedDocuments.has(url)
      )
      for (const docUrl of deletableDocuments) {
        await deleteFromCloudinary(docUrl)
      }
      documentUrls = documentUrls.filter(
        (url) => !deletableDocuments.includes(url)
      )
    }

    if (documentFiles.length > 0) {
      for (const doc of documentFiles) {
        const { url } = await uploadToCloudinaryWithDedup(
          doc.path,
          'pos-app-documents'
        )
        documentUrls.push(url)
      }
    }

    const nextStatus =
      body?.status ||
      (body?.isActive !== undefined
        ? body.isActive
          ? 'active'
          : 'inactive'
        : employee.status)
    const willBeDisabled = nextStatus !== 'active'
    const wasDisabled = employee.disabledAt != null

    const updateData = {
      image: imageUrl,
      fullName: body?.fullName ?? employee.fullName,
      userName: body?.userName ?? employee.userName,
      email: body?.email === undefined ? employee.email : body.email || null,
      address: body?.address ?? employee.address,
      gender: body?.gender ?? employee.gender,
      phoneNumber: body?.phoneNumber ?? employee.phoneNumber,
      employeeID: updateEmployeeID ?? employee.employeeID,
      department: body?.department ?? employee.department,
      departmentId: body?.departmentId ?? employee.departmentId,
      employmentType: body?.employmentType ?? employee.employmentType,
      startDate: dateOrNull(body?.startDate, employee.startDate),
      dateOfBirth: dateOrNull(body?.dateOfBirth, employee.dateOfBirth),
      placeOfBirth: body?.placeOfBirth ?? employee.placeOfBirth,
      status: nextStatus,
      disabledAt: willBeDisabled ? employee.disabledAt || new Date() : null,
      store: destination.storeId ?? employee.store,
      shift: body?.shift !== undefined
        ? body?.shift
          ? Number(body.shift)
          : null
        : employee.shift,
      position: body?.position ?? employee.position,
      accessMenu: body?.accessMenu
        ? parseAccessMenu(body.accessMenu)
        : employee.accessMenu,
      roleId: grantedRole ? grantedRole.id : employee.roleId,
      contractDuration: body?.contractDuration ?? employee.contractDuration,
      endDate: dateOrNull(body?.endDate, employee.endDate),
      monthlySalary: body?.monthlySalary ?? employee.monthlySalary,
      dailySalary: body?.dailySalary ?? employee.dailySalary,
      // '' clears the rate: overtime falls back to the daily salary ÷ 8.
      overtimeRate: body?.overtimeRate === '' ? 0 : body?.overtimeRate ?? employee.overtimeRate,
      documents:
        deletedDocuments.length > 0 || documentFiles.length > 0
          ? JSON.stringify(documentUrls)
          : employee.documents,
      modifiedBy: req.user?.id || null
    }

    if (body?.password) {
      updateData.password = body.password
    }

    if (grantedRole) {
      updateData.roleType = grantedRole.roleType
    }

    // AUTH-1 P3: a password change revokes every session of the target
    // employee (never the acting admin's) atomically with the new hash.
    const revokeSessions = Boolean(
      updateData.password || (willBeDisabled && !wasDisabled)
    )
    await db.sequelize.transaction(async (t) => {
      await employee.update(updateData, { transaction: t })
      if (revokeSessions) {
        await revokeAllUserSessions(db, employee.id, { transaction: t })
      }
    })
    // AUTH-1 P4: committed; drop the employee's live sockets.
    if (revokeSessions) disconnectUser(employee.id)

    if (body?.shift !== undefined) {
      await syncEmployeeShift({
        userId: employeeId,
        newShiftId: body?.shift ? Number(body.shift) : null
      })
    }

    createAudit(
      req,
      'update',
      'employee',
      employeeId,
      `Updated employee: ${employeeId}`
    )

    const result = employee.toJSON()
    delete result.password

    createNotification({
      type: 'employee_updated',
      store: employee.store,
      referenceId: employee.id,
      referenceType: 'employee',
      params: [req.body.fullName || employee.fullName],
      createdBy: req.user?.fullName || 'System'
    }).catch(console.error)

    return res.status(200).json({
      success: true,
      message: 'Karyawan berhasil diupdate',
      data: result
    })
  } catch (error) {
    if (error instanceof ShiftAssignmentError) {
      return res.status(error.status).json({
        success: false,
        message: error.message
      })
    }
    console.error('Error update employee:', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}

exports.deleteEmployee = async (req, res) => {
  const { id } = req.params

  try {
    // P1: the same confined scope guards lookup and destroy so an actor
    // that cannot read a target can never delete it. Side-effects stay
    // after the scoped lookup (fail-closed ordering preserved).
    const employee = await User.findOne({
      where: await employeeScope(req, { id })
    })

    if (!employee || employee.userType !== 'user') {
      return res.status(404).json({
        success: false,
        message: 'Karyawan tidak ditemukan'
      })
    }

    if (Number(employee.id) === Number(req.user?.id)) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat menghapus akun sendiri'
      })
    }
    if (employee.roleType === 'super_admin' && !isGlobalSuperAdmin(req)) {
      return res.status(403).json({
        success: false,
        message: 'Tidak dapat menghapus Super Admin'
      })
    }

    if (employee.image) {
      await deleteFromCloudinary(employee.image)
    }

    await syncEmployeeShift({ userId: id, newShiftId: null })

    // AUTH-1 P3: soft-delete and session revocation commit together, so a
    // removed account keeps no usable session (and a later restore cannot
    // revive one — revoked rows stay revoked).
    const destroyedCount = await db.sequelize.transaction(async (t) => {
      const count = await User.destroy({
        where: await employeeScope(req, { id }),
        transaction: t
      })
      if (count > 0) {
        await revokeAllUserSessions(db, employee.id, { transaction: t })
      }
      return count
    })
    if (destroyedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Karyawan tidak ditemukan'
      })
    }
    // AUTH-1 P4: the soft-delete committed; drop the employee's live sockets.
    disconnectUser(employee.id)

    createAudit(req, 'delete', 'employee', id, `Deleted employee: ${id}`)

    createNotification({
      type: 'employee_deleted',
      store: employee.store,
      referenceId: employee.id,
      referenceType: 'employee',
      params: [employee.fullName || 'Unknown'],
      createdBy: req.user?.fullName || 'System'
    }).catch(console.error)

    return res.status(200).json({
      success: true,
      message: 'Karyawan berhasil dihapus'
    })
  } catch (error) {
    console.error('Error delete employee:', error)
    return res.status(500).json({
      success: false,
      message: 'Terjadi Kesalahan Internal Server'
    })
  }
}
