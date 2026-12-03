import { defineStore } from 'pinia'
import { ref, computed, onScopeDispose } from 'vue'
import { naturalCompareText } from '../utils/naturalSort'
import { authApi, onSessionExpired, setAuthToken, usersApi } from '../utils/api'
import { clearClinicCache, getStoredItem, readStoredJson, removeStoredKey, writeStoredItem, writeStoredJson } from '../utils/storage'

const STORAGE_KEY = 'tcm_auth'
const USERS_KEY = 'tcm_users'
const TOKEN_KEY = 'tcm_token'
const DEVICE_KEY = 'tcm_remembered_device'

function normalizeUserRoles(user) {
  if (!user) return []
  const rawRoles = Array.isArray(user.roles) && user.roles.length > 0
    ? user.roles
    : user.role ? [user.role] : []
  const priority = ['admin', 'practitioner', 'cashier', 'pharmacist', 'apprentice']
  return [...new Set(rawRoles
    .map((role) => {
      const normalized = String(role || '').trim().toLowerCase()
      return normalized === 'doctor' ? 'practitioner' : normalized
    })
    .filter(Boolean))]
    .sort((left, right) => {
      const leftIndex = priority.includes(left) ? priority.indexOf(left) : priority.length
      const rightIndex = priority.includes(right) ? priority.indexOf(right) : priority.length
      if (leftIndex !== rightIndex) return leftIndex - rightIndex
      return left.localeCompare(right)
    })
}

function hasUserRole(user, roleKey) {
  return normalizeUserRoles(user).map((role) => String(role).toLowerCase()).includes(roleKey)
}

function resolvePractitionerSortOrder(user) {
  const sortOrder = Number(user?.practitionerSortOrder)
  return Number.isFinite(sortOrder) ? sortOrder : Number.MAX_SAFE_INTEGER
}

function comparePractitioners(left, right) {
  const sortDiff = resolvePractitionerSortOrder(left) - resolvePractitionerSortOrder(right)
  if (sortDiff !== 0) return sortDiff
  const nameDiff = naturalCompareText(left?.name, right?.name)
  if (nameDiff !== 0) return nameDiff
  return naturalCompareText(left?.id, right?.id)
}

