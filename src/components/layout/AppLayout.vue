<script setup>
import { RouterView, useRoute } from 'vue-router'
import { ref, provide, onMounted, onUnmounted, watch } from 'vue'
import AppSidebar from './AppSidebar.vue'
import AppHeader from './AppHeader.vue'
import { usePatientsStore } from '../../stores/patients'
import { useConsultationsStore } from '../../stores/consultations'
import { useAppointmentsStore } from '../../stores/appointments'
import { useInventoryStore } from '../../stores/inventory'
import { useSettingsStore } from '../../stores/settings'
import { useTemplatesStore } from '../../stores/templates'
import { useAcupointsStore } from '../../stores/acupoints'
import { useHerbDictStore } from '../../stores/herbDict'
import { useAuthStore } from '../../stores/auth'

const route = useRoute()
const patientsStore = usePatientsStore()
const consultationsStore = useConsultationsStore()
const appointmentsStore = useAppointmentsStore()
const inventoryStore = useInventoryStore()
const settingsStore = useSettingsStore()
const templatesStore = useTemplatesStore()
const acupointsStore = useAcupointsStore()
const herbDictStore = useHerbDictStore()
const authStore = useAuthStore()
const sidebarCollapsed = ref(false)
const isMobile = ref(false)
const inventoryRouteNames = new Set(['inventory', 'pharmacy', 'formulas', 'consultation-new', 'consultation-detail'])
// The patient list refreshes its own core data; avoid issuing the same three requests twice.
const lightweightRoutes = new Set(['inventory', 'formulas', 'audit-logs', 'patients'])
const clinicalRoutes = new Set(['admin', 'consultation-new', 'consultation-detail'])
const loadedResources = new Set()
const pendingResources = new Map()

function loadWorkspaceResource(key, load) {
  if (loadedResources.has(key)) return Promise.resolve()
  if (pendingResources.has(key)) return pendingResources.get(key)
  const pending = Promise.resolve().then(load)
    .then(() => loadedResources.add(key))
    .finally(() => pendingResources.delete(key))
  pendingResources.set(key, pending)
  return pending
}

function checkMobile() {
  isMobile.value = window.innerWidth <= 1024
  if (isMobile.value) sidebarCollapsed.value = true
}

async function refreshWorkspaceData() {
  const name = String(route.name || '')
  const requests = []
  const patientId = route.params.patientId || (name === 'patient-detail' ? route.params.id : null)
  if (patientId && !patientsStore.getPatient(patientId)) requests.push(patientsStore.loadPatient(patientId))
  if (inventoryRouteNames.has(name) || name === 'admin') requests.push(herbDictStore.refreshFromApi())
  requests.push(loadWorkspaceResource('settings', () => settingsStore.refreshFromApi()))
  if (!lightweightRoutes.has(name)) {
    requests.push(
      loadWorkspaceResource('patients', () => patientsStore.refreshFromApi()),
      loadWorkspaceResource('appointments', () => appointmentsStore.refreshFromApi()),
    )
    // Cashier refreshes consultations on every entry, including returns from Stripe.
    // Leave that request to the page instead of downloading the full list twice.
    if (name !== 'cashier') {
      requests.push(loadWorkspaceResource('consultations', () => consultationsStore.refreshFromApi()))
    }
  }
  if (clinicalRoutes.has(name)) {
    requests.push(
      loadWorkspaceResource('templates', () => templatesStore.refreshFromApi()),
      loadWorkspaceResource('acupoints', () => acupointsStore.refreshFromApi()),
    )
  }
  await Promise.allSettled(requests)
}

function refreshInventoryForCurrentRoute() {
  const name = String(route.name || '')
  const showsStockAlert = name === 'dashboard'
    && authStore.roles.some(role => ['admin', 'pharmacist', 'practitioner'].includes(role))
  if (!inventoryRouteNames.has(name) && !showsStockAlert) return
  void inventoryStore.refreshFromApi().catch(() => {})
}

onMounted(() => {
  checkMobile()
  window.addEventListener('resize', checkMobile)
  void refreshWorkspaceData()
  refreshInventoryForCurrentRoute()
})
onUnmounted(() => window.removeEventListener('resize', checkMobile))

watch(() => route.name, () => {
  void refreshWorkspaceData()
  refreshInventoryForCurrentRoute()
})

function toggleSidebar() {
  sidebarCollapsed.value = !sidebarCollapsed.value
}

provide('sidebarCollapsed', sidebarCollapsed)
provide('isMobile', isMobile)
provide('toggleSidebar', toggleSidebar)
</script>

<template>
  <div class="app-layout" :class="{ 'mobile': isMobile }">
    <div v-if="isMobile && !sidebarCollapsed" class="sidebar-overlay" @click="sidebarCollapsed = true" />
    <AppSidebar :collapsed="sidebarCollapsed" :mobile="isMobile" />
    <div class="main-container">
      <AppHeader />
      <main class="main-content">
        <RouterView :key="route.fullPath" />
      </main>
    </div>
  </div>
</template>

<style scoped>
.app-layout {
  position: fixed;
  inset: 0;
  display: flex;
  width: 100%;
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
  overscroll-behavior: none;
  background-color: #f0f2f5;
}

.main-container {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.main-content {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 20px;
  background-color: #f0f2f5;
}

.sidebar-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.4);
  z-index: 998;
}

@media (max-width: 1024px) {
  .main-content {
    padding: 12px;
  }
}
</style>