export const useAuthStore = defineStore('auth', () => {
  const currentUser = ref(null)
  const users = ref([])
  let usersRefreshPromise = null
  let usersRefreshToken = null
  let deviceGeneration = null
  let restoring = null
  onScopeDispose(onSessionExpired(() => {
    if (deviceGeneration && getStoredItem(DEVICE_KEY) === deviceGeneration) removeStoredKey(DEVICE_KEY)
    deviceGeneration = null
    currentUser.value = null
    users.value = []
    clearClinicCache()
  }))

  async function loadUsers({ background = false } = {}) {
    users.value = readStoredJson(USERS_KEY, []) || []
    mergeCurrentUserFromUsers()

    const token = getStoredItem(TOKEN_KEY)
    if (!token) return

    if (!usersRefreshPromise || usersRefreshToken !== token) {
      const pending = (async () => {
        const list = await usersApi.list()
        if (getStoredItem(TOKEN_KEY) !== token) return
        users.value = Array.isArray(list)
          ? list
          : readStoredJson(USERS_KEY, []) || []
        saveUsers()
        mergeCurrentUserFromUsers()
      })()
        .catch(() => {
          // Keep the cached user list if the bootstrap refresh fails.
        })
        .finally(() => {
          if (usersRefreshPromise === pending) {
            usersRefreshPromise = null
            usersRefreshToken = null
          }
        })
      usersRefreshPromise = pending
      usersRefreshToken = token
    }

    if (background) {
      void usersRefreshPromise
      return
    }
    await usersRefreshPromise
  }

  function init() {
    const saved = readStoredJson(STORAGE_KEY, null)
    deviceGeneration = saved?.deviceGeneration || null
    if (deviceGeneration && deviceGeneration !== getStoredItem(DEVICE_KEY)) {
      setAuthToken(null)
      removeStoredKey(STORAGE_KEY)
      clearClinicCache()
      deviceGeneration = null
    }
    currentUser.value = getStoredItem(TOKEN_KEY) ? saved?.currentUser || null : null
    if (currentUser.value) void loadUsers({ background: true })
  }

  function saveState() {
    writeStoredJson(STORAGE_KEY, { currentUser: currentUser.value, deviceGeneration })
  }

  function saveUsers() {
    writeStoredJson(USERS_KEY, users.value)
  }

  function mergeCurrentUserFromUsers() {
    if (!currentUser.value?.id) return
    const matched = users.value.find((user) => String(user.id) === String(currentUser.value.id))
    if (!matched) return
    currentUser.value = { ...currentUser.value, ...matched }
    saveState()
  }

  const isLoggedIn = computed(() => !!currentUser.value)
  const roles = computed(() => normalizeUserRoles(currentUser.value))
  const role = computed(() => roles.value[0] || null)
  const userId = computed(() => currentUser.value?.id || null)

  async function restoreDeviceSession() {
    const generation = getStoredItem(DEVICE_KEY)
    if (!generation || currentUser.value) return
    if (restoring) return restoring
    restoring = (async () => {
      try {
        const result = await authApi.restoreSession()
        if (generation !== getStoredItem(DEVICE_KEY) || currentUser.value || !result?.token || !result?.user) return
        clearClinicCache()
        deviceGeneration = generation
        setAuthToken(result.token)
        currentUser.value = result.user
        saveState()
        void loadUsers({ background: true })
      } catch (error) {
        if (error.status === 401 && getStoredItem(DEVICE_KEY) === generation) removeStoredKey(DEVICE_KEY)
      }
    })().finally(() => { restoring = null })
    return restoring
  }

  async function login(email, password, rememberDevice = false) {
    try {
      const result = await authApi.login(email, password, rememberDevice)
      clearClinicCache()
      users.value = []
      deviceGeneration = null
      if (result.remembered) {
        const generation = crypto.randomUUID()
        if (writeStoredItem(DEVICE_KEY, generation)) deviceGeneration = generation
      } else {
        removeStoredKey(DEVICE_KEY)
      }

      if (result.token) {
        setAuthToken(result.token)
      }

      currentUser.value = result.user || null
      saveState()

      if (result.user?.id && !users.value.some((user) => String(user.id) === String(result.user.id))) {
        users.value = [result.user, ...users.value]
        saveUsers()
      }

      void loadUsers({ background: true })
      if (hasUserRole(currentUser.value, 'apprentice')) {
        void (async () => {
          try {
            const updated = await usersApi.recordApprenticeSession('login')
            syncUser(updated)
          } catch {
            // Tracking should not block login.
          }
        })()
      }
      return { success: true }
    } catch (e) {
      return {
        success: false,
        message: e instanceof Error ? e.message : 'Login failed',
      }
    }
  }

  function logout() {
    if (hasUserRole(currentUser.value, 'apprentice')) {
      void usersApi.recordApprenticeSession('logout').catch(() => {})
    }
    const pending = authApi.logout().catch(() => {})
    if (deviceGeneration && getStoredItem(DEVICE_KEY) === deviceGeneration) removeStoredKey(DEVICE_KEY)
    deviceGeneration = null
    currentUser.value = null
    setAuthToken(null)
    clearClinicCache()
    saveState()
    users.value = []
    return pending
  }

  async function addUser(userData) {
    const created = await usersApi.create(userData)
    users.value.push(created)
    saveUsers()
    return created
  }

  async function updateUser(id, updates) {
    const updated = await usersApi.update(id, updates)
    const merged = { ...(updates || {}), ...(updated || {}) }
    // Preserve UI-only fields the backend may strip (color/overlap1/overlap2/regulatoryBody/registrationNumber)
    ;[
      'color',
      'overlap1',
      'overlap2',
      'regulatoryBody',
      'registrationNumber',
      'organization',
      'organizationNumber',
      'dripEnabled',
      'signature',
    ].forEach((key) => {
      if (updates && Object.prototype.hasOwnProperty.call(updates, key) && (merged[key] === undefined || merged[key] === null)) {
        merged[key] = updates[key]
      }
    })
    const idx = users.value.findIndex((u) => String(u.id) === String(id))
    if (idx !== -1) {
      users.value[idx] = merged
      saveUsers()
      if (String(currentUser.value?.id) === String(id)) {
        currentUser.value = { ...currentUser.value, ...merged }
        saveState()
      }
    }
    return merged
  }

  function syncUser(user) {
    if (!user?.id) return null
    const idx = users.value.findIndex((item) => String(item.id) === String(user.id))
    if (idx === -1) {
      users.value.push(user)
    } else {
      users.value[idx] = user
    }
    saveUsers()
    if (String(currentUser.value?.id) === String(user.id)) {
      currentUser.value = { ...currentUser.value, ...user }
      saveState()
    }
    return user
  }

  async function deleteUser(id) {
    await usersApi.remove(id)
    users.value = users.value.filter((u) => u.id !== id)
    saveUsers()
  }

  function getPractitioners() {
    return users.value
      .filter((u) => {
        return normalizeUserRoles(u).some((rawRole) => {
          const roleKey = String(rawRole).toLowerCase()
          return roleKey === 'practitioner' || roleKey === 'doctor'
        })
      })
      .slice()
      .sort(comparePractitioners)
  }

  function getUserById(id) {
    return users.value.find((user) => String(user.id) === String(id)) || null
  }

  init()
  if (typeof window !== 'undefined') {
    function syncDeviceSession(event) {
      if ((event.key === DEVICE_KEY || event.key === null) && deviceGeneration && getStoredItem(DEVICE_KEY) !== deviceGeneration) {
        setAuthToken(null)
        removeStoredKey(STORAGE_KEY)
        clearClinicCache()
        window.location.reload()
      }
    }
    window.addEventListener('storage', syncDeviceSession)
    onScopeDispose(() => window.removeEventListener('storage', syncDeviceSession))
  }

  return {
    restoreDeviceSession,
    currentUser,
    users,
    isLoggedIn,
    roles,
    role,
    userId,
    login,
    logout,
    addUser,
    updateUser,
    syncUser,
    deleteUser,
    getUserById,
    getPractitioners,
  }
})
