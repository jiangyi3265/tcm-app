<script setup>
import { ref, computed, onMounted, onBeforeUnmount, reactive, inject, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { useConsultationsStore } from '../../stores/consultations'
import { usePatientsStore } from '../../stores/patients'
import { useAuthStore } from '../../stores/auth'
import { useInventoryStore } from '../../stores/inventory'
import { useSettingsStore } from '../../stores/settings'
import { useAppointmentsStore } from '../../stores/appointments'
import { useBranchesStore } from '../../stores/branches'
import { useFormulasStore } from '../../stores/formulas'
import { useAcupointsStore } from '../../stores/acupoints'
import { useHerbDictStore } from '../../stores/herbDict'
import { useTemplatesStore } from '../../stores/templates'
import { hasPermission, getAuthorizedServiceKeys } from '../../utils/permissions'
import { getRevenueCategory } from '../../utils/revenueCategories'
import { formatDate, formatDateTime, todayDate } from '../../utils/dateUtils'
import { getCountryLabel, getProvinceLabel } from '../../utils/countryRegionOptions'
import { TCM_OPTIONS, CHIEF_COMPLAINTS, emptyDiff, normalizeDiff } from '../../utils/sampleData'
import { printPrescription } from '../../utils/pdfExport'
import { useEmailSimulator } from '../../utils/emailSimulator'
import { aiApi, filesApi, consultationsApi } from '../../utils/api'
import {
  applyAiConsultationNotes,
  buildAiCurrentNotes,
  buildAiOptionCatalog,
} from '../../utils/aiConsultationAssistant'
import { runStripeTerminalPayment } from '../../utils/stripeTerminalPayment'
import { calculatePrescription, recalcWithSupplier } from '../../utils/prescriptionCalc'
import { rehydrateCopiedPrescriptions, sanitizeCopiedConsultationData } from '../../utils/consultationCopy'
import { persistCopiedConsultationData } from '../../utils/consultationCopyFlow'
import {
  hasEditablePrescriptionItems,
  shouldSyncPrescriptionDraft,
} from '../../utils/consultationInventorySync'
import {
  shouldApplyRxAutosaveResult,
  shouldQueueRxAutosave,
  shouldSkipRxAutosaveAfterSync,
} from '../../utils/rxAutosaveGuard'
import { localizeMixedText } from '../../utils/localizeMixedText'
import { normalizeAcupointList } from '../../utils/acupoints'
import {
  getActivePrescriptions,
  getBillablePrescriptions,
  getBillablePrescriptionTotal,
  getLatestPaymentTime,
  getOutstandingAmount,
  getPaidAmount,
  getPaymentRecords,
  getPaymentStatus,
  getPrescriptionStatus,
} from '../../utils/prescriptionWorkflow'
import {
  canStartInvoicePayment,
  getPaymentMethodLabel,
  getPaymentMethodOptions,
  normalizePaymentMethodValue,
  requiresStripeTerminal,
} from '../../utils/paymentMethods'
import { resolveInvoicePaymentAfterSave } from '../../utils/invoicePaymentFlow'
import { calculateInvoiceTotals as computeInvoiceTotals, serviceExtended, serviceTax } from '../../utils/invoiceTotals'
import { compressImageFile } from '../../utils/imageCompress'
import { getStoredItem, removeStoredKey } from '../../utils/storage'
import { ElMessage, ElMessageBox } from 'element-plus'
import ConsultationComparePanel from './ConsultationComparePanel.vue'
import { summarizePrescription } from '../../utils/prescriptionSummary'

const { t, locale } = useI18n()

const branchesStore = useBranchesStore()
const { showEmailDialog, emailData, openEmailPreview, sendEmail, buildConsultationReportEmail, buildInvoiceEmail } = useEmailSimulator()

const route = useRoute()
const router = useRouter()
const consultStore = useConsultationsStore()
const patientsStore = usePatientsStore()
const authStore = useAuthStore()
const inventoryStore = useInventoryStore()
const settingsStore = useSettingsStore()
const appointmentsStore = useAppointmentsStore()
const formulasStore = useFormulasStore()
const acupointsStore = useAcupointsStore()
const herbDictStore = useHerbDictStore()
const templatesStore = useTemplatesStore()
const isMobile = inject('isMobile', ref(false))

const patientId = route.params.patientId
const consultId = route.params.id
const isNew = route.name === 'consultation-new'

const patient = computed(() => patientsStore.getPatient(patientId))
const roles = computed(() => authStore.roles)
const lacksEditPermission = computed(() => !hasPermission(roles.value, 'consultation.edit'))
const isConsultationLocked = computed(() =>
  !isNew && (
    form.value.status === 'completed'
    || form.value.status === 'paid'
    || Boolean(form.value.lockedAt)
  ),
)
const isReadOnly = computed(() => lacksEditPermission.value || isConsultationLocked.value)
const canEditInvoicePricing = computed(() =>
  !lacksEditPermission.value && form.value.status !== 'paid' && getPaidAmount(form.value) <= 0,
)
const isApprenticeReadonly = computed(() => roles.value.includes('apprentice'))
const canMarkPaid = computed(() => hasPermission(roles.value, 'invoice.manage'))
const canDeleteConsultation = computed(() => hasPermission(roles.value, 'consultation.delete'))
const canReactivateConsultation = computed(() => !lacksEditPermission.value && isConsultationLocked.value)
const canViewInvoiceTab = computed(() => ['admin', 'cashier'].some((role) => roles.value?.includes(role)))

const currentTreatmentLocked = computed(() => isReadOnly.value)
const previousReviewLocked = computed(() => isReadOnly.value)

const differentiationNameSuggestions = computed(() =>
  [...new Set((settingsStore.differentiationNames || [])
    .map((name) => String(name || '').trim())
    .filter(Boolean))],
)

const differentiationTreatmentSuggestions = computed(() => {
  const treatments = new Set()
  for (const consult of consultStore.consultations) {
    const conclusions = Array.isArray(consult?.diff?.conclusions) ? consult.diff.conclusions : []
    for (const item of conclusions) {
      const treatment = String(item?.treatment || '').trim()
      if (treatment) treatments.add(treatment)
    }
  }
  return [...treatments]
})

// ============ Form Defaults ============
const defaultForm = () => ({
  patientId,
  practitionerId: authStore.userId,
  parentConsultationId: null,
  date: todayDate(),
  status: 'draft',
  // Summary
  chiefComplaint: '', chiefComplaintDuration: '', chiefComplaintDescription: '',
  progressOfDisease: '',
  summary: '',
  // Differentiation
  diff: emptyDiff(),
  differentiation: '',
  // Treatments
  acupuncture: [],
  prescriptions: [],
  herbals: [],
  formulaName: '',
  prescriptionType: 'none',
  prognosis: '',
  feedback: '',
  previousPrognosisReview: '',
  // Pricing
  servicePriceList: '',
  services: [],
  consultationFee: 0,
  consultationFeeTaxable: false,
  overrideTaxRate: null, // null=使用系统默认, 0=0%, 0.13=13%
  discountType: 'none',
  discountValue: 0,
  taxable: false,
  includeRxAmount: false,
  add3rdParty: false,
  currency: settingsStore.currency || 'CAD',
  comments: '',
  totalAmount: 0, taxAmount: 0, totalWithoutTax: 0,
  documents: [],
  appointmentId: null,
  historyAndMedication: '',
  historyAndMedicationSnapshot: '',
  historyAndMedicationSourceConsultId: null,
  historyAndMedicationSourceConsultDate: '',
  version: 1, modifications: [], lockedAt: null, createdAt: '',
  rateForLast: 0,
  branchId: null,
})

const form = ref(defaultForm())
const consultation = ref(null)
const activeTab = ref('summary')
const saving = ref(false)
const showCompare = ref(false)
const lastSavedSnapshot = ref('')
const unsavedTrackingReady = ref(false)
const rxEditorSnapshot = ref('')
const bypassUnsavedPrompt = ref(false)
const showInvoicePaymentDialog = ref(false)
const showPosSimulationDialog = ref(false)
const invoicePaymentMethod = ref('bankcard')
const pendingPosPaymentMethod = ref('')
const invoicePaymentSubmitting = ref(false)
const reportPdfGenerating = ref(false)
const invoicePdfGenerating = ref(false)
const emailSending = ref(false)
const serverDocuments = ref([])
const documentsLoading = ref(false)
const documentUploading = ref(false)
const pricingSettingsRefreshing = ref(false)
const aiListening = ref(false)
const aiAnalyzing = ref(false)
const aiTranscript = ref('')
const aiInterimTranscript = ref('')
const aiSpeechLang = ref(locale.value === 'zh-CN' ? 'zh-CN' : 'en-US')
const aiLastApplied = ref(null)
let aiRecognition = null
let consultationSavePromise = null
let consultationHydrationSeq = 0
let flushingRxBeforeConsultationSave = false
const pendingCopiedPrescriptions = ref(null)
let clearCopyCacheAfterSave = false
let consultationViewDisposed = false

function cloneJson(value, fallback = null) {
  if (value === undefined) return fallback
  return JSON.parse(JSON.stringify(value))
}

function normalizeAcuMatchKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[，,、;；\s]+/g, '')
    .replace(/[（）()]/g, '')
}

function acuTextVariants(value) {
  const text = String(value || '').trim()
  if (!text) return []
  const variants = [text]
  const beforeParen = text.replace(/[（(].*?[）)]/g, '').trim()
  const withoutParenMarks = text.replace(/[（）()]/g, ' ').trim()
  const parenMatches = [...text.matchAll(/[（(]([^）)]+)[）)]/g)].map((match) => match[1].trim())
  if (beforeParen && beforeParen !== text) variants.push(beforeParen)
  if (withoutParenMarks && withoutParenMarks !== text) variants.push(withoutParenMarks)
  variants.push(...parenMatches)
  return [...new Set(variants.map(normalizeAcuMatchKey).filter(Boolean))]
}

function getAcuSourceName(value) {
  if (!value) return ''
  if (typeof value === 'object') {
    return value.name || value.point || value.pointName || value.label || ''
  }
  return String(value)
}

function getActiveAcupointList() {
  return normalizeAcupointList(acupointsStore?.activeAcupoints)
}

function resolveAcuPoint(value) {
  const source = value && typeof value === 'object' ? value : {}
  const sourceId = source.acupointId || source.id || source.pointId
  const activeAcupoints = getActiveAcupointList()
  if (sourceId) {
    const byId = activeAcupoints.find((item) => String(item.id) === String(sourceId))
    if (byId) return byId
  }
  const keys = new Set(acuTextVariants(getAcuSourceName(value)))
  if (!keys.size) return null
  return activeAcupoints.find((item) =>
    acuTextVariants(item.name).some((key) => keys.has(key)),
  ) || null
}

function normalizeAcuRows(rows = []) {
  const result = []
  const seen = new Set()
  for (const row of rows || []) {
    const resolved = resolveAcuPoint(row?.point ?? row?.name ?? row?.pointName ?? row)
    if (!resolved) continue
    const notes = String(row?.notes || row?.method || '').trim()
    const next = {
      point: resolved.name,
      side: row?.side || 'bilateral',
      notes,
    }
    const key = `${normalizeAcuMatchKey(next.point)}::${next.side}::${normalizeAcuMatchKey(notes)}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(next)
  }
  return result
}

function buildFormFromConsultation(record = {}) {
  const nextForm = {
    ...defaultForm(),
    ...record,
    diff: normalizeDiff(record.diff || {}),
    acupuncture: normalizeAcuRows(record.acupuncture || []),
    prescriptions: (record.prescriptions || []).map((rx) => ({
      ...rx,
      items: (rx.items || []).map((item) => ({ ...item })),
    })),
    herbals: (record.herbals || []).map((item) => ({ ...item })),
    services: [...(record.services || [])],
    documents: [...(record.documents || [])],
    modifications: [...(record.modifications || [])],
  }
  nextForm.servicePriceList = normalizeServicePriceListSelection(nextForm.servicePriceList)
  if (!nextForm.currency || nextForm.currency === 'CNY') {
    nextForm.currency = settingsStore.currency || 'CAD'
  }
  nextForm.chiefComplaintDuration = normalizeChiefComplaintDuration(nextForm.chiefComplaintDuration)
  if (nextForm.diff?.tongueImage && !nextForm.diff?.tongueImageResource) {
    nextForm.diff.tongueImageResource = nextForm.diff.tongueImage
  }
  return nextForm
}

function applySavedConsultation(record) {
  consultation.value = record
  form.value = buildFormFromConsultation(record)
}

const SERVER_METADATA_FIELDS = [
  'id',
  'consultationId',
  'status',
  'version',
  'modifications',
  'lockedAt',
  'createdAt',
  'updatedAt',
  'deletedAt',
  'completedAt',
  'completedBy',
  'reactivatedAt',
  'reactivatedBy',
  'reactivatedFromVersion',
  'paidAmount',
  'outstandingAmount',
  'paymentStatus',
  'paymentRecords',
  'paymentMethod',
  'paymentDate',
  'stripePaymentIntentId',
  'stripeCheckoutSessionId',
  'dispensingCompleted',
  'dispensingCompletedAt',
  'dispensedBy',
  'reportPdfUrl',
  'reportPdfPath',
  'consultationPdfUrl',
  'consultationPdfPath',
  'invoicePdfUrl',
  'invoicePdfPath',
]

const PRESCRIPTION_SYNC_FIELDS = [
  ...SERVER_METADATA_FIELDS,
  'prescriptions',
  'herbals',
  'formulaName',
  'prescriptionType',
  'totalWithoutTax',
  'taxAmount',
  'totalAmount',
]

function copyRecordFieldsToForm(record, fieldNames) {
  if (!record) return
  const nextForm = buildFormFromConsultation(record)
  fieldNames.forEach((field) => {
    if (nextForm[field] !== undefined) {
      form.value[field] = cloneJson(nextForm[field], nextForm[field])
    }
  })
}

function applySavedConsultationMetadata(record) {
  if (!record) return
  consultation.value = record
  copyRecordFieldsToForm(record, SERVER_METADATA_FIELDS)
  if (!form.value.id && record.id) form.value.id = record.id
  if (!form.value.consultationId && record.consultationId) form.value.consultationId = record.consultationId
}

function applyPrescriptionSyncResult(record) {
  if (!record) return
  consultation.value = record
  copyRecordFieldsToForm(record, PRESCRIPTION_SYNC_FIELDS)
}

function applyPrescriptionResultAndMaybeSync(record, requestSnapshot, requestStartedClean = false) {
  const formUnchangedOutsideRequest = requestSnapshot && buildFormSnapshot() === requestSnapshot
  applyPrescriptionSyncResult(record)
  if (requestStartedClean && formUnchangedOutsideRequest) {
    syncSavedSnapshot()
  }
  return requestStartedClean && formUnchangedOutsideRequest
}

function syncSavedSnapshotFromRequest(requestSnapshot) {
  lastSavedSnapshot.value = requestSnapshot || buildFormSnapshot()
  unsavedTrackingReady.value = true
}

function normalizeChiefComplaintDuration(value) {
  return String(value || '')
    .replace(/^\s*&gt;\s*/i, '> ')
    .replace(/^\s*&lt;\s*/i, '< ')
    .trim()
}

function formatChiefComplaintDuration(value) {
  return normalizeChiefComplaintDuration(value)
}

function buildPersistPayload(source = form.value) {
  const totals = calculateInvoiceTotals(source)
  const nextDiff = cloneJson(source.diff || {}, {})
  if (nextDiff.tongueImageResource) {
    nextDiff.tongueImage = nextDiff.tongueImageResource
  }
  return cloneJson({
    ...source,
    chiefComplaintDuration: normalizeChiefComplaintDuration(source.chiefComplaintDuration),
    diff: nextDiff,
    acupuncture: normalizeAcuRows(source.acupuncture || []),
    consultationFeeTaxable: false,
    summary: source.chiefComplaintDescription || source.summary,
    totalWithoutTax: totals.totalWithoutTax,
    taxAmount: totals.taxAmount,
    totalAmount: totals.totalAmount,
    branchId: source.branchId || branchesStore.currentBranchId || null,
  }, {})
}

function buildInvoicePricingPayload(source = form.value) {
  const totals = calculateInvoiceTotals(source)
  return cloneJson({
    consultationFee: source.consultationFee || 0,
    services: source.services || [],
    discountType: source.discountType || 'none',
    discountValue: source.discountValue || 0,
    taxable: source.taxable !== undefined ? source.taxable : false,
    includeRxAmount: Boolean(source.includeRxAmount),
    add3rdParty: Boolean(source.add3rdParty),
    currency: source.currency || settingsStore.currency || 'CAD',
    comments: source.comments || '',
    overrideTaxRate: source.overrideTaxRate,
    totalWithoutTax: totals.totalWithoutTax,
    taxAmount: totals.taxAmount,
    totalAmount: totals.totalAmount,
  }, {})
}

function buildFormSnapshot() {
  return JSON.stringify(buildPersistPayload())
}

function buildRxDraftSnapshot() {
  return JSON.stringify(cloneJson({
    ...rxForm.value,
    items: (rxForm.value.items || []).map((item) => ({ ...item })),
  }, {}))
}

function syncSavedSnapshot() {
  lastSavedSnapshot.value = buildFormSnapshot()
  unsavedTrackingReady.value = true
}

const hasUnsavedConsultationChanges = computed(() =>
  unsavedTrackingReady.value && buildFormSnapshot() !== lastSavedSnapshot.value,
)

const hasUnsavedRxDialogChanges = computed(() =>
  showRxDialog.value && buildRxDraftSnapshot() !== rxEditorSnapshot.value,
)

const hasPendingUnsavedChanges = computed(() =>
  hasUnsavedConsultationChanges.value || hasUnsavedRxDialogChanges.value || Boolean(pendingCopiedPrescriptions.value),
)

function syncRxBaseline() {
  rxEditorSnapshot.value = buildRxDraftSnapshot()
}

function clearRxAutosaveTimer() {
  if (!rxAutosaveTimer) return
  clearTimeout(rxAutosaveTimer)
  rxAutosaveTimer = null
}

function resetRxEditorState() {
  clearRxAutosaveTimer()
  pendingRxAutosave.value = false
  rxCompleting.value = false
  rxEditorSnapshot.value = ''
  editingRxIdx.value = -1
  formulaSearch.value = ''
}

async function navigateWithoutUnsavedPrompt(navigate) {
  bypassUnsavedPrompt.value = true
  try {
    return await navigate()
  } finally {
    bypassUnsavedPrompt.value = false
  }
}

function localizeMixedLabel(text = '') {
  return localizeMixedText(text, locale.value)
}

const aiOptionCatalog = computed(() => buildAiOptionCatalog({
  tcmOptions: TCM_OPTIONS,
  chiefComplaints: CHIEF_COMPLAINTS,
  customChiefComplaints: settingsStore.customChiefComplaints,
}))

const aiSpeechSupported = computed(() => {
  if (typeof window === 'undefined') return false
  return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition)
})

const aiTranscriptPreview = computed(() => {
  const finalText = aiTranscript.value.trim()
  const interim = aiInterimTranscript.value.trim()
  return [finalText, interim].filter(Boolean).join('\n')
})

function getSpeechRecognitionCtor() {
  if (typeof window === 'undefined') return null
  return window.SpeechRecognition || window.webkitSpeechRecognition || null
}

function timestampForTranscript() {
  return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function appendAiTranscript(text) {
  const next = String(text || '').trim()
  if (!next) return
  const line = `[${timestampForTranscript()}] ${next}`
  aiTranscript.value = aiTranscript.value ? `${aiTranscript.value}\n${line}` : line
}

function speechRecognitionErrorMessage(error) {
  const raw = String(error?.message || error?.error || error || '').trim()
  const normalized = raw.toLowerCase()
  if (normalized.includes('quota') || normalized.includes('exceeded')) {
    return t('consultation.aiSpeechQuotaExceeded')
  }
  if (['not-allowed', 'service-not-allowed'].includes(normalized)
    || normalized.includes('permission')
    || normalized.includes('denied')) {
    return t('consultation.aiSpeechPermissionDenied')
  }
  return raw ? `${t('consultation.aiListenError')}: ${raw}` : t('consultation.aiListenError')
}

function startAiListening() {
  if (isReadOnly.value) return
  const SpeechRecognition = getSpeechRecognitionCtor()
  if (!SpeechRecognition) {
    ElMessage.warning(t('consultation.aiSpeechUnsupported'))
    return
  }
  if (aiListening.value) return
  aiInterimTranscript.value = ''
  aiRecognition = new SpeechRecognition()
  aiRecognition.continuous = true
  aiRecognition.interimResults = true
  aiRecognition.lang = aiSpeechLang.value
  aiRecognition.onresult = (event) => {
    let finalText = ''
    let interimText = ''
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const transcript = event.results[i]?.[0]?.transcript || ''
      if (event.results[i]?.isFinal) finalText += transcript
      else interimText += transcript
    }
    if (finalText.trim()) appendAiTranscript(finalText)
    aiInterimTranscript.value = interimText.trim()
  }
  aiRecognition.onerror = (event) => {
    const errorName = event?.error || 'speech-recognition'
    if (errorName !== 'no-speech') {
      aiListening.value = false
      ElMessage.warning(speechRecognitionErrorMessage(event))
    }
  }
  aiRecognition.onend = () => {
    aiInterimTranscript.value = ''
    if (!aiListening.value) return
    try {
      aiRecognition?.start()
    } catch {
      aiListening.value = false
    }
  }
  aiListening.value = true
  try {
    aiRecognition.start()
  } catch (error) {
    aiListening.value = false
    ElMessage.warning(speechRecognitionErrorMessage(error))
  }
}

function stopAiListening() {
  aiListening.value = false
  aiInterimTranscript.value = ''
  try {
    aiRecognition?.stop()
  } catch {
    // ignore browser recognition shutdown races
  }
}

function clearAiTranscript() {
  aiTranscript.value = ''
  aiInterimTranscript.value = ''
  aiLastApplied.value = null
}

async function applyAiAssistantNotes() {
  const transcript = aiTranscriptPreview.value.trim()
  if (!transcript) {
    ElMessage.warning(t('consultation.aiTranscriptRequired'))
    return
  }
  aiAnalyzing.value = true
  try {
    const result = await aiApi.consultationNotes({
      transcript,
      currentNotes: buildAiCurrentNotes(form.value),
      optionCatalog: aiOptionCatalog.value,
      locale: locale.value,
    })
    const stats = applyAiConsultationNotes(form.value, result, aiOptionCatalog.value)
    aiLastApplied.value = {
      at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      evidence: Array.isArray(result.evidence) ? result.evidence.slice(0, 6) : [],
      stats,
    }
    ElMessage.success(t('consultation.aiApplied'))
  } catch (error) {
    ElMessage.error(error?.message || t('consultation.aiApplyFailed'))
  } finally {
    aiAnalyzing.value = false
  }
}

function normalizePrescriptionPreference(value) {
  const preference = String(value || '').trim()
  return ['powder', 'raw_herbs', 'pills'].includes(preference) ? preference : 'raw_herbs'
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100
}

function resolveSelectedPriceLists(selection = form.value.servicePriceList) {
  const selected = String(selection || '').trim()
  if (!selected) return settingsStore.activePriceLists
  const byId = settingsStore.activePriceLists.filter((pl) => String(pl.id) === selected)
  if (byId.length > 0) return byId
  return settingsStore.activePriceLists.filter((pl) => String(pl.name || '').trim() === selected)
}

function normalizeServicePriceListSelection(selection) {
  const selected = String(selection || '').trim()
  if (!selected) return ''
  const byId = settingsStore.activePriceLists.filter((pl) => String(pl.id) === selected)
  if (byId.length === 1) return byId[0].id
  const byName = settingsStore.activePriceLists.filter((pl) => String(pl.name || '').trim() === selected)
  if (byName.length === 1) return byName[0].id
  return selected
}

async function refreshPricingSettingsIfNeeded({ force = false } = {}) {
  if (pricingSettingsRefreshing.value) return
  if (!force && settingsStore.activePriceLists.length > 0) return
  pricingSettingsRefreshing.value = true
  try {
    await settingsStore.refreshFromApi()
    form.value.servicePriceList = normalizeServicePriceListSelection(form.value.servicePriceList)
  } catch (error) {
    console.warn('Failed to refresh pricing settings:', error)
  } finally {
    pricingSettingsRefreshing.value = false
  }
}

function onPricingSelectVisible(open) {
  if (open) void refreshPricingSettingsIfNeeded()
}

function formatPerDoseSummary(row, quantity) {
  if (row.packetsPerDose != null && row.convertedQty != null && row.convertedUnit) {
    if (locale.value === 'zh-CN') {
      return `共 ${row.convertedQty}${row.convertedUnit} / ${quantity} 剂`
    }
    return `Total ${row.convertedQty}${row.convertedUnit} / ${quantity} doses`
  }
  const unit = row.unit || 'g'
  if (locale.value === 'zh-CN') {
    return `单剂 ${row.dosage}${unit} ×${quantity}`
  }
  return `Per dose ${row.dosage}${unit} ×${quantity}`
}

// ============ History and Medication ============
const historyMedExpanded = ref(true)
const editingHistoryMed = ref(false)
const editHistoryMedText = ref('')

// Build a strict first-consultation-driven history snapshot
const sortedPatientConsultations = computed(() => {
  const allConsults = consultStore.getPatientConsultations(patientId)
  if (!allConsults || allConsults.length === 0) return []
  return [...allConsults].sort((a, b) => {
    const dateDiff = new Date(a.date) - new Date(b.date)
    if (dateDiff !== 0) return dateDiff
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
  })
})

const firstConsultation = computed(() => sortedPatientConsultations.value[0] || null)
const currentConsultationId = computed(() => consultation.value?.id || consultId || form.value.id || null)
const treatmentReview = ref(null)
const reviewLoadFailed = ref(false)
const displayedTreatmentFeedback = computed(() => {
  if (!form.value.date) return form.value.feedback || ''
  if (!treatmentReview.value) return ''
  return treatmentReview.value.currentFeedback ?? form.value.feedback ?? ''
})
let reviewRequest = 0
async function loadTreatmentReview() {
  const sequence = ++reviewRequest
  const date = form.value.date
  treatmentReview.value = null
  reviewLoadFailed.value = false
  if (!date || (!isNew && !consultation.value?.id)) return
  try {
    const review = await consultationsApi.treatmentReview(patientId, currentConsultationId.value, date)
    if (sequence === reviewRequest) treatmentReview.value = review
  } catch {
    if (sequence === reviewRequest) reviewLoadFailed.value = true
  }
}
watch([() => consultation.value?.id, () => form.value.date], loadTreatmentReview, { immediate: true })
const visiblePrescriptions = computed(() => getActivePrescriptions(form.value))
const paymentRecords = computed(() => getPaymentRecords(form.value))
const paymentStatus = computed(() => getPaymentStatus(form.value))
const paidAmount = computed(() => getPaidAmount(form.value))
const outstandingAmount = computed(() => getOutstandingAmount(form.value))
const latestPaymentTime = computed(() => getLatestPaymentTime(form.value))
const documentRows = computed(() => mergeDocumentRows(form.value.documents || [], serverDocuments.value || []))
const invoicePaymentAmount = computed(() => Math.max(0, Number(outstandingAmount.value || 0)))
const canStartInvoicePaymentAction = computed(() =>
  canStartInvoicePayment({
    consultationId: currentConsultationId.value,
    outstandingAmount: outstandingAmount.value,
    consultationStatus: form.value.status,
  }),
)
const paymentMethodOptions = computed(() => getPaymentMethodOptions(t))

const firstConsultDate = computed(() => firstConsultation.value?.date || '')

const isCurrentFirstConsultation = computed(() => {
  if (!firstConsultation.value) return true
  return firstConsultation.value.id === currentConsultationId.value
})

function getConsultationHistoryText(consultationRecord) {
  return consultationRecord?.historyAndMedicationSnapshot
    || consultationRecord?.historyAndMedication
    || ''
}

const historyMedSourceText = computed(() => {
  if (firstConsultation.value) {
    const firstConsultText = getConsultationHistoryText(firstConsultation.value)
    if (firstConsultText) return firstConsultText
  }
  return form.value.historyAndMedicationSnapshot
    || form.value.historyAndMedication
    || (isApprenticeReadonly.value ? '' : patient.value?.historyAndMedication)
    || ''
})

const historyMedSourceConsultDate = computed(() => {
  return firstConsultation.value?.date
    || form.value.historyAndMedicationSourceConsultDate
    || form.value.date
    || ''
})

const historyMedSourceLabel = computed(() => {
  if (!firstConsultation.value) return 'Not linked to first consultation'
  if (!historyMedSourceConsultDate.value) return 'Source: first consultation'
  return `Source: first consultation (${historyMedSourceConsultDate.value})`
})

const historyMedSourceLabelText = computed(() => {
  if (!firstConsultation.value) return 'Not linked to first consultation'
  return 'Source: first consultation:'
})

function applyHistorySnapshotToForm(snapshotText = historyMedSourceText.value) {
  const sourceConsultation = firstConsultation.value
  form.value.historyAndMedication = snapshotText || ''
  form.value.historyAndMedicationSnapshot = snapshotText || ''
  form.value.historyAndMedicationSourceConsultId = sourceConsultation?.id || currentConsultationId.value || null
  form.value.historyAndMedicationSourceConsultDate = sourceConsultation?.date || form.value.date || ''
}

function startEditHistoryMed() {
  editHistoryMedText.value = historyMedSourceText.value
  editingHistoryMed.value = true
}

async function saveHistoryMed() {
  if (patient.value) {
    await patientsStore.updatePatient(patientId, {
      historyAndMedication: editHistoryMedText.value,
      historySourceConsultId: patient.value?.historySourceConsultId || consultId || form.value.id || null,
      historySourceConsultDate: patient.value?.historySourceConsultDate || firstConsultDate.value || form.value.date || '',
    })
    ElMessage.success(t('consultation.historyMedicationUpdated'))
  }
  editingHistoryMed.value = false
}

async function onCopySection(data) {
  const { diff, prescriptions, ...rest } = sanitizeCopiedConsultationData(data || {})
  if (diff) {
    form.value.diff = { ...form.value.diff, ...diff }
  }
  Object.assign(form.value, rest)
  if (Array.isArray(prescriptions)) {
    applyCopiedPrescriptions(prescriptions)
    try {
      await persistCopiedConsultationData({
        currentConsultationId: currentConsultationId.value,
        prescriptions: form.value.prescriptions,
        persistConsultationDraft,
        persistCopiedPrescriptions,
      })
    } catch (error) {
      ElMessage.error(error.message || t('common.operationFailed'))
      return
    }
  }
  form.value.servicePriceList = normalizeServicePriceListSelection(form.value.servicePriceList)
  ElMessage.success(t('consultation.copiedToRecord'))
}

function onUpdateField(data) {
  const sanitized = sanitizeCopiedConsultationData(data || {})
  // The comparison panel also allows typing a new prognosis for the current visit.
  if (Object.hasOwn(data || {}, 'prognosis') && !isReadOnly.value) sanitized.prognosis = data.prognosis
  if (sanitized.diff) {
    form.value.diff = { ...form.value.diff, ...sanitized.diff }
  } else {
    Object.assign(form.value, sanitized)
  }
  if (Object.prototype.hasOwnProperty.call(sanitized || {}, 'servicePriceList')) {
    form.value.servicePriceList = normalizeServicePriceListSelection(form.value.servicePriceList)
  }
}

function buildIntakeNarrative(intake) {
  const lines = []
  const fields = [
    ['Allergies', intake.allergies],
    ['Current medications', intake.currentMedications],
    ['Past medical history', intake.pastMedicalHistory || intake.medicalHistory],
    ['Family history', intake.familyHistory],
    ['Additional notes', intake.additionalNotes],
  ]
  for (const [label, value] of fields) {
    const text = Array.isArray(value) ? value.join(', ') : String(value || '').trim()
    if (text) lines.push(`${label}: ${text}`)
  }
  ;[intake.lifestyle, intake.femaleHealthSummary].forEach((value) => {
    const text = Array.isArray(value) ? value.join('\n') : String(value || '').trim()
    if (text) lines.push(text)
  })
  return lines.join('\n')
}

function applyIntakePrefill(intake) {
  if (!intake || typeof intake !== 'object') return

  if (intake.chiefComplaint) form.value.chiefComplaint = intake.chiefComplaint
  if (intake.chiefComplaintDuration) form.value.chiefComplaintDuration = normalizeChiefComplaintDuration(intake.chiefComplaintDuration)
  if (intake.chiefComplaintDescription) form.value.chiefComplaintDescription = intake.chiefComplaintDescription
  if (intake.progressOfDisease) form.value.progressOfDisease = intake.progressOfDisease
  if (intake.diff) {
    form.value.diff = normalizeDiff({ ...form.value.diff, ...intake.diff })
  }

  const narrative = buildIntakeNarrative(intake)
  if (narrative) {
    if (form.value.progressOfDisease && !form.value.progressOfDisease.includes(narrative)) {
      form.value.progressOfDisease = `${form.value.progressOfDisease}\n${narrative}`.trim()
    } else if (!form.value.progressOfDisease) {
      form.value.progressOfDisease = narrative
    }
  }
}

function findAutomaticAppointmentId() {
  const { patientId: visitPatientId, practitionerId, date } = form.value
  if (!visitPatientId || !practitionerId || !date) return null
  const visitDate = String(date).slice(0, 10)
  const candidates = appointmentsStore.getPatientAppointments(visitPatientId).filter((appointment) =>
    appointment.id
    && appointment.practitionerId === practitionerId
    && String(appointment.startTime || '').slice(0, 10) === visitDate
    && ['booked', 'confirmed'].includes(appointment.status)
    && appointment.serviceType !== 'time_block',
  )
  return candidates.length === 1 ? candidates[0].id : null
}

async function refreshTongueImagePreview() {
  const resource = form.value.diff?.tongueImageResource || form.value.diff?.tongueImage
  if (!resource) return
  try {
    form.value.diff.tongueImage = await filesApi.resolveUrl(resource)
  } catch (error) {
    console.warn('Failed to refresh tongue image preview:', error)
  }
}

function normalizeDocumentRow(doc = {}) {
  return {
    id: doc.id || doc.fileId || `${doc.resource || doc.filePath || doc.url || doc.name || doc.fileName}`,
    name: doc.name || doc.fileName || doc.originalName || 'Document',
    type: doc.type || doc.fileType || 'document',
    size: doc.size || doc.fileSize || 0,
    resource: doc.resource || doc.filePath || null,
    url: doc.url || doc.filePath || null,
    uploadedAt: doc.uploadedAt || doc.uploadTime || doc.createTime || '',
    serverFile: Boolean(doc.serverFile || doc.filePath || doc.fileName || doc.uploadTime),
  }
}

function mergeDocumentRows(localDocs = [], apiDocs = []) {
  const rows = []
  const seen = new Set()
  ;[...apiDocs, ...localDocs].forEach((doc) => {
    const row = normalizeDocumentRow(doc)
    const key = row.resource || row.url || row.id || row.name
    if (!key || seen.has(key)) return
    seen.add(key)
    rows.push(row)
  })
  return rows
}

let documentsRequestSeq = 0
async function loadConsultationFiles({ silent = true } = {}) {
  const requestSeq = ++documentsRequestSeq
  const id = currentConsultationId.value
  if (!id) {
    serverDocuments.value = []
    documentsLoading.value = false
    return
  }
  documentsLoading.value = true
  try {
    const files = await filesApi.listByConsultation(id)
    if (requestSeq !== documentsRequestSeq || id !== currentConsultationId.value) return
    serverDocuments.value = Array.isArray(files) ? files.map(normalizeDocumentRow) : []
  } catch (e) {
    if (requestSeq !== documentsRequestSeq || id !== currentConsultationId.value) return
    // A failed refresh must not hide files already confirmed by the server.
    if (!silent) ElMessage.error(e.message || t('consultation.uploadFailed'))
  } finally {
    if (requestSeq === documentsRequestSeq) documentsLoading.value = false
  }
}

async function saveHistoryMedStrict() {
  const nextText = editHistoryMedText.value || ''
  if (!firstConsultation.value) {
    applyHistorySnapshotToForm(nextText)
    if (patient.value) {
      await patientsStore.updatePatient(patientId, {
        historyAndMedication: nextText,
      })
    }
    ElMessage.success(t('consultation.historyMedicationUpdated'))
    editingHistoryMed.value = false
    return
  }

  const targetConsultation = firstConsultation.value
  const updatedSource = await consultStore.updateConsultation(targetConsultation.id, {
    ...targetConsultation,
    historyAndMedication: nextText,
    historyAndMedicationSnapshot: nextText,
    historyAndMedicationSourceConsultId: targetConsultation.id,
    historyAndMedicationSourceConsultDate: targetConsultation.date || '',
  })

  const sourceSnapshot = updatedSource?.historyAndMedicationSnapshot || nextText
  const sourceConsultId = updatedSource?.id || targetConsultation.id
  const sourceConsultDate = updatedSource?.date || targetConsultation.date || ''

  consultStore.syncPatientHistorySnapshot(patientId, sourceSnapshot, sourceConsultId, sourceConsultDate)
  applyHistorySnapshotToForm(sourceSnapshot)

  if (patient.value) {
    await patientsStore.updatePatient(patientId, {
      historyAndMedication: sourceSnapshot,
      historySourceConsultId: sourceConsultId,
      historySourceConsultDate: sourceConsultDate,
    })
  }

  ElMessage.success(t('consultation.historyMedicationSynchronized'))
  editingHistoryMed.value = false
}

async function hydrateCurrentConsultationFromApi(id, baselineSnapshot) {
  const requestSeq = ++consultationHydrationSeq
  try {
    const fresh = await consultStore.refreshConsultationFromApi(id)
    if (requestSeq !== consultationHydrationSeq || !fresh) return
    if (buildFormSnapshot() === baselineSnapshot) {
      applySavedConsultation(fresh)
      refreshTongueImagePreview()
      syncSavedSnapshot()
    } else {
      applySavedConsultationMetadata(fresh)
    }
  } catch (error) {
    console.warn('Failed to refresh consultation detail:', error)
  }
}

onMounted(() => {
  void refreshPricingSettingsIfNeeded({ force: true })
  formulasStore.refreshFromApi().catch(() => {})
  templatesStore.refreshFromApi().catch(() => {})
  acupointsStore.refreshFromApi().catch(() => {})
  if (isNew && (!form.value.currency || form.value.currency === 'CNY')) {
    form.value.currency = settingsStore.currency || 'CAD'
  }
  if (!isNew && consultId) {
    const existing = consultStore.getConsultation(consultId)
    if (existing) {
      applySavedConsultation(existing)
    }
  } else if (isNew) {
    const copyRaw = getStoredItem('tcm_copy_consult')
    if (copyRaw) {
      try {
        const copyData = sanitizeCopiedConsultationData(JSON.parse(copyRaw))
        Object.assign(form.value, copyData)
        form.value.date = todayDate()
        if (copyData.diff) form.value.diff = normalizeDiff(copyData.diff)
        if (copyData.acupuncture) form.value.acupuncture = normalizeAcuRows(copyData.acupuncture)
        if (copyData.prescriptions) {
          clearCopyCacheAfterSave = copyData.prescriptions.length > 0
          applyCopiedPrescriptions(copyData.prescriptions)
          persistCopiedPrescriptions(form.value.prescriptions).catch((error) => {
            ElMessage.error(error.message || t('common.operationFailed'))
          })
        }
        if (copyData.services) form.value.services = [...copyData.services]
        form.value.servicePriceList = normalizeServicePriceListSelection(form.value.servicePriceList)
        if (!form.value.currency || form.value.currency === 'CNY') {
          form.value.currency = settingsStore.currency || 'CAD'
        }
        ElMessage.info(t('consultation.autofilled'))
      } catch (error) {
        console.warn('Failed to parse copied consultation data:', error)
      }
      if (!clearCopyCacheAfterSave) removeStoredKey('tcm_copy_consult')
    }

    const patientAppts = appointmentsStore.getPatientAppointments(patientId)
    const latestAppt = patientAppts.find((appointment) => {
      const intake = appointment.intakeFormData
      if (!intake || typeof intake !== 'object') return false
      return Object.values(intake).some((value) => {
        if (Array.isArray(value)) return value.length > 0
        if (value && typeof value === 'object') return Object.keys(value).length > 0
        return String(value || '').trim() !== ''
      })
    })
    if (patient.value?.latestIntakeFormData) {
      applyIntakePrefill(patient.value.latestIntakeFormData)
    } else if (latestAppt?.intakeFormData) {
      applyIntakePrefill(latestAppt.intakeFormData)
    }
    // Intake can come from another visit; only a unique matching visit may be linked.
    form.value.appointmentId = findAutomaticAppointmentId()
  }

  refreshTongueImagePreview()
  if (currentConsultationId.value) {
    loadConsultationFiles().catch(() => {})
  }
  applyHistorySnapshotToForm()
  syncSavedSnapshot()
  if (!isNew && consultId) {
    hydrateCurrentConsultationFromApi(consultId, buildFormSnapshot())
  }
  window.addEventListener('beforeunload', handleBeforeUnload)
  window.addEventListener('focus', loadTreatmentReview)
})

watch(activeTab, (tab) => {
  if (tab === 'pricing') {
    void refreshPricingSettingsIfNeeded()
  }
  if (tab === 'documents') {
    loadConsultationFiles().catch(() => {})
  }
})

watch(() => settingsStore.activePriceLists.length, (count) => {
  if (count > 0) {
    form.value.servicePriceList = normalizeServicePriceListSelection(form.value.servicePriceList)
  }
})

watch(currentConsultationId, (id) => {
  if (!id) {
    documentsRequestSeq += 1
    serverDocuments.value = []
    documentsLoading.value = false
    return
  }
  if (activeTab.value === 'documents') {
    loadConsultationFiles().catch(() => {})
  }
})

onBeforeUnmount(() => {
  reviewRequest += 1
  window.removeEventListener('focus', loadTreatmentReview)
  documentsRequestSeq += 1
  consultationViewDisposed = true
  window.removeEventListener('beforeunload', handleBeforeUnload)
  stopAiListening()
})
const showRxDialog = ref(false)
const editingRxIdx = ref(-1)
const formulaSearch = ref('')
const rxAutosaving = ref(false)
const rxCompleting = ref(false)
const rxEditingSessionId = ref(0)
const suspendRxAutosave = ref(false)
const pendingRxAutosave = ref(false)
let rxAutosaveTimer = null
let rxAutosavePromise = null
const formulaSuggestions = computed(() => {
  if (!formulaSearch.value || formulaSearch.value.trim() === '') return []
  const q = formulaSearch.value.trim().toLowerCase()
  return formulasStore.activeFormulas.filter(f => f.name && f.name.toLowerCase().includes(q))
})
const rxForm = ref({
  id: '',
  formulaName: '',
  prescriptionType: normalizePrescriptionPreference(authStore.currentUser?.prescriptionPreference),
  quantity: 7,
  direction: TCM_OPTIONS.direction[0] || 'Take 1 bag twice a day',
  whereToGet: TCM_OPTIONS.whereToGet[0] || 'Clinic',
  preferredUnit: 'g',
  items: [],
  comments: '',
  rxStatus: 'editing',
})

function buildRxId() {
  return `rx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function beginRxEditingSession() {
  rxEditingSessionId.value += 1
  return rxEditingSessionId.value
}

function invalidateRxEditingSession() {
  rxEditingSessionId.value += 1
  return rxEditingSessionId.value
}

function openNewRx() {
  editingRxIdx.value = -1
  const defaultPreference = normalizePrescriptionPreference(authStore.currentUser?.prescriptionPreference)
  suspendRxAutosave.value = true
  rxForm.value = {
    id: buildRxId(),
    formulaName: '',
    prescriptionType: defaultPreference,
    quantity: 7,
    direction: TCM_OPTIONS.direction[0] || 'Take 1 bag twice a day',
    whereToGet: TCM_OPTIONS.whereToGet[0] || 'Clinic',
    preferredUnit: defaultPreference === 'powder' ? 'bag' : 'g',
    items: [],
    comments: '',
    rxStatus: 'editing',
  }
  beginRxEditingSession()
  suspendRxAutosave.value = false
  syncRxBaseline()
  showRxDialog.value = true
}

function resolvePrescriptionIndex(target) {
  if (typeof target === 'number') return target
  const rxId = typeof target === 'string' ? target : target?.id
  if (!rxId) return -1
  return form.value.prescriptions.findIndex((item) => item.id === rxId)
}

function openEditRx(target) {
  const idx = resolvePrescriptionIndex(target)
  if (idx < 0) return
  editingRxIdx.value = idx
  const oldRx = form.value.prescriptions[idx]
  suspendRxAutosave.value = true
  rxForm.value = {
    ...oldRx,
    items: (oldRx.items || []).map(i => ({ ...i })),
    rxStatus: oldRx?.rxStatus || getPrescriptionStatus(oldRx),
  }
  beginRxEditingSession()
  suspendRxAutosave.value = false
  syncRxBaseline()
  showRxDialog.value = true
}

function getPrescriptionTypeLabel(type) {
  const labels = {
    powder: 'Powder',
    raw_herbs: 'Raw herbs',
    pills: 'Pills',
  }
  return labels[type] || type || '-'
}

function isExternalPurchase(whereToGet) {
  const text = String(whereToGet || '').toLowerCase()
  return text.includes('external') || text.includes('外部')
}

function shouldUseClinicInventory(source = rxForm.value) {
  return !isExternalPurchase(source?.whereToGet) && source?.prescriptionType !== 'none'
}

function getHerbMeta(herbDictId, name = '') {
  const byId = herbDictId ? herbDictStore.getHerb(herbDictId) : null
  const trimmedName = String(name || '').trim()
  const byName = !byId && trimmedName
    ? herbDictStore.activeHerbs.find(
      (h) => h.name === trimmedName || h.name.split('(')[0] === trimmedName,
    )
    : null
  const herb = byId || byName || null
  return {
    herbDictId: herb?.id || herbDictId || null,
    pinyin: herb?.pinyin || '',
    latinName: herb?.latinName || '',
  }
}

function withHerbMeta(item = {}) {
  const meta = getHerbMeta(item.herbDictId, item.name || item.herbName)
  return {
    ...item,
    herbDictId: meta.herbDictId,
    pinyin: item.pinyin || meta.pinyin,
    latinName: item.latinName || meta.latinName,
  }
}

function formatSupplierDisplay(supplierName, gramsPerPacket) {
  const supplier = String(supplierName || '').trim()
  if (!supplier) return '-'

  const grams = Number(gramsPerPacket)
  if (Number.isFinite(grams) && grams > 0) {
    return `${supplier}(${grams}g)`
  }
  return supplier
}

function formatSupplierOption(candidate) {
  return formatSupplierDisplay(candidate?.supplier || 'Supplier', candidate?.gramsPerPacket)
}

function formatStockQuantity(row) {
  const value = Number(row?.inventoryStock || 0)
  if (!Number.isFinite(value)) return '0'
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '')
}

function getStockUnit(row) {
  const unit = rxForm.value.prescriptionType === 'powder' ? 'bag' : (row?.convertedUnit || row?.unit || '')
  const text = String(unit || '').trim().toLowerCase().replace(/\s+/g, '')
  return text === '包' || text === 'bag' || text === 'bag(包)' ? 'bag(包)' : unit
}

const herbSelectionGuard = new WeakSet()
const rxAutocompleteActive = ref(false)
let rxAutocompleteIdleTimer = null

function clearRxAutocompleteIdleTimer() {
  if (!rxAutocompleteIdleTimer) return
  clearTimeout(rxAutocompleteIdleTimer)
  rxAutocompleteIdleTimer = null
}

function markRxAutocompleteActivity(idleMs = 800) {
  rxAutocompleteActive.value = true
  clearRxAutocompleteIdleTimer()
  rxAutocompleteIdleTimer = setTimeout(() => {
    rxAutocompleteActive.value = false
    rxAutocompleteIdleTimer = null
    if (hasUnsavedRxDialogChanges.value) {
      scheduleRxAutosave()
    }
  }, idleMs)
}

function handleRxAutocompleteFocus() {
  markRxAutocompleteActivity()
}

function handleRxAutocompleteBlur() {
  markRxAutocompleteActivity(150)
}

function getPrescriptionInventoryCategory(type = rxForm.value.prescriptionType) {
  const categoryMap = {
    powder: 'powder',
    raw_herbs: 'raw_herbs',
    pills: 'pills',
  }
  return categoryMap[type] || 'raw_herbs'
}

function normalizeSuggestionKeyword(value) {
  return String(value || '').trim().toLowerCase()
}

function listScopedInventoryItems(category) {
  const branchId = branchesStore.currentBranchId
  return (inventoryStore.items || []).filter((item) => {
    if (!item?.isActive || item?.deletedAt) return false
    if (item.category !== category) return false
    return !branchId || item.branchId === branchId || !item.branchId
  })
}

function buildInventorySuggestion(item) {
  const herb = item.herbDictId ? herbDictStore.getHerb(item.herbDictId) : null
  return {
    value: item.name,
    source: 'inventory',
    herbDictId: item.herbDictId || null,
    pinyin: herb?.pinyin || '',
    latinName: herb?.latinName || '',
    inventoryId: item.id,
    supplierId: item.supplierId || null,
    supplierName: item.supplier || '',
    stock: Number(item.quantity || 0),
    stockUnit: item.unit || '',
    category: item.category,
    gramsPerPacket: item.gramsPerPacket || null,
  }
}

function formatHerbSuggestionSecondary(item) {
  if (item?.source === 'inventory') {
    const supplier = item.supplierName || 'Inventory'
    const stockText = `${item.stock ?? 0}${item.stockUnit || ''}`
    const gramsText = item.gramsPerPacket ? ` · ${item.gramsPerPacket}g` : ''
    return `${supplier} · ${stockText}${gramsText}`
  }
  return 'Herb Dict'
}

function clearRxItemInventoryBinding(row, { clearHerbDict = false } = {}) {
  row.inventoryId = null
  row.supplierId = null
  row.supplierName = ''
  row.inventoryStock = 0
  row.stockSufficient = false
  row.outOfStock = false
  row.allCandidates = []
  row.gramsPerPacket = null
  row.packetsPerDose = null
  row.convertedQty = rxForm.value.prescriptionType === 'none' ? null : row.convertedQty
  row.convertedUnit = rxForm.value.prescriptionType === 'none' ? '' : row.convertedUnit
  row.pricePerUnit = rxForm.value.prescriptionType === 'none' ? 0 : row.pricePerUnit
  row.subtotal = rxForm.value.prescriptionType === 'none' ? 0 : row.subtotal
  if (clearHerbDict) {
    row.herbDictId = null
    row.pinyin = ''
    row.latinName = ''
  }
}

function hasDispensingCompleted(source = form.value) {
  if (!source) return false
  if (source.dispensingCompleted) return true
  return Array.isArray(source.prescriptions)
    && source.prescriptions.some((prescription) => getPrescriptionStatus(prescription) === 'dispensed')
}

function resetDispensingState(target = form.value) {
  if (!target) return
  target.dispensingCompleted = false
  target.dispensingCompletedAt = null
  target.dispensedBy = null
  target.inventoryDeductedAt = null
  target.inventoryDeductedBy = null

  if (Object.prototype.hasOwnProperty.call(target, 'inventoryDeductedAtPayment')) {
    target.inventoryDeductedAtPayment = false
  }
  if (Object.prototype.hasOwnProperty.call(target, 'inventoryDeductedAtSave')) {
    target.inventoryDeductedAtSave = false
  }
  if (Array.isArray(target.prescriptions)) {
    target.prescriptions.forEach((prescription) => {
      if (getPrescriptionStatus(prescription) !== 'dispensed') {
        prescription.dispensingCompleted = false
      }
    })
  }
}

function isPrescriptionDispensed(row) {
  return getPrescriptionStatus(row) === 'dispensed'
}

function getPrescriptionStatusLabel(row) {
  const status = getPrescriptionStatus(row)
  if (status === 'editing') return t('consultation.rxStatusEditing')
  if (status === 'pending') return t('consultation.rxStatusPending')
  if (status === 'dispensed') return t('consultation.rxStatusDispensed')
  return status
}

function getPrescriptionStatusTagType(row) {
  const status = getPrescriptionStatus(row)
  if (status === 'editing') return 'info'
  if (status === 'pending') return 'warning'
  if (status === 'dispensed') return 'success'
  return 'info'
}

function getPaymentStatusLabel(source = form.value) {
  const status = getPaymentStatus(source)
  if (status === 'paid') return t('consultation.paymentStatusPaid')
  if (status === 'partial') return t('consultation.paymentStatusPartial')
  return t('consultation.paymentStatusUnpaid')
}

function getPaymentStatusTagType(source = form.value) {
  const status = getPaymentStatus(source)
  if (status === 'paid') return 'success'
  if (status === 'partial') return 'warning'
  return 'info'
}

function getPaymentRecordKey(record, index) {
  return record?.id || `${record?.date || 'payment'}-${index}`
}

function syncFormFromPrimaryPrescription() {
  const first = form.value.prescriptions.find((item) => getPrescriptionStatus(item) !== 'deleted')
  if (first) {
    form.value.herbals = (first.items || []).map(i => ({
      name: i.name,
      dosage: i.dosage,
      unit: i.unit,
      herbDictId: i.herbDictId || null,
      inventoryId: i.inventoryId || null,
      convertedQty: i.convertedQty ?? null,
      convertedUnit: i.convertedUnit || '',
      packetsPerDose: i.packetsPerDose ?? null,
      supplierId: i.supplierId || null,
      supplierName: i.supplierName || '',
    }))
    form.value.formulaName = first.formulaName
    form.value.prescriptionType = first.prescriptionType || 'raw_herbs'
    return
  }
  form.value.herbals = []
  form.value.formulaName = ''
  form.value.prescriptionType = 'none'
}

function applyCopiedPrescriptions(sourcePrescriptions = []) {
  // Keep the copied quantities until a successful inventory read. The page's
  // background bootstrap may still be loading when this copy is applied.
  pendingCopiedPrescriptions.value = sourcePrescriptions.length ? cloneJson(sourcePrescriptions, []) : null
  form.value.prescriptions = sourcePrescriptions.map((prescription) => ({
    ...cloneJson(prescription, {}),
    rxStatus: 'editing',
    deletedAt: null,
    dispensingCompleted: false,
    inventoryReservation: [],
    inventorySyncedAt: null,
  }))
  syncFormFromPrimaryPrescription()
  resetDispensingState(form.value)
}

async function prepareCopiedPrescriptions() {
  if (!pendingCopiedPrescriptions.value) return
  await inventoryStore.refreshFromApi({ force: true, throwOnError: true })
  if (consultationViewDisposed) throw new Error(t('common.operationFailed'))
  form.value.prescriptions = rehydrateCopiedPrescriptions(pendingCopiedPrescriptions.value, inventoryStore.items)
  pendingCopiedPrescriptions.value = null
  syncFormFromPrimaryPrescription()
}

function buildPrescriptionPayload(source = rxForm.value, overrideStatus = 'editing') {
  const usesClinicInventory = shouldUseClinicInventory(source)
  return {
    ...source,
    id: source.id || buildRxId(),
    inventoryReservation: usesClinicInventory ? (source.inventoryReservation || []) : [],
    inventorySyncedAt: usesClinicInventory ? (source.inventorySyncedAt || null) : null,
    subtotal: rxSubtotal.value,
    perDoseSubtotal: rxPerDoseSubtotal.value,
    rxStatus: overrideStatus,
    dispensingCompleted: overrideStatus === 'dispensed',
    items: (source.items || []).map((item) => {
      const next = withHerbMeta(item)
      if (!usesClinicInventory) {
        next.inventoryId = null
        next.inventoryStock = 0
        next.stockSufficient = true
        next.outOfStock = false
        next.allCandidates = []
        next.supplierId = null
        next.supplierName = ''
      }
      return next
    }),
  }
}

function hasPersistableRxDraft(source = rxForm.value) {
  return hasEditablePrescriptionItems(source)
}

function shouldPersistRxDraft(source = rxForm.value) {
  return shouldSyncPrescriptionDraft({
    source,
    existingPrescriptionIds: form.value.prescriptions.map((item) => item.id),
  })
}

function buildTotalsSourceWithPrescriptionStatus(prescriptionId, rxStatus) {
  const source = cloneJson(form.value, {})
  source.prescriptions = (source.prescriptions || []).map((item) => {
    if (item.id !== prescriptionId) return item
    const next = { ...item, rxStatus }
    if (rxStatus === 'deleted') {
      next.deletedAt = next.deletedAt || new Date().toISOString()
    } else {
      delete next.deletedAt
    }
    return next
  })
  return source
}

function buildRxTotals(source = form.value) {
  return calculateInvoiceTotals(source)
}

function updateEditingRxIndex(rxId) {
  editingRxIdx.value = form.value.prescriptions.findIndex((item) => item.id === rxId)
}

function syncRxFormFromConsultation(rxId) {
  if (!showRxDialog.value || !rxId) return
  const saved = form.value.prescriptions.find((item) => item.id === rxId)
  if (!saved) return
  suspendRxAutosave.value = true
  rxForm.value = {
    ...saved,
    items: (saved.items || []).map((item) => ({ ...item })),
  }
  suspendRxAutosave.value = false
  syncRxBaseline()
  updateEditingRxIndex(rxId)
}

async function ensureConsultationForPrescription() {
  if (currentConsultationId.value) return currentConsultationId.value
  const created = await persistConsultationDraft({ silent: true, syncRoute: false, flushRx: false })
  return created?.id || currentConsultationId.value
}

async function waitForConsultationSaveToFinish({ ignoreErrors = false } = {}) {
  if (!consultationSavePromise) return
  try {
    await consultationSavePromise
  } catch (error) {
    if (!ignoreErrors) throw error
  }
}

async function persistRxDraftPayload(payload) {
  const consultationId = await ensureConsultationForPrescription()
  if (!consultationId) throw new Error(t('consultation.saveBefore'))
  if (!flushingRxBeforeConsultationSave) {
    await waitForConsultationSaveToFinish()
  }
  return consultStore.syncPrescription(consultationId, {
    consultation: buildPersistPayload(),
    prescription: payload,
    totals: buildRxTotals(),
  })
}

async function syncPrescriptionDraft({ silent = true } = {}) {
  if (isReadOnly.value || suspendRxAutosave.value || !showRxDialog.value) return null
  const currentSnapshot = buildRxDraftSnapshot()
  if (shouldSkipRxAutosaveAfterSync({
    currentSnapshot,
    baselineSnapshot: rxEditorSnapshot.value,
  })) return null
  if (shouldQueueRxAutosave({
    rxSyncing: rxAutosaving.value,
    hasPendingChanges: hasUnsavedRxDialogChanges.value,
  })) {
    pendingRxAutosave.value = true
    return null
  }
  const payload = buildPrescriptionPayload(rxForm.value, 'editing')
  if (!shouldPersistRxDraft(payload)) return null

  const requestSnapshot = currentSnapshot
  const requestConsultationSnapshot = buildFormSnapshot()
  const requestStartedClean = !hasUnsavedConsultationChanges.value
  const requestSessionId = rxEditingSessionId.value
  pendingRxAutosave.value = false
  rxAutosaving.value = true
  const autosaveTask = persistRxDraftPayload(payload)
  rxAutosavePromise = autosaveTask
  try {
    const updated = await autosaveTask
    if (shouldApplyRxAutosaveResult({
      requestSessionId,
      activeSessionId: rxEditingSessionId.value,
      showDialog: showRxDialog.value,
    })) {
      applyPrescriptionResultAndMaybeSync(updated, requestConsultationSnapshot, requestStartedClean)
      if (buildRxDraftSnapshot() === requestSnapshot) {
        syncRxFormFromConsultation(payload.id)
      } else {
        updateEditingRxIndex(payload.id)
      }
    }
    return updated
  } finally {
    if (rxAutosavePromise === autosaveTask) {
      rxAutosavePromise = null
    }
    rxAutosaving.value = false
    if (pendingRxAutosave.value && hasUnsavedRxDialogChanges.value) {
      pendingRxAutosave.value = false
      scheduleRxAutosave()
    }
  }
}

async function waitForRxAutosaveToFinish({ ignoreErrors = false } = {}) {
  if (!rxAutosavePromise) return
  try {
    await rxAutosavePromise
  } catch (error) {
    if (!ignoreErrors) throw error
  }
}

function scheduleRxAutosave() {
  clearRxAutosaveTimer()
  if (!showRxDialog.value || suspendRxAutosave.value || isReadOnly.value) return
  if (rxAutocompleteActive.value) {
    rxAutosaveTimer = setTimeout(() => {
      if (hasUnsavedRxDialogChanges.value) {
        scheduleRxAutosave()
      }
    }, 250)
    return
  }
  rxAutosaveTimer = setTimeout(async () => {
    try {
      await syncPrescriptionDraft({ silent: true })
    } catch (error) {
      ElMessage.error(error.message || t('common.operationFailed'))
    }
  }, 500)
}

async function persistCopiedPrescriptions(sourcePrescriptions = []) {
  if (!Array.isArray(sourcePrescriptions) || sourcePrescriptions.length === 0) return
  // Persist all copied prescriptions and their parent together. The backend
  // reserves stock in this same transaction, including on initial creation.
  return persistConsultationDraft({ silent: true, syncRoute: true, flushRx: false })
}

watch(
  () => rxForm.value,
  () => {
    if (!hasUnsavedRxDialogChanges.value) return
    scheduleRxAutosave()
  },
  { deep: true },
)

// 处方抽屉加宽，使药材表格各列能完整放下、不再出现横向滚动 (bug 2)
const rxDrawerSize = computed(() => (isMobile.value ? '100%' : '960px'))
const sideDrawerSize = computed(() => (isMobile.value ? '100%' : '520px'))

// 处方表格高度随屏幕高度自适应：桌面端尽量多显示药材(约 16 味)，避免内部频繁滚动 (bug 2)
const viewportHeight = ref(typeof window !== 'undefined' ? window.innerHeight : 900)
function handleViewportResize() {
  if (typeof window !== 'undefined') viewportHeight.value = window.innerHeight
}
const rxTableMaxHeight = computed(() =>
  Math.max(560, viewportHeight.value - 230),
)
onMounted(() => {
  if (typeof window !== 'undefined') window.addEventListener('resize', handleViewportResize)
})
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('resize', handleViewportResize)
})

async function flushRxDraftBeforeConsultationSave() {
  if (!currentConsultationId.value || isReadOnly.value || suspendRxAutosave.value) {
    return
  }
  clearRxAutosaveTimer()
  flushingRxBeforeConsultationSave = true
  try {
    if (showRxDialog.value && hasUnsavedRxDialogChanges.value) {
      await syncPrescriptionDraft({ silent: true })
    }
    await waitForRxAutosaveToFinish()
  } finally {
    flushingRxBeforeConsultationSave = false
  }
}

async function persistConsultationDraft(options = {}) {
  if (consultationSavePromise) {
    await waitForConsultationSaveToFinish({ ignoreErrors: true })
  }
  const task = doPersistConsultationDraft(options)
  consultationSavePromise = task
  try {
    return await task
  } finally {
    if (consultationSavePromise === task) {
      consultationSavePromise = null
    }
  }
}

async function doPersistConsultationDraft({ silent = false, syncRoute = true, flushRx = true } = {}) {
  saving.value = true
  try {
    await prepareCopiedPrescriptions()
    if (flushRx) {
      await flushRxDraftBeforeConsultationSave()
    }
    applyHistorySnapshotToForm()
    if (isNew) {
      // Recheck after date edits or appointment refreshes, before persisting the link.
      form.value.appointmentId = findAutomaticAppointmentId()
    }
    const data = buildPersistPayload()
    const requestSnapshot = JSON.stringify(data)
    const targetId = currentConsultationId.value

    if (!targetId) {
      const created = await consultStore.createConsultation(data)
      if (clearCopyCacheAfterSave) {
        removeStoredKey('tcm_copy_consult')
        clearCopyCacheAfterSave = false
      }
      if (buildFormSnapshot() === requestSnapshot) {
        applySavedConsultation(created)
        refreshTongueImagePreview()
        syncSavedSnapshot()
      } else {
        applySavedConsultationMetadata(created)
        syncSavedSnapshotFromRequest(requestSnapshot)
      }
      if (syncRoute) {
        await navigateWithoutUnsavedPrompt(() => router.replace(`/patients/${patientId}/consultations/${created.id}`))
      }
      if (!silent) {
        ElMessage.success(t('consultation.draftSaved'))
      }
      return created
    }

    const updated = await consultStore.updateConsultation(targetId, data)
    if (!updated) {
      throw new Error(t('common.operationFailed'))
    }
    if (buildFormSnapshot() === requestSnapshot) {
      applySavedConsultation(updated)
      refreshTongueImagePreview()
      syncSavedSnapshot()
    } else {
      applySavedConsultationMetadata(updated)
      syncSavedSnapshotFromRequest(requestSnapshot)
    }
    if (!silent) {
      ElMessage.success(t('consultation.saved'))
    }
    if (syncRoute && isNew) {
      await navigateWithoutUnsavedPrompt(() => router.replace(`/patients/${patientId}/consultations/${targetId}`))
    }
    return updated
  } catch (e) {
    if (!silent) {
      ElMessage.error(e.message || t('common.operationFailed'))
    }
    throw e
  } finally {
    saving.value = false
  }
}

async function persistInvoicePricing({ silent = true } = {}) {
  const id = currentConsultationId.value
  if (!id || !canEditInvoicePricing.value) return null
  const updated = await consultStore.updateInvoicePricing(id, buildInvoicePricingPayload())
  if (updated) {
    applySavedConsultation(updated)
    syncSavedSnapshot()
    if (!silent) {
      ElMessage.success(t('consultation.saved'))
    }
  }
  return updated
}

async function persistBeforeInvoicePayment(options = {}) {
  if (!isReadOnly.value) {
    return persistConsultationDraft(options)
  }
  if (hasUnsavedConsultationChanges.value && canEditInvoicePricing.value) {
    return persistInvoicePricing(options)
  }
  return consultation.value || form.value
}

async function saveRx() {
  if (rxCompleting.value) return
  const rx = buildPrescriptionPayload(rxForm.value, 'pending')
  if (!hasPersistableRxDraft(rx)) {
    ElMessage.warning(t('admin.fillFormulaHerbs'))
    return
  }

  if (shouldUseClinicInventory(rx)) {
    const insufficientItems = rx.items.filter(i => i.stockSufficient === false)
    if (insufficientItems.length > 0) {
      const names = insufficientItems.map(i => i.name).join(', ')
      ElMessage.warning(t('consultation.stockInsufficient', { names }))
    }
  }

  rxCompleting.value = true
  clearRxAutosaveTimer()
  pendingRxAutosave.value = false
  suspendRxAutosave.value = true
  invalidateRxEditingSession()
  try {
    await waitForRxAutosaveToFinish({ ignoreErrors: true })
    const editingPayload = buildPrescriptionPayload(rxForm.value, 'editing')
    const syncRequestSnapshot = buildFormSnapshot()
    const syncRequestStartedClean = !hasUnsavedConsultationChanges.value
    const synced = await persistRxDraftPayload(editingPayload)
    applyPrescriptionResultAndMaybeSync(synced, syncRequestSnapshot, syncRequestStartedClean)
    syncRxFormFromConsultation(editingPayload.id)
    const consultationId = synced?.id || currentConsultationId.value
    if (!consultationId) throw new Error(t('consultation.saveBefore'))
    const completeRequestSnapshot = buildFormSnapshot()
    const completeRequestStartedClean = !hasUnsavedConsultationChanges.value
    const updated = await consultStore.completePrescription(consultationId, editingPayload.id, {
      totals: buildRxTotals(buildTotalsSourceWithPrescriptionStatus(editingPayload.id, 'pending')),
    })
    applyPrescriptionResultAndMaybeSync(updated, completeRequestSnapshot, completeRequestStartedClean)
    showRxDialog.value = false
  } catch (e) {
    ElMessage.error(e.message || t('common.operationFailed'))
  } finally {
    suspendRxAutosave.value = false
    rxCompleting.value = false
  }
}

async function deleteRx(target) {
  const idx = resolvePrescriptionIndex(target)
  if (idx < 0) return
  const targetRx = form.value.prescriptions[idx]
  if (!targetRx) return
  clearRxAutosaveTimer()
  pendingRxAutosave.value = false
  suspendRxAutosave.value = true
  invalidateRxEditingSession()
  await waitForRxAutosaveToFinish({ ignoreErrors: true })
  await waitForConsultationSaveToFinish({ ignoreErrors: true })
  if (!currentConsultationId.value) {
    form.value.prescriptions.splice(idx, 1)
    syncFormFromPrimaryPrescription()
    suspendRxAutosave.value = false
    return
  }
  try {
    const requestSnapshot = buildFormSnapshot()
    const requestStartedClean = !hasUnsavedConsultationChanges.value
    const updated = await consultStore.deletePrescription(currentConsultationId.value, targetRx.id, {
      totals: buildRxTotals(buildTotalsSourceWithPrescriptionStatus(targetRx.id, 'deleted')),
    })
    applyPrescriptionResultAndMaybeSync(updated, requestSnapshot, requestStartedClean)
    if (showRxDialog.value && rxForm.value.id === targetRx.id) showRxDialog.value = false
  } catch (error) {
    ElMessage.error(error.message || t('common.operationFailed'))
  } finally {
    suspendRxAutosave.value = false
  }
}

async function completeRxRow(row) {
  if (!row?.id || !currentConsultationId.value) return
  try {
    const shouldDrainRxAutosave = Boolean(showRxDialog.value || rxAutosavePromise)
    const isEditingSameRx = showRxDialog.value && rxForm.value.id === row.id
    if (shouldDrainRxAutosave) {
      clearRxAutosaveTimer()
      pendingRxAutosave.value = false
      invalidateRxEditingSession()
      await waitForRxAutosaveToFinish({ ignoreErrors: true })
    }
    const requestSnapshot = buildFormSnapshot()
    const requestStartedClean = !hasUnsavedConsultationChanges.value
    const updated = await consultStore.completePrescription(currentConsultationId.value, row.id, {
      totals: buildRxTotals(buildTotalsSourceWithPrescriptionStatus(row.id, 'pending')),
    })
    applyPrescriptionResultAndMaybeSync(updated, requestSnapshot, requestStartedClean)
    if (isEditingSameRx) {
      showRxDialog.value = false
    }
    ElMessage.success(t('consultation.rxCompleted'))
  } catch (error) {
    ElMessage.error(error.message || t('common.operationFailed'))
  }
}

async function reopenRxRow(row) {
  if (!row?.id || !currentConsultationId.value) return
  try {
    const requestSnapshot = buildFormSnapshot()
    const requestStartedClean = !hasUnsavedConsultationChanges.value
    const updated = await consultStore.reopenPrescription(currentConsultationId.value, row.id)
    applyPrescriptionResultAndMaybeSync(updated, requestSnapshot, requestStartedClean)
    ElMessage.success(t('consultation.rxReopened'))
  } catch (error) {
    ElMessage.error(error.message || t('common.operationFailed'))
  }
}

function buildPrintableConsultation(source = form.value) {
  return {
    ...source,
    prescriptions: (source.prescriptions || []).map((rx) => ({
      ...rx,
      items: (rx.items || []).map((item) => withHerbMeta(item)),
    })),
  }
}

function handlePrintRx(target) {
  const idx = resolvePrescriptionIndex(target)
  if (idx < 0) return
  const practitioner = authStore.users.find(u => u.id === form.value.practitionerId)
  const clinicName = settingsStore.clinicName || 'Clinic'
  printPrescription(buildPrintableConsultation(), patient.value, practitioner, clinicName, idx)
}

function addRxItem() {
  rxForm.value.items.unshift({
    name: '',
    herbDictId: null,
    pinyin: '',
    latinName: '',
    dosage: 0,
    unit: 'g',
    category: '',
    guijing: '',
    nature: '',
    taste: '',
    inventoryId: null,
    supplierId: null,
    supplierName: '',
    allCandidates: [],
    inventoryStock: 0,
    stockSufficient: false,
    outOfStock: false,
    pricePerUnit: 0,
    subtotal: 0,
  })
}

function removeRxItem(idx) {
  rxForm.value.items.splice(idx, 1)
}

function prescriptionSummaryLabel(prescription) {
  const summary = summarizePrescription(prescription)
  const amounts = Object.entries(summary.quantities).map(([unit, amount]) =>
    `${amount} ${['包', 'bag', 'packet', 'packets'].includes(unit) ? t('consultation.packets') : unit}`,
  ).join(' / ')
  return `${summary.herbCount}${t('consultation.herbCount')}${amounts ? ` · ${amounts}` : ''}`
}

const rxSubtotal = computed(() =>
  roundMoney(
    rxForm.value.items.reduce((sum, item) => {
      if (item?.subtotal != null) return sum + Number(item.subtotal || 0)
      const quantity = item?.convertedQty != null
        ? Number(item.convertedQty || 0)
        : Number(item?.dosage || 0) * Number(rxForm.value.quantity || 1)
      return sum + quantity * Number(item?.pricePerUnit || 0)
    }, 0),
  )
)

const rxPerDoseSubtotal = computed(() => {
  const quantity = Number(rxForm.value.quantity || 1)
  if (quantity <= 0) return rxSubtotal.value
  return roundMoney(rxSubtotal.value / quantity)
})

function getFormulaMergeKey(item) {
  const id = String(item?.herbDictId || '').trim()
  if (id) return `id:${id}`
  return `name:${String(item?.herbName || item?.name || '').trim().toLowerCase()}`
}

function toFormulaMergeItem(item = {}) {
  return {
    herbName: item.herbName || item.name || '',
    herbDictId: item.herbDictId || null,
    pinyin: item.pinyin || '',
    latinName: item.latinName || '',
    dosage: Number(item.dosage ?? item.originalDosage ?? 0) || 0,
    unit: item.unit || item.originalUnit || 'g',
    inventoryId: item.inventoryId || null,
    supplierId: item.supplierId || null,
    notes: item.notes || '',
  }
}

function mergeFormulaItemLists(existingItems = [], incomingItems = []) {
  const merged = []
  const indexByKey = new Map()

  function upsert(rawItem) {
    const item = toFormulaMergeItem(rawItem)
    const key = getFormulaMergeKey(item)
    if (!item.herbName || key === 'name:') return
    if (!indexByKey.has(key)) {
      indexByKey.set(key, merged.length)
      merged.push({ ...item })
      return
    }

    const index = indexByKey.get(key)
    const current = merged[index]
    const useIncomingDose = Number(item.dosage || 0) > Number(current.dosage || 0)
    merged[index] = {
      ...(useIncomingDose ? item : current),
      herbDictId: current.herbDictId || item.herbDictId || null,
      pinyin: current.pinyin || item.pinyin || '',
      latinName: current.latinName || item.latinName || '',
      inventoryId: current.inventoryId || item.inventoryId || null,
      supplierId: current.supplierId || item.supplierId || null,
      notes: [current.notes, item.notes].filter(Boolean).join(' / '),
    }
  }

  existingItems.forEach(upsert)
  incomingItems.forEach(upsert)
  return merged.map((item, index) => ({ ...item, sortOrder: index + 1 }))
}

function mergeFormulaNames(currentName, nextName) {
  const names = String(currentName || '')
    .split(/\s*\+\s*|[,，、]/)
    .map((item) => item.trim())
    .filter(Boolean)
  const next = String(nextName || '').trim()
  if (next && !names.includes(next)) names.push(next)
  return names.join(' + ')
}

// Apply a formula to the prescription dialog
function applyFormulaToDialog(formula) {
  rxForm.value.formulaName = mergeFormulaNames(rxForm.value.formulaName, formula.name)

  const prescType = rxForm.value.prescriptionType || 'raw_herbs'
  const qty = rxForm.value.quantity || 7
  const formulaItems = (formula.items || []).map((item) => {
    const meta = getHerbMeta(item.herbDictId, item.herbName || item.name)
    return {
      ...item,
      herbDictId: meta.herbDictId,
      pinyin: item.pinyin || meta.pinyin,
      latinName: item.latinName || meta.latinName,
    }
  })
  const mergedFormulaItems = mergeFormulaItemLists(rxForm.value.items || [], formulaItems)

  if (prescType === 'none') {
    rxForm.value.items = mergedFormulaItems.map(h => {
      return {
        name: h.herbName || h.name, herbDictId: h.herbDictId, dosage: h.dosage, unit: h.unit || 'g',
        pinyin: h.pinyin || '',
        latinName: h.latinName || '',
        convertedQty: null, convertedUnit: '', supplierName: '', supplierId: null,
        category: '', guijing: '', nature: '', taste: '', pricePerUnit: 0, subtotal: 0,
      }
    })
  } else {
    const result = calculatePrescription(
      mergedFormulaItems,
      qty,
      prescType,
      inventoryStore.items,
      null,
    )
    rxForm.value.items = result.items.map(r => ({
      name: r.name,
      herbDictId: r.herbDictId || null,
      pinyin: r.pinyin || '',
      latinName: r.latinName || '',
      dosage: r.originalDosage,
      unit: r.originalUnit,
      convertedQty: r.convertedQty,
      convertedUnit: r.convertedUnit,
      packetsPerDose: r.packetsPerDose,
      gramsPerPacket: r.gramsPerPacket,
      supplierId: r.supplierId,
      supplierName: r.supplierName,
      inventoryId: r.inventoryId,
      inventoryStock: r.inventoryStock,
      stockSufficient: r.stockSufficient,
      outOfStock: r.outOfStock,  // Bug 8
      allCandidates: r.allCandidates,
      category: '', guijing: '', nature: '', taste: '',
      pricePerUnit: r.pricePerUnit,
      subtotal: r.subtotal,
    }))
  }
  formulaSearch.value = ''
  ElMessage.success(t('consultation.formulaImported', { name: formula.name }))
}

// Recalculate prescription dialog items
function recalcRxItems() {
  const prescType = rxForm.value.prescriptionType || 'raw_herbs'
  if (rxForm.value.items.length === 0) return
  if (prescType === 'none') {
    rxForm.value.items.forEach((item) => {
      clearRxItemInventoryBinding(item)
      item.convertedQty = null
      item.convertedUnit = ''
      item.pricePerUnit = 0
      item.subtotal = 0
    })
    return
  }
  const qty = rxForm.value.quantity || 7

  const formulaItems = rxForm.value.items.map(i => withHerbMeta({
    herbName: i.name,
    herbDictId: i.herbDictId,
    pinyin: i.pinyin || '',
    latinName: i.latinName || '',
    dosage: i.dosage,
    unit: i.unit || 'g',
    inventoryId: i.inventoryId || null,
    supplierId: i.supplierId || null,
  }))
  const result = calculatePrescription(
    formulaItems, qty, prescType, inventoryStore.items, null,
  )
  result.items.forEach((r, idx) => {
    if (rxForm.value.items[idx]) {
      const item = rxForm.value.items[idx]
      item.convertedQty = r.convertedQty
      item.pinyin = item.pinyin || r.pinyin || ''
      item.latinName = item.latinName || r.latinName || ''
      item.convertedUnit = r.convertedUnit
      item.packetsPerDose = r.packetsPerDose
      item.gramsPerPacket = r.gramsPerPacket
      item.supplierId = r.supplierId
      item.supplierName = r.supplierName
      item.inventoryId = r.inventoryId
      item.inventoryStock = r.inventoryStock
      item.stockSufficient = r.stockSufficient
      item.outOfStock = r.outOfStock
      item.allCandidates = r.allCandidates
      item.pricePerUnit = r.pricePerUnit
      item.subtotal = r.subtotal
    }
  })
}

// Replace an item with a specific inventory candidate
  function switchSupplier(itemIdx, newInventoryItem) {
    const item = rxForm.value.items[itemIdx]
  if (!item || !newInventoryItem) return
  const updated = recalcWithSupplier(
    item,
    rxForm.value.quantity || 7,
    rxForm.value.prescriptionType || 'raw_herbs',
    newInventoryItem,
  )
  Object.assign(item, updated)
}

// ============ Search Helpers ============
function queryHerbs(row, queryString, cb) {
  const category = getPrescriptionInventoryCategory()
  const keyword = normalizeSuggestionKeyword(queryString || row?.name)
  const inventorySuggestions = listScopedInventoryItems(category)
    .filter((item) => {
      if (!keyword) return true
      const herb = item.herbDictId ? herbDictStore.getHerb(item.herbDictId) : null
      const haystack = normalizeSuggestionKeyword([
        item.name,
        item.supplier,
        item.alias,
        item.aliases,
        herb?.alias,
        herb?.pinyin,
        herb?.latinName,
      ].filter(Boolean).join(' '))
      return haystack.includes(keyword)
    })
    .map(buildInventorySuggestion)
    .slice(0, 20)

  const inventoryHerbIds = new Set(inventorySuggestions.map((item) => item.herbDictId).filter(Boolean))
  const herbMatches = keyword
    ? herbDictStore.findByName(queryString)
    : herbDictStore.activeHerbs.slice(0, 12)
  const herbSuggestions = herbMatches
    .filter((herb) => !inventoryHerbIds.has(herb.id))
    .map((herb) => ({
      value: herb.name,
      source: 'herbDict',
      herbDictId: herb.id,
      pinyin: herb.pinyin || '',
      latinName: herb.latinName || '',
    }))
    .slice(0, 12)

  markRxAutocompleteActivity()

  cb([...inventorySuggestions, ...herbSuggestions])
}
function handleHerbSelect(item, row) {
  clearRxAutocompleteIdleTimer()
  rxAutocompleteActive.value = false
  row.name = item.value
  row.herbDictId = item.herbDictId || item.id || null
  row.pinyin = item.pinyin || ''
  row.latinName = item.latinName || ''
  if (item.source === 'inventory') {
    row.inventoryId = item.inventoryId || null
    row.supplierId = item.supplierId || null
    row.supplierName = item.supplierName || ''
  } else {
    clearRxItemInventoryBinding(row)
  }
  herbSelectionGuard.add(row)
  recalcRxItems()
}

function handleHerbInputChange(row) {
  if (herbSelectionGuard.has(row)) {
    herbSelectionGuard.delete(row)
    return
  }
  clearRxItemInventoryBinding(row, { clearHerbDict: true })
  if (row.name && row.name.trim()) {
    const exactMatch = herbDictStore.activeHerbs.find(
      (h) => h.name === row.name.trim() || h.name.split('(')[0] === row.name.trim(),
    )
    if (exactMatch) {
      row.herbDictId = exactMatch.id
      row.pinyin = exactMatch.pinyin || ''
      row.latinName = exactMatch.latinName || ''
    }
  }
  recalcRxItems()
}

// ============ Acupuncture ============
function addAcu() { form.value.acupuncture.unshift({ point: '', side: 'bilateral', notes: '' }) }
function removeAcu(i) { form.value.acupuncture.splice(i, 1) }

function applyAcuTemplate(templateId) {
  const tpl = templatesStore.getTemplate(templateId)
  if (!tpl || !tpl.acupoints || tpl.acupoints.length === 0) return
  const templateRows = normalizeAcuRows((tpl.acupoints || []).map((acu) => ({
    point: acu,
    side: 'bilateral',
    notes: typeof acu === 'object' ? (acu.method || acu.notes || '') : '',
  })))
  if (!templateRows.length) {
    ElMessage.warning('Template acupoints are not in the acupoint dictionary')
    return
  }
  form.value.acupuncture = normalizeAcuRows([...form.value.acupuncture, ...templateRows])
}

function validTemplateAcupointCount(template) {
  return normalizeAcuRows((template?.acupoints || []).map((acu) => ({
    point: acu,
    side: 'bilateral',
    notes: typeof acu === 'object' ? (acu.method || acu.notes || '') : '',
  }))).length
}

// ============ Services ============
const serviceScopePractitioner = computed(() =>
  authStore.getUserById(form.value.practitionerId) || authStore.currentUser,
)
const authorizedServiceKeys = computed(() => getAuthorizedServiceKeys(serviceScopePractitioner.value))
const serviceSelectionRestricted = computed(() => authorizedServiceKeys.value.length > 0)

function normalizeServiceMatchText(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
}

function isAuthorizedPriceListItem(name) {
  if (!serviceSelectionRestricted.value) return true
  const normalizedName = normalizeServiceMatchText(name)
  if (!normalizedName) return false
  return authorizedServiceKeys.value.some((serviceKey) => {
    const config = settingsStore.serviceTypes?.[serviceKey] || {}
    const candidates = [
      serviceKey,
      config.label,
      ...String(serviceKey || '').split('_'),
    ]
    return candidates.some((candidate) => {
      const normalizedCandidate = normalizeServiceMatchText(candidate)
      return normalizedCandidate && (normalizedName.includes(normalizedCandidate) || normalizedCandidate.includes(normalizedName))
    })
  })
}

function addService() {
  if (serviceSelectionRestricted.value && priceListServiceOptions.value.length === 0) {
    ElMessage.warning(t('consultation.noAuthorizedServices'))
    return
  }
  form.value.services.push({ name: '', price: 0, quantity: 1, manualDiscount: 0, taxable: true })
}
function removeService(i) { form.value.services.splice(i, 1) }

// Aggregate items from the selected price list, or all active price lists when none is selected.
const priceListServiceOptions = computed(() => {
  const options = []
  const selectedPriceLists = resolveSelectedPriceLists()
  const showSource = selectedPriceLists.length !== 1 || !form.value.servicePriceList

  selectedPriceLists.forEach((priceList) => {
    const items = Array.isArray(priceList.items) ? priceList.items : []
    items.forEach((item, index) => {
      const name = String(item?.name || '').trim()
      if (!name || !isAuthorizedPriceListItem(name)) return
      const value = `${priceList.id || priceList.name || 'price-list'}-${name}-${index}`
      options.push({
        key: value,
        value,
        name,
        serviceKey: Object.keys(settingsStore.serviceTypes).find((key) => normalizeServiceMatchText(settingsStore.serviceTypes[key].label) === normalizeServiceMatchText(name)) || '',
        revenueCategory: getRevenueCategory({ name }, settingsStore.serviceTypes, settingsStore.serviceRevenueCategories),
        price: Number(item.price || 0),
        taxable: ['herbs', 'others'].includes(getRevenueCategory({ name }, settingsStore.serviceTypes, settingsStore.serviceRevenueCategories)),
        priceListName: priceList.name || '',
        showSource,
      })
    })
  })
  return options
})

function onServiceSelect(row, selectedValue) {
  const match = priceListServiceOptions.value.find(o => o.value === selectedValue)
  if (match) {
    row.name = match.name
    row.price = match.price
    row.taxable = match.taxable
    row.serviceKey = match.serviceKey
    row.revenueCategory = match.revenueCategory
  }
}

// ============ Totals ============
const effectiveTaxRate = computed(() => {
  if (form.value.overrideTaxRate !== null && form.value.overrideTaxRate !== undefined) {
    return form.value.overrideTaxRate
  }
  return settingsStore.taxRate
})
function getServiceExtended(sv) {
  return serviceExtended(sv)
}
function getEffectiveTaxRateFor(source = form.value) {
  if (source?.overrideTaxRate !== null && source?.overrideTaxRate !== undefined) {
    return source.overrideTaxRate
  }
  return settingsStore.taxRate
}
function getServiceTax(sv, source = form.value) {
  return serviceTax(sv, getEffectiveTaxRateFor(source))
}
function getTotalServiceFor(source = form.value) {
  return (source.services || []).reduce((s, sv) => s + getServiceExtended(sv), 0)
}
function calculateInvoiceTotals(source = form.value) {
  return computeInvoiceTotals(source, settingsStore.taxRate)
}
const totalService = computed(() =>
  getTotalServiceFor(form.value),
)
// 处方总额：单剂价格 × 数量
const totalRxAmount = computed(() =>
  getBillablePrescriptionTotal(form.value)
)
const invoiceTotals = computed(() => {
  // Settled invoices keep the amounts actually charged; opening historical
  // records must not recalculate them using a newer tax rule or clinic setting.
  if (!canEditInvoicePricing.value && form.value.totalAmount != null) {
    const tax = Number(form.value.taxAmount) || 0
    const total = Number(form.value.totalAmount) || 0
    return { totalAmount: total, taxAmount: tax, totalWithoutTax: Number(form.value.totalWithoutTax ?? (total - tax)) }
  }
  return calculateInvoiceTotals(form.value)
})
const totalWithoutTax = computed(() => invoiceTotals.value.totalWithoutTax)
const taxAmount = computed(() => invoiceTotals.value.taxAmount)
const totalAmount = computed(() => invoiceTotals.value.totalAmount)

const invoicePractitioner = computed(() =>
  authStore.getUserById(form.value.practitionerId) || authStore.currentUser,
)
const patientFullAddress = computed(() => {
  const p = patient.value
  if (!p) return ''
  const parts = [
    p.addressStreet || p.address,
    p.addressCity,
    p.addressState ? getProvinceLabel(p.addressCountry, p.addressState) : '',
    p.addressPostal,
    p.addressCountry ? getCountryLabel(p.addressCountry) : '',
  ].filter(Boolean)
  return parts.join(', ')
})
const billableRxForInvoice = computed(() => getBillablePrescriptions(form.value))

// ============ Save / Finalize ============
async function saveDraft() {
  await persistConsultationDraft()
}

async function completeConsultation() {
  if (!form.value.chiefComplaint) return ElMessage.warning(t('consultation.fillChiefComplaint'))
  try {
    const saved = await persistConsultationDraft({ silent: true })
    const id = saved?.id || currentConsultationId.value
    if (id) {
      await consultStore.completeConsultation(id)
      await appointmentsStore.refreshFromApi().catch((error) => {
        console.warn('Failed to refresh appointments after consultation completion:', error)
      })
      ElMessage.success(t('consultation.completed'))
      await navigateWithoutUnsavedPrompt(() => router.push(`/patients/${patientId}`))
    }
  } catch (e) {
    ElMessage.error(e.message)
  }
}

async function markPaid() {
  const amount = outstandingAmount.value
  if (amount <= 0) {
    ElMessage.info(t('consultation.noPendingAmount'))
    return
  }

  try {
    await ElMessageBox.confirm(
      t('consultation.confirmRecordPayment', { amount: amount.toFixed(2) }),
      t('consultation.confirmPayTitle'),
      { type: 'warning' },
    )
    const saved = await persistConsultationDraft({ silent: true })
    const id = saved?.id || currentConsultationId.value
    if (id) {
      const updated = await consultStore.markAsPaid(id, {
        paymentMethod: 'manual',
        amount,
      })
      if (updated) {
        applySavedConsultation(updated)
        syncSavedSnapshot()
      }
      ElMessage.success(t('consultation.paymentRecorded'))
    }
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(e.message)
  }
}

async function reactivateConsultation() {
  const id = consultId || consultation.value?.id
  if (!id) return
  try {
    await ElMessageBox.confirm(
      'Reactivate 后会进入下一版本，并允许继续编辑这条问诊。',
      t('common.confirm'),
      { type: 'warning' },
    )
    const updated = await consultStore.reactivateConsultation(id)
    if (updated) {
      applySavedConsultation(updated)
      syncSavedSnapshot()
    }
    ElMessage.success('Consultation reactivated')
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(e.message)
  }
}

async function deleteConsultation() {
  try {
    await ElMessageBox.confirm(t('consultation.confirmDelete'), t('consultation.confirmDeleteTitle'), { type: 'warning' })
    clearRxAutosaveTimer()
    pendingRxAutosave.value = false
    suspendRxAutosave.value = true
    await waitForRxAutosaveToFinish({ ignoreErrors: true })
    await waitForConsultationSaveToFinish({ ignoreErrors: true })
    const id = consultId || consultation.value?.id
    if (id) {
      const ok = await consultStore.deleteConsultation(id)
      if (ok) { ElMessage.success(t('consultation.deleted')); await navigateWithoutUnsavedPrompt(() => router.push(`/patients/${patientId}`)) }
      else ElMessage.error(t('consultation.cannotDeletePaid'))
    }
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(e.message)
  } finally {
    suspendRxAutosave.value = false
  }
}

function openInvoicePaymentDialog() {
  if (!currentConsultationId.value) {
    ElMessage.warning(t('consultation.saveBefore'))
    return
  }
  if (invoicePaymentAmount.value <= 0) {
    ElMessage.info(t('consultation.noPendingAmount'))
    return
  }
  invoicePaymentMethod.value = normalizePaymentMethodValue(invoicePaymentMethod.value) || 'bankcard'
  showInvoicePaymentDialog.value = true
}

async function finalizeInvoicePayment(method) {
  const id = currentConsultationId.value
  if (!id) {
    ElMessage.warning(t('consultation.saveBefore'))
    return
  }
  if (invoicePaymentSubmitting.value) return
  invoicePaymentSubmitting.value = true
  try {
    const { savedConsultation, outstandingAmount: refreshedOutstanding } =
      await resolveInvoicePaymentAfterSave(persistBeforeInvoicePayment)

    if (refreshedOutstanding <= 0) {
      showInvoicePaymentDialog.value = false
      showPosSimulationDialog.value = false
      pendingPosPaymentMethod.value = ''
      ElMessage.info(t('consultation.noPendingAmount'))
      return
    }

    const paymentId = savedConsultation?.id || currentConsultationId.value
    const updated = await consultStore.markAsPaid(paymentId, {
      paymentMethod: method,
      amount: refreshedOutstanding,
    })
    if (updated) {
      applySavedConsultation(updated)
      syncSavedSnapshot()
    }
    showInvoicePaymentDialog.value = false
    showPosSimulationDialog.value = false
    pendingPosPaymentMethod.value = ''
    ElMessage.success(t('consultation.paymentRecorded'))
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(e.message)
  } finally {
    invoicePaymentSubmitting.value = false
  }
}

async function handleStartInvoicePayment() {
  const method = normalizePaymentMethodValue(invoicePaymentMethod.value) || 'bankcard'
  if (requiresStripeTerminal(method)) {
    if (invoicePaymentSubmitting.value) return
    invoicePaymentSubmitting.value = true
    try {
      const { savedConsultation, outstandingAmount: refreshedOutstanding } =
        await resolveInvoicePaymentAfterSave(persistBeforeInvoicePayment)
      if (refreshedOutstanding <= 0) {
        showInvoicePaymentDialog.value = false
        ElMessage.info(t('consultation.noPendingAmount'))
        return
      }
      const paymentId = savedConsultation?.id || currentConsultationId.value
      pendingPosPaymentMethod.value = method
      showInvoicePaymentDialog.value = false
      showPosSimulationDialog.value = true
      await runStripeTerminalPayment(paymentId)
      await consultStore.refreshFromApi()
      const updated = consultStore.getConsultation(paymentId)
      if (updated) {
        applySavedConsultation(updated)
        syncSavedSnapshot()
      }
      showPosSimulationDialog.value = false
      pendingPosPaymentMethod.value = ''
      ElMessage.success(t('consultation.paymentRecorded'))
    } catch (e) {
      showPosSimulationDialog.value = false
      pendingPosPaymentMethod.value = ''
      ElMessage.error(e.message || t('consultation.paymentFailed'))
    } finally {
      invoicePaymentSubmitting.value = false
    }
    return
  }
  await finalizeInvoicePayment(method)
}

async function handlePosSimulationSuccess() {
  const method = normalizePaymentMethodValue(pendingPosPaymentMethod.value || invoicePaymentMethod.value) || 'bankcard'
  await finalizeInvoicePayment(method)
}

function handlePosSimulationCancel() {
  pendingPosPaymentMethod.value = ''
  showPosSimulationDialog.value = false
}

function getUnsavedLeaveMessageKey() {
  if (hasUnsavedRxDialogChanges.value && !hasUnsavedConsultationChanges.value) {
    return 'consultation.unsavedPrescriptionLeaveMessage'
  }
  return 'consultation.unsavedLeaveMessage'
}

async function confirmUnsavedChanges(messageKey = getUnsavedLeaveMessageKey()) {
  try {
    await ElMessageBox.confirm(
      t(messageKey),
      t('consultation.unsavedLeaveTitle'),
      {
        type: 'warning',
        confirmButtonText: t('common.confirm'),
        cancelButtonText: t('common.cancel'),
      },
    )
    return true
  } catch (e) {
    return false
  }
}

async function requestCloseRxDialog() {
  if (hasUnsavedRxDialogChanges.value) {
    const confirmed = await confirmUnsavedChanges('consultation.unsavedPrescriptionLeaveMessage')
    if (!confirmed) return
  }
  clearRxAutosaveTimer()
  pendingRxAutosave.value = false
  invalidateRxEditingSession()
  showRxDialog.value = false
}

async function handleRxDrawerBeforeClose(done) {
  if (hasUnsavedRxDialogChanges.value) {
    const confirmed = await confirmUnsavedChanges('consultation.unsavedPrescriptionLeaveMessage')
    if (!confirmed) return
  }
  clearRxAutosaveTimer()
  pendingRxAutosave.value = false
  invalidateRxEditingSession()
  done()
}

function handleRxDialogClosed() {
  clearRxAutosaveTimer()
  pendingRxAutosave.value = false
  invalidateRxEditingSession()
  resetRxEditorState()
}

function handleBeforeUnload(event) {
  if (bypassUnsavedPrompt.value || !hasPendingUnsavedChanges.value) return
  event.preventDefault()
  event.returnValue = ''
}

onBeforeRouteLeave(async () => {
  if (bypassUnsavedPrompt.value || !hasPendingUnsavedChanges.value) return true
  return confirmUnsavedChanges()
})


async function handleExportPdf() {
  await handleGeneratePdf()
}
const CURRENCY_SYMBOLS = { CAD: '$', USD: '$' }
const cs = computed(() => CURRENCY_SYMBOLS[form.value.currency] || `${form.value.currency || settingsStore.currency || 'CAD'} `)
const currencyLabel = computed(() => form.value.currency || settingsStore.currency || 'CAD')

const SIDE_OPTIONS = [
  { label: 'Bilateral', value: 'bilateral' },
  { label: 'Left', value: 'left' },
  { label: 'Right', value: 'right' },
]

// ============ ?============
async function handleTongueUpload(file) {
  const rawFile = file.raw || file
  let uploadFile
  try {
    uploadFile = await compressImageFile(rawFile, { maxBytes: 512 * 1024, maxWidth: 1280, maxHeight: 1280 })
  } catch (e) {
    ElMessage.error(e.message || t('consultation.uploadFailed'))
    return false
  }
  if (uploadFile.size > 512 * 1024) {
    ElMessage.warning(t('consultation.imageMaxSize'))
    return false
  }
  try {
    const res = await filesApi.upload(uploadFile, {
      patientId,
      consultationId: form.value.id || undefined,
      fileType: 'tongue_image',
    })
    if (!form.value.diff) form.value.diff = {}
    form.value.diff.tongueImageResource = res.resource || res.filePath || null
    form.value.diff.tongueImage = res.url || res.filePath || res.fileName
    ElMessage.success(t('consultation.tongueImageUploaded'))
  } catch (e) {
    ElMessage.error(e.message || t('consultation.uploadFailed'))
  }
  return false
}

function removeTongueImage() {
  form.value.diff.tongueImage = null
  form.value.diff.tongueImageResource = null
}

// ============ ?============
async function handleDocUpload(file) {
  if (documentUploading.value) return false
  const rawFile = file.raw || file
  if (rawFile.size > 5 * 1024 * 1024) {
    ElMessage.warning(t('consultation.fileMaxSize'))
    return false
  }
  documentUploading.value = true
  try {
    const res = await filesApi.upload(rawFile, {
      patientId,
      consultationId: form.value.id || undefined,
      fileType: 'document',
    })
    form.value.documents.push({
      id: res.id || res.fileId,
      name: res.fileName || res.originalName || rawFile.name,
      type: rawFile.type || 'application/octet-stream',
      size: res.fileSize || rawFile.size,
      filePath: res.filePath || res.resource || null,
      resource: res.resource || res.filePath || null,
      url: res.url || res.filePath || res.fileName,
      uploadedAt: new Date().toISOString(),
    })
    await loadConsultationFiles()
    ElMessage.success(t('consultation.fileUploaded'))
  } catch (e) {
    ElMessage.error(e.message || t('consultation.uploadFailed'))
  } finally {
    documentUploading.value = false
  }
  return false
}

function removeLocalDocumentByRow(row) {
  const key = row?.resource || row?.url || row?.id || row?.name
  const index = form.value.documents.findIndex((doc) => {
    const normalized = normalizeDocumentRow(doc)
    return (normalized.resource || normalized.url || normalized.id || normalized.name) === key
  })
  if (index >= 0) form.value.documents.splice(index, 1)
}

async function removeDocumentByRow(row) {
  if (!row) return
  try {
    await ElMessageBox.confirm(
      `确定删除文件「${row.name || 'Document'}」？`,
      t('consultation.confirmDeleteTitle'),
      { type: 'warning' },
    )
    if (row.serverFile && row.id) {
      await filesApi.remove(row.id)
      // Older list requests may still contain this file after deletion succeeds.
      documentsRequestSeq += 1
      serverDocuments.value = serverDocuments.value.filter((doc) => String(doc.id) !== String(row.id))
    }
    removeLocalDocumentByRow(row)
    await loadConsultationFiles()
    ElMessage.success(t('common.deleted'))
  } catch (error) {
    if (error !== 'cancel' && error !== 'close') {
      ElMessage.error(error.message || t('common.operationFailed'))
    }
  }
}

function formatDocumentType(row) {
  const type = row?.type || ''
  if (!type) return '-'
  if (type.includes('/')) return type.split('/').pop() || type
  return type.replace(/_/g, ' ')
}

async function previewDocument(doc) {
  const src = doc.resource || doc.url || doc.data
  if (src) {
    try {
      await filesApi.open(src)
    } catch (e) {
      ElMessage.error(e.message || t('consultation.uploadFailed'))
    }
  }
}

function checkStorageCapacity() {
  try {
    const used = new Blob(Object.values(localStorage)).size
    const limit = 5 * 1024 * 1024
    if (used > limit * 0.8) {
      ElMessage.warning(t('consultation.storageWarning', { size: (used / 1024 / 1024).toFixed(1) }))
    }
  } catch (e) { /* ignore */ }
}

// ============ PDF ?============
async function generateReportPdf({ openFile = true } = {}) {
  const id = consultId || consultation.value?.id
  if (!id) {
    ElMessage.warning(t('consultation.saveBefore'))
    return null
  }
  reportPdfGenerating.value = true
  try {
    if (!isReadOnly.value) {
      await persistConsultationDraft({ silent: true, syncRoute: false })
    }
    const res = await consultationsApi.generateReport(id)
    const pdfUrl = res.url || res.pdfUrl || res.filePath
    form.value.reportPdfUrl = res.url || res.pdfUrl || form.value.reportPdfUrl
    form.value.reportPdfPath = res.filePath || res.resource || form.value.reportPdfPath
    form.value.consultationPdfUrl = form.value.reportPdfUrl
    form.value.consultationPdfPath = form.value.reportPdfPath
    await loadConsultationFiles()
    if (openFile && pdfUrl) {
      await filesApi.open(pdfUrl)
    }
    return res
  } catch (e) {
    ElMessage.error(t('consultation.pdfFailed') + (e.message || ''))
    return null
  } finally {
    reportPdfGenerating.value = false
  }
}

async function handleGeneratePdf() {
  await generateReportPdf({ openFile: true })
}

async function generateInvoicePdf({ openFile = true } = {}) {
  let id = currentConsultationId.value || consultId || consultation.value?.id
  if (!id) {
    ElMessage.warning(t('consultation.saveBefore'))
    return null
  }
  invoicePdfGenerating.value = true
  try {
    if (!isReadOnly.value && hasUnsavedConsultationChanges.value) {
      const saved = await persistConsultationDraft({ silent: true, syncRoute: false })
      id = saved?.id || currentConsultationId.value || id
    } else if (isReadOnly.value && hasUnsavedConsultationChanges.value && canEditInvoicePricing.value) {
      const saved = await persistInvoicePricing({ silent: true })
      id = saved?.id || currentConsultationId.value || id
    }
    const res = await consultationsApi.generateInvoice(id)
    const pdfUrl = res.url || res.pdfUrl || res.filePath
    form.value.invoicePdfUrl = res.url || res.pdfUrl || form.value.invoicePdfUrl
    form.value.invoicePdfPath = res.filePath || res.resource || form.value.invoicePdfPath
    await loadConsultationFiles()
    if (openFile && pdfUrl) {
      await filesApi.open(pdfUrl)
    }
    return res
  } catch (e) {
    ElMessage.error(t('consultation.pdfFailed') + (e.message || ''))
    return null
  } finally {
    invoicePdfGenerating.value = false
  }
}

async function handleGenerateInvoicePdf() {
  await generateInvoicePdf({ openFile: true })
}

// ============ ?============
async function handleSendReport() {
  if (!patient.value?.emails?.[0] && !patient.value?.email) {
    ElMessage.warning(t('patientDetail.noEmailForConsent'))
    return
  }
  const result = await generateReportPdf({ openFile: false })
  if (!result) return
  const emailContent = buildConsultationReportEmail(patient.value, form.value, settingsStore.clinicName, { pdfResult: result })
  openEmailPreview(emailContent)
}

async function handleSendInvoiceEmail() {
  if (!patient.value?.emails?.[0] && !patient.value?.email) {
    ElMessage.warning(t('patientDetail.noEmailForConsent'))
    return
  }
  const result = await generateInvoicePdf({ openFile: false })
  if (!result) return
  openEmailPreview(buildInvoiceEmail(patient.value, form.value, settingsStore.clinicName, { pdfResult: result }))
}

async function handleSendPreviewEmail() {
  emailSending.value = true
  try {
    await sendEmail()
    ElMessage.success(t('common.emailSent'))
  } catch (error) {
    ElMessage.error(error.message || '邮件发送失败')
  } finally {
    emailSending.value = false
  }
}
</script>

<template>
  <div v-if="patient" class="cv-wrap">
    <!-- Header -->
    <div class="cv-header">
      <div class="cv-header-left">
        <el-button text :icon="'ArrowLeft'" @click="$router.push(`/patients/${patientId}`)">{{ t('common.back') }}</el-button>
        <div class="cv-title">
          <el-avatar :size="28" style="background:#2d6a4f; font-size:12px; flex-shrink:0">{{ patient?.name?.charAt(0) || 'P' }}</el-avatar>
          <span class="cv-patient">{{ patient.name }}</span>
          <span class="cv-sep">_</span>
          <span class="cv-complaint">{{ form.chiefComplaint || (isNew ? t('consultation.newRecord') : t('consultation.record')) }}</span>
          <el-tag v-if="form.consultationId" size="small" type="info" style="margin-left:6px">{{ form.consultationId }}</el-tag>
          <el-tag :type="{ draft: 'info', completed: 'warning', paid: 'success' }[form.status]" size="small" style="margin-left:4px">
            {{ t('consultation.status_' + form.status) }}
          </el-tag>
          <el-tag size="small" :type="getPaymentStatusTagType()" style="margin-left:4px">
            {{ getPaymentStatusLabel() }}
          </el-tag>
          <el-tag v-if="form.version > 1" size="small" type="warning" style="margin-left:4px">v{{ form.version }}</el-tag>
        </div>
      </div>
      <div class="cv-header-right">
        <el-button size="small" @click="showCompare = true">{{ t('consultation.compareHistory') }}</el-button>
        <el-button v-if="!isNew" size="small" :loading="reportPdfGenerating" @click="handleGeneratePdf">
          {{ t('consultation.downloadReportPdf') }}
        </el-button>
        <el-button v-if="!isNew" size="small" type="success" :loading="reportPdfGenerating" @click="handleSendReport">
          {{ t('consultation.sendReportEmail') }}
        </el-button>
        <template v-if="!isReadOnly">
        <el-button size="small" :loading="saving" @click="saveDraft">{{ t('common.save') }}</el-button>
        <el-button v-if="form.status === 'draft' || isNew" size="small" type="success" @click="completeConsultation">{{ t('consultation.complete') }}</el-button>
        </template>
        <el-button v-if="canReactivateConsultation" size="small" type="warning" @click="reactivateConsultation">Reactivate</el-button>
        <el-button v-if="canDeleteConsultation" size="small" type="danger" text @click="deleteConsultation">{{ t('common.delete') }}</el-button>
      </div>
    </div>

    <!-- Previous consultation reminder -->
    <el-alert
      v-if="isNew && treatmentReview?.previousPrognosis"
      type="warning"
      :closable="false"
      show-icon
      style="margin-bottom:12px"
    >
      <strong>{{ t('consultation.lastPrognosis', { date: formatDate(treatmentReview.previousDate) }) }}</strong>
      {{ treatmentReview.previousPrognosis }}
    </el-alert>

    <el-tabs v-model="activeTab" class="cv-tabs">

      <!-- Tab 1: Summary -->
      <el-tab-pane :label="t('consultation.tabSummary')" name="summary">
        <el-card v-if="!isReadOnly" class="section-card ai-assistant-card" shadow="never">
          <template #header>
            <div class="ai-assistant-header">
              <span class="sec-header">{{ t('consultation.aiAssistant') }}</span>
              <div class="ai-assistant-actions">
                <el-select v-model="aiSpeechLang" size="small" style="width: 118px" :disabled="aiListening">
                  <el-option label="中文" value="zh-CN" />
                  <el-option label="English" value="en-US" />
                </el-select>
                <el-button
                  v-if="!aiListening"
                  size="small"
                  type="primary"
                  :disabled="!aiSpeechSupported"
                  @click="startAiListening"
                >
                  <el-icon><Microphone /></el-icon>{{ t('consultation.aiStart') }}
                </el-button>
                <el-button v-else size="small" type="danger" @click="stopAiListening">
                  <el-icon><VideoPause /></el-icon>{{ t('consultation.aiStop') }}
                </el-button>
                <el-button size="small" :loading="aiAnalyzing" :disabled="!aiTranscriptPreview" @click="applyAiAssistantNotes">
                  <el-icon><MagicStick /></el-icon>{{ t('consultation.aiApply') }}
                </el-button>
                <el-button size="small" text :disabled="!aiTranscriptPreview" @click="clearAiTranscript">
                  {{ t('consultation.aiClear') }}
                </el-button>
              </div>
            </div>
          </template>
          <div class="ai-assistant-body">
            <div class="ai-assistant-status">
              <el-tag :type="aiListening ? 'danger' : 'info'" effect="plain" size="small">
                {{ aiListening ? t('consultation.aiListening') : t('consultation.aiIdle') }}
              </el-tag>
              <el-tag size="small" type="success" effect="plain">{{ t('consultation.aiNoAudioSaved') }}</el-tag>
              <el-tag v-if="!aiSpeechSupported" size="small" type="warning" effect="plain">{{ t('consultation.aiSpeechUnsupported') }}</el-tag>
              <el-tag v-if="aiLastApplied" size="small" effect="plain">
                {{ t('consultation.aiLastApplied', { time: aiLastApplied.at }) }}
              </el-tag>
            </div>
            <el-input
              v-model="aiTranscript"
              type="textarea"
              :rows="3"
              resize="vertical"
              :placeholder="t('consultation.aiTranscriptPlaceholder')"
            />
            <div v-if="aiInterimTranscript" class="ai-interim">{{ aiInterimTranscript }}</div>
            <div v-if="aiLastApplied?.stats" class="ai-apply-summary">
              {{ t('consultation.aiApplySummary', aiLastApplied.stats) }}
            </div>
            <div v-if="aiLastApplied?.evidence?.length" class="ai-evidence-list">
              <el-tag v-for="item in aiLastApplied.evidence" :key="item" size="small" effect="plain">{{ item }}</el-tag>
            </div>
          </div>
        </el-card>
        <el-row :gutter="16">
          <!-- Left column -->
          <el-col :span="14">
            <!-- Medical history and medication -->
            <el-card class="section-card history-med-card" shadow="never"
              style="margin-bottom: 12px; border-left: 3px solid #e9a000;">
              <template #header>
                <div class="history-med-header" @click="historyMedExpanded = !historyMedExpanded" style="cursor: pointer;">
                  <span class="sec-header" style="color: #e9a000; display: flex; align-items: center; gap: 4px;">
                    <el-icon><Warning /></el-icon>
                    Medical History & Medication
                  </span>
                  <div style="display: flex; align-items: center; gap: 8px;">
                    <el-tag v-if="firstConsultDate" size="small" type="info" effect="plain" style="font-size: 11px;">
                      First consult: {{ firstConsultDate }}
                    </el-tag>
                    <el-icon :style="{ transform: historyMedExpanded ? 'rotate(180deg)' : 'rotate(0)', transition: 'transform 0.3s' }">
                      <ArrowDown />
                    </el-icon>
                  </div>
                </div>
              </template>
              <transition name="el-collapse-transition">
                <div v-show="historyMedExpanded" class="history-med-body">
                  <!-- History editor -->
                  <div v-if="editingHistoryMed" style="display: flex; flex-direction: column; gap: 10px;">
                    <el-alert
                      v-if="firstConsultation && !isCurrentFirstConsultation"
                      type="warning"
                      :closable="false"
                      show-icon
                      title="Editing here will update the first consultation history for this patient."
                    />
                    <div style="display: flex; gap: 8px; align-items: center;">
                      <el-select
                        v-model="editHistoryMedText"
                        filterable
                        allow-create
                        :placeholder="t('patientDetail.historyPlaceholder') || 'Enter important history and medication notes'"
                        style="flex: 1"
                        default-first-option
                      >
                        <el-option label="No significant history or medication" value="No significant history or medication" />
                        <el-option label="Current medication reviewed" value="Current medication reviewed" />
                        <el-option label="Allergies and medication reviewed" value="Allergies and medication reviewed" />
                        <el-option label="Refer to first consultation notes" value="Refer to first consultation notes" />
                        <el-option v-if="firstConsultDate" :label="'Use first consultation notes (' + firstConsultDate + ')'" :value="historyMedSourceText" />
                      </el-select>
                    </div>
                    <el-input
                      v-model="editHistoryMedText"
                      type="textarea"
                      :rows="6"
                      placeholder="Enter important history and medication notes"
                      resize="vertical"
                      style="font-size: 13px;"
                    />
                    <div style="display: flex; gap: 8px; justify-content: flex-end;">
                      <el-button size="small" @click="editingHistoryMed = false">{{ t('common.cancel') }}</el-button>
                      <el-button size="small" type="primary" @click="saveHistoryMedStrict">
                        <el-icon style="margin-right: 2px"><Check /></el-icon>{{ t('common.save') }}
                      </el-button>
                    </div>
                  </div>
                  <!-- View Mode -->
                  <div v-else style="line-height: 1.8; font-size: 13px; color: #555;">
                    <div v-if="historyMedSourceText" style="white-space: pre-wrap; margin-bottom: 8px; min-height: 40px; padding: 8px 12px; background: #fffbe6; border-radius: 6px; border: 1px solid #fff1b8;">
                      {{ historyMedSourceText }}
                    </div>
                    <div v-if="historyMedSourceConsultDate" style="font-size: 12px; color: #888; margin-bottom: 8px;">
                      {{ historyMedSourceLabelText }} {{ historyMedSourceConsultDate }}
                    </div>
                    <div v-else style="color: #ccc; font-size: 13px; padding: 12px; text-align: center; border: 1px dashed #e0e0e0; border-radius: 6px;">
                      No history and medication notes yet
                    </div>
                    <div v-if="!isApprenticeReadonly && patient.notes" style="color: #888; border-top: 1px dashed #eee; padding-top: 6px; margin-top: 8px;">
                      <strong>{{ t('common.notes') }}</strong>{{ patient.notes }}
                    </div>
                    <div style="margin-top: 8px; text-align: right;">
                      <el-button v-if="!isReadOnly" size="small" text type="warning" @click="startEditHistoryMed">
                        <el-icon style="margin-right: 2px"><Edit /></el-icon>{{ t('common.edit') }}
                      </el-button>
                    </div>
                  </div>
                </div>
              </transition>
            </el-card>

            <el-card class="section-card">
              <template #header><span class="sec-header">CHIEF COMPLAINT</span></template>
              <el-form label-width="200px" label-position="left" size="small">
                <el-form-item label="Consultation ID">
                  <el-input :value="form.consultationId || t('consultation.generatedAfterSave')" readonly class="readonly-field" />
                </el-form-item>
                <el-form-item label="Date of Consultation *">
                  <el-date-picker v-model="form.date" type="date" value-format="YYYY-MM-DD" :disabled="isReadOnly" style="width:200px" />
                </el-form-item>
                <el-form-item label="Chief Complaint *">
                  <el-select
                    v-model="form.chiefComplaint"
                    filterable allow-create clearable
                    :placeholder="t('consultation.selectOrInputComplaint')"
                    style="width:100%"
                    :disabled="isReadOnly"
                    @change="(val) => { if (val && !CHIEF_COMPLAINTS.includes(val) && !settingsStore.customChiefComplaints.includes(val)) settingsStore.addCustomChiefComplaint(val) }"
                  >
                    <el-option v-for="c in [...CHIEF_COMPLAINTS, ...settingsStore.customChiefComplaints]" :key="c" :label="c" :value="c" />
                  </el-select>
                </el-form-item>
                <el-form-item label="Chief Complaint Duration">
                  <el-select v-model="form.chiefComplaintDuration" :placeholder="t('consultation.selectDuration')" style="width:100%" :disabled="isReadOnly">
                    <el-option
                      v-for="d in TCM_OPTIONS.chiefComplaintDuration"
                      :key="d"
                      :label="formatChiefComplaintDuration(d)"
                      :value="normalizeChiefComplaintDuration(d)"
                    >
                      <span>{{ formatChiefComplaintDuration(d) }}</span>
                    </el-option>
                  </el-select>
                </el-form-item>
                <el-form-item label="Chief Complaint Description">
                  <el-input v-model="form.chiefComplaintDescription" type="textarea" :rows="4"
                    :placeholder="t('consultation.descPlaceholder')" :readonly="isReadOnly" />
                </el-form-item>
                <el-form-item label="Progress of the Disease">
                  <el-input v-model="form.progressOfDisease" type="textarea" :rows="3"
                    :placeholder="t('consultation.progressPlaceholder')" :readonly="isReadOnly" />
                </el-form-item>
              </el-form>
            </el-card>
          </el-col>

          <!-- Prognosis & Feedback -->
          <el-col :span="10">
            <el-card class="section-card">
              <template #header>
                <span class="sec-header">
                  Feedback for Last Treatment
                  <el-icon style="margin-left:4px; color:#999"><Lock /></el-icon>
                </span>
              </template>
              <el-form label-position="top" size="small">
                <el-form-item label="Prognosis for Last Treatment">
                  <el-input
                    :model-value="treatmentReview?.previousPrognosis || ''"
                    type="textarea" :rows="4" readonly disabled class="readonly-field"
                    :placeholder="t('consultation.lastPrognosisPlaceholder')"
                  />
                  <el-button v-if="reviewLoadFailed" link @click="loadTreatmentReview">{{ t('consultation.retryTreatmentReview') }}</el-button>
                </el-form-item>
                <el-form-item label="Rate for Last Treatment">
                  <el-rate v-model="form.rateForLast" :disabled="previousReviewLocked" allow-half />
                </el-form-item>
                <el-form-item label="Basic Condition">
                  <el-input v-model="form.previousPrognosisReview" type="textarea" :rows="3"
                    :placeholder="t('consultation.reviewPlaceholder')" :readonly="previousReviewLocked" />
                </el-form-item>
              </el-form>
            </el-card>
          </el-col>
        </el-row>
      </el-tab-pane>

      <!-- Tab 2: Differentiation -->

      <el-tab-pane :label="t('consultation.tabDifferentiation')" name="differentiation">
        <div class="diff-sections">

          <!-- Section: Exterior & Head 表&头部 -->
          <el-card class="diff-card">
            <template #header><span class="diff-header">{{ localizeMixedLabel('Exterior & Head 表头部') }}</span></template>
            <el-row :gutter="24">
              <el-col :span="12">
                <el-form label-width="200px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Cold/Heat 寒热')">
                    <el-select v-model="form.diff.coldHeat" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.coldHeat" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Sweat 汗出')">
                    <el-select v-model="form.diff.sweat" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.sweat" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Head Discomfort 头部不适')">
                    <el-select v-model="form.diff.headDiscomfort" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.headDiscomfort" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Head Position 位置')">
                    <el-select v-model="form.diff.headPosition" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.headPosition" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Eye 眼睛')">
                    <el-select v-model="form.diff.eye" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.eye" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Ears 耳朵')">
                    <el-select v-model="form.diff.ear" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.ear" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Noses 鼻子')">
                    <el-select v-model="form.diff.nose" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.nose" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Mouth 口')">
                    <el-select v-model="form.diff.mouth" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.mouth" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Taste 味道')">
                    <el-select v-model="form.diff.taste" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.taste" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                </el-form>
              </el-col>
              <el-col :span="12">
                <el-form label-width="220px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Body Discomforts 身体不适')">
                    <el-select v-model="form.diff.bodyDiscomforts" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.bodyDiscomforts" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Body Discomforts Location 位置')">
                    <el-select v-model="form.diff.bodyDiscomfortsLocation" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.bodyDiscomfortsLocation" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Skin Issues 皮肤')">
                    <el-select v-model="form.diff.skinIssues" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.skinIssues" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                </el-form>
                <div class="diff-right-label">{{ localizeMixedLabel('Practitioner Observation & Exterior Symptoms 医师观察和体表症状') }}</div>
                <el-input v-model="form.diff.otherExterior" type="textarea" :rows="6" :readonly="isReadOnly" placeholder="---" />
              </el-col>
            </el-row>
          </el-card>

          <!-- Section: Chest 心胸 -->
          <el-card class="diff-card">
            <template #header><span class="diff-header">{{ localizeMixedLabel('Chest 心胸') }}</span></template>
            <el-row :gutter="24">
              <el-col :span="12">
                <el-form label-width="200px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Chest 心胸')">
                    <el-select v-model="form.diff.chest" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.chest" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Hypochondriac 两胁')">
                    <el-select v-model="form.diff.hypochondriac" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.hypochondriac" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Sleep 睡觉')">
                    <el-select v-model="form.diff.sleep" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.sleep" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Anxiety/Stress 心烦/压力 (1-10)')">
                    <el-input-number v-model="form.diff.anxietyStress" :min="1" :max="10" :disabled="isReadOnly" style="width:120px" />
                  </el-form-item>
                </el-form>
              </el-col>
              <el-col :span="12">
                <div class="diff-right-label">{{ localizeMixedLabel('Other Chest Syndrome 其它心胸症状') }}</div>
                <el-input v-model="form.diff.otherChest" type="textarea" :rows="8" :readonly="isReadOnly" placeholder="---" />
              </el-col>
            </el-row>
          </el-card>

          <!-- Section: Abdomen 腹部 -->
          <el-card class="diff-card">
            <template #header><span class="diff-header">{{ localizeMixedLabel('Abdomen 腹部') }}</span></template>
            <el-row :gutter="24">
              <el-col :span="12">
                <el-form label-width="200px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Appetite 胃口')">
                    <el-select v-model="form.diff.appetite" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.appetite" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Thirst 口渴')">
                    <el-select v-model="form.diff.thirst" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.thirst" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Abdomen 腹部')">
                    <el-select v-model="form.diff.abdomen" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.abdomen" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                </el-form>
              </el-col>
              <el-col :span="12">
                <div class="diff-right-label">{{ localizeMixedLabel('Other Abdominal Symptoms 其它腹部症状') }}</div>
                <el-input v-model="form.diff.otherAbdomen" type="textarea" :rows="6" :readonly="isReadOnly" placeholder="---" />
              </el-col>
            </el-row>
          </el-card>

          <!-- Section: Lower Abdomen 下腹 -->
          <el-card class="diff-card">
            <template #header><span class="diff-header">{{ localizeMixedLabel('Lower Abdomen 下腹') }}</span></template>
            <el-row :gutter="24">
              <el-col :span="12">
                <el-form label-width="200px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Bowel Movement 大便')">
                    <el-select v-model="form.diff.bowelMovement" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.bowelMovement" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Urine 小便')">
                    <el-select v-model="form.diff.urine" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.urine" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                </el-form>
              </el-col>
              <el-col :span="12">
                <div class="diff-right-label">{{ localizeMixedLabel('Other Lower Abdomen Symptoms 其它下腹症状') }}</div>
                <el-input v-model="form.diff.otherLowerAbdomen" type="textarea" :rows="5" :readonly="isReadOnly" placeholder="---" />
              </el-col>
            </el-row>
          </el-card>

          <!-- Section: Female 妇科 -->
          <el-card class="diff-card">
            <template #header><span class="diff-header">{{ localizeMixedLabel('Female 妇科') }}</span></template>
            <el-row :gutter="24">
              <el-col :span="12">
                <el-form label-width="220px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Period Cycle 经期长 (days)')">
                    <el-input-number v-model="form.diff.periodCircle" :min="0" :disabled="isReadOnly" style="width:120px" />
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Period Duration 每期持续 (days)')">
                    <el-input-number v-model="form.diff.periodDuration" :min="0" :disabled="isReadOnly" style="width:120px" />
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Blood Quality 经血情况')">
                    <el-select v-model="form.diff.bloodQuality" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.bloodQuality" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('PMS 经期相关症状')">
                    <el-select v-model="form.diff.pms" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pms" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                </el-form>
              </el-col>
              <el-col :span="12">
                <div class="diff-right-label">{{ localizeMixedLabel('Other Female Symptoms 其它妇科症状') }}</div>
                <el-input v-model="form.diff.otherFemale" type="textarea" :rows="6" :readonly="isReadOnly" placeholder="---" />
              </el-col>
            </el-row>
          </el-card>

          <!-- Section: Pulse 脉 -->
          <el-card class="diff-card">
            <template #header><span class="diff-header">{{ localizeMixedLabel('Pulse 脉') }}</span></template>
            <el-row :gutter="24">
              <el-col :span="12">
                <el-form label-width="220px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('All Position 六部')">
                    <el-select v-model="form.diff.pulse" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pulse" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Right Hand 单右手脉')">
                    <el-select v-model="form.diff.pulseRightHand" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pulse" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Left Hand 单左手脉')">
                    <el-select v-model="form.diff.pulseLeftHand" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pulse" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Both Cun 双寸脉')">
                    <el-select v-model="form.diff.pulseBothCun" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pulse" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Both Guan 双关脉')">
                    <el-select v-model="form.diff.pulseBothGuan" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pulse" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Both Chi 双尺脉')">
                    <el-select v-model="form.diff.pulseBothChi" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pulse" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Single Position 单部脉补充信息')">
                    <el-input v-model="form.diff.detailedPulse" type="textarea" :rows="3" :readonly="isReadOnly" placeholder="---" />
                  </el-form-item>
                </el-form>
              </el-col>
              <el-col :span="12">
                <el-form label-width="220px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Pathological Channel 病变经络')">
                    <el-select v-model="form.diff.pathologicalChannel" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.pathologicalChannel" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Pathological Changes 病变详情')">
                    <el-input v-model="form.diff.pathologicalChanges" type="textarea" :rows="4" :readonly="isReadOnly" placeholder="---" />
                  </el-form-item>
                </el-form>
              </el-col>
            </el-row>
          </el-card>

          <!-- Section: Tongue 舌 -->
          <el-card class="diff-card">
            <template #header><span class="diff-header">{{ localizeMixedLabel('Tongue 舌') }}</span></template>
            <el-row :gutter="24">
              <el-col :span="12">
                <el-form label-width="200px" label-position="left" size="small">
                  <el-form-item :label="localizeMixedLabel('Tongue Color 舌色')">
                    <el-select v-model="form.diff.tongueColor" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.tongueColor" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Tongue Body/Shape 舌体/形')">
                    <el-select v-model="form.diff.tongueBody" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.tongueBody" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Tongue Coating 舌苔')">
                    <el-select v-model="form.diff.tongueCoating" multiple clearable :disabled="isReadOnly" style="width:100%">
                      <el-option v-for="o in TCM_OPTIONS.tongueCoating" :key="o" :label="localizeMixedLabel(o)" :value="o" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="localizeMixedLabel('Other Tongue Details 其它舌头信息')">
                    <el-input v-model="form.diff.otherTongue" type="textarea" :rows="3" :readonly="isReadOnly" placeholder="---" />
                  </el-form-item>
                </el-form>
              </el-col>
              <el-col :span="12">
                <div class="diff-right-label">Tongue Image</div>
                <div v-if="form.diff.tongueImage" class="tongue-img-preview">
                  <el-image :src="form.diff.tongueImage" style="max-width:200px; border-radius:8px" />
                  <el-button v-if="!isReadOnly" size="small" type="danger" text @click="removeTongueImage" style="margin-top:4px">{{ t('consultation.deleteImage') }}</el-button>
                </div>
                <div v-else class="tongue-upload-area">
                  <el-icon style="font-size:32px; color:#ccc"><Picture /></el-icon>
                  <p style="color:#aaa; font-size:13px; margin-top:8px">{{ t('consultation.tongueImageHint') }}</p>
                  <el-upload
                    v-if="!isReadOnly"
                    :auto-upload="false"
                    :show-file-list="false"
                    accept="image/*"
                    :on-change="handleTongueUpload"
                  >
                    <el-button size="small">{{ t('consultation.chooseFile') }}</el-button>
                  </el-upload>
                  <p v-else style="color:#ccc; font-size:12px">{{ t('consultation.noFileSelected') }}</p>
                </div>
              </el-col>
            </el-row>
          </el-card>

          <!-- Section: Differentiation Conclusion (image9) -->
          <el-card class="diff-card">
            <template #header>
              <div class="diff-card-header">
                <span class="diff-header">Differentiation Conclusion</span>
                <el-button v-if="!isReadOnly" size="small" @click="form.diff.conclusions.push({ name: '', treatment: '' })">
                  <el-icon><Plus /></el-icon> Add Existing Differentiation
                </el-button>
              </div>
            </template>
            <el-table :data="form.diff.conclusions" size="small" empty-text="We didn't find anything to show here">
              <el-table-column label="Differentiation Name" min-width="180">
                <template #default="{ row }">
                  <el-select
                    v-if="!isReadOnly"
                    v-model="row.name"
                    filterable
                    clearable
                    :placeholder="t('consultation.diffName')"
                    size="small"
                    style="width:100%"
                  >
                    <el-option
                      v-for="option in differentiationNameSuggestions"
                      :key="option"
                      :label="option"
                      :value="option"
                    />
                  </el-select>
                  <span v-else>{{ row.name }}</span>
                </template>
              </el-table-column>
              <el-table-column label="Treatment" min-width="180">
                <template #default="{ row }">
                  <el-select
                    v-if="!isReadOnly"
                    v-model="row.treatment"
                    filterable
                    allow-create
                    default-first-option
                    clearable
                    :placeholder="t('consultation.treatmentMethod')"
                    size="small"
                    style="width:100%"
                  >
                    <el-option
                      v-for="option in differentiationTreatmentSuggestions"
                      :key="option"
                      :label="option"
                      :value="option"
                    />
                  </el-select>
                  <span v-else>{{ row.treatment }}</span>
                </template>
              </el-table-column>
              <el-table-column v-if="!isReadOnly" width="60">
                <template #default="{ $index }">
                  <el-button type="danger" text size="small" :icon="'Delete'" @click="form.diff.conclusions.splice($index, 1)" />
                </template>
              </el-table-column>
            </el-table>
            <div class="table-rows-count">Rows: {{ form.diff.conclusions.length }}</div>
          </el-card>
        </div>
      </el-tab-pane>

      <!-- Tab 3: Treatments -->

      <el-tab-pane :label="t('consultation.tabTreatment')" name="treatments">

        <!-- Acupuncture Points sub-section -->
        <el-card class="section-card" style="margin-bottom:12px">
          <template #header>
            <div class="diff-card-header">
              <span class="sec-header">Acu Points</span>
              <div v-if="!isReadOnly" style="display:flex;gap:8px;align-items:center">
                <el-select
                  :placeholder="templatesStore.activeTemplates.length > 0 ? 'Apply Template' : 'No templates'"
                  size="small"
                  filterable
                  :disabled="templatesStore.activeTemplates.length === 0"
                  style="width:180px"
                  @change="applyAcuTemplate"
                  :model-value="null"
                >
                  <el-option
                    v-for="tpl in templatesStore.activeTemplates"
                    :key="tpl.id"
                    :label="`${tpl.name} (${validTemplateAcupointCount(tpl)})`"
                    :value="tpl.id"
                  />
                </el-select>
                <el-button size="small" @click="addAcu">
                  <el-icon><Plus /></el-icon> Add Acupoint
                </el-button>
              </div>
            </div>
          </template>
          <el-table :data="form.acupuncture" size="small" empty-text="We didn't find anything to show here">
            <el-table-column label="Name" min-width="160">
              <template #default="{ row }">
                <el-select v-if="!isReadOnly" v-model="row.point" filterable clearable size="small" style="width:100%">
                  <el-option v-for="pt in acupointsStore.acupointNames" :key="pt" :label="pt" :value="pt" />
                </el-select>
                <span v-else>{{ row.point }}</span>
              </template>
            </el-table-column>
            <el-table-column label="Side" width="200">
              <template #default="{ row }">
                <el-radio-group v-if="!isReadOnly" v-model="row.side" size="small">
                  <el-radio-button v-for="s in SIDE_OPTIONS" :key="s.value" :value="s.value">{{ s.label }}</el-radio-button>
                </el-radio-group>
                <span v-else>{{ row.side }}</span>
              </template>
            </el-table-column>
            <el-table-column label="Notes" min-width="160">
              <template #default="{ row }">
                <el-input v-if="!isReadOnly" v-model="row.notes" size="small" :placeholder="t('common.notes')" />
                <span v-else>{{ row.notes }}</span>
              </template>
            </el-table-column>
            <el-table-column v-if="!isReadOnly" width="60">
              <template #default="{ $index }">
                <el-button type="danger" text size="small" :icon="'Delete'" @click="removeAcu($index)" />
              </template>
            </el-table-column>
          </el-table>
          <div class="table-rows-count">Rows: {{ form.acupuncture.length }}</div>
        </el-card>

        <!-- Prescriptions sub-section -->
        <el-card class="section-card" style="margin-bottom:12px">
          <template #header>
            <div class="diff-card-header">
              <span class="sec-header">Prescriptions</span>
              <el-button v-if="!isReadOnly" size="small" type="primary" @click="openNewRx">
                <el-icon><Plus /></el-icon> New Prescription
              </el-button>
            </div>
          </template>
          <div class="wide-table-wrap">
            <el-table :data="visiblePrescriptions" size="small" empty-text="We didn't find anything to show here">
              <el-table-column label="Name" min-width="200">
                <template #default="{ row }">
                  <span class="rx-name-cell">{{ row.formulaName || t('common.customFormula') }}</span>
                  <div class="rx-summary">{{ prescriptionSummaryLabel(row) }}</div>
                  <el-tag v-if="row.prescriptionType && row.prescriptionType !== 'none'" size="small" :type="row.prescriptionType === 'powder' ? 'warning' : row.prescriptionType === 'pills' ? '' : 'success'" style="margin-left:4px">
                    {{ getPrescriptionTypeLabel(row.prescriptionType) }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="Direction" width="140">
                <template #default="{ row }">{{ row.direction }}</template>
              </el-table-column>
              <el-table-column label="Where To" width="120">
                <template #default="{ row }">{{ row.whereToGet?.split(' ')[0] }}</template>
              </el-table-column>
              <el-table-column label="Single Prescription" width="130" align="right">
                <template #default="{ row }">
                  <span style="font-weight:600">{{ cs }}{{ (row.subtotal || 0).toFixed(2) }}</span>
                </template>
              </el-table-column>
              <el-table-column label="Quantity" width="80">
                <template #default="{ row }">{{ row.quantity }}</template>
              </el-table-column>
              <el-table-column label="Status" width="100">
                <template #default="{ row }">
                  <el-tag :type="getPrescriptionStatusTagType(row)" size="small">
                    {{ getPrescriptionStatusLabel(row) }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column v-if="!isReadOnly" width="240">
                <template #default="{ row }">
                  <el-button size="small" text type="success" @click="handlePrintRx(row)"><el-icon><Printer /></el-icon> Print</el-button>
                  <el-button
                    v-if="getPrescriptionStatus(row) !== 'dispensed'"
                    size="small"
                    text
                    type="primary"
                    @click="openEditRx(row)"
                  >
                    {{ t('common.edit') }}
                  </el-button>
                  <el-button
                    v-if="getPrescriptionStatus(row) === 'editing'"
                    size="small"
                    text
                    type="warning"
                    @click="completeRxRow(row)"
                  >
                    {{ t('consultation.completeRx') }}
                  </el-button>
                  <el-button
                    v-if="getPrescriptionStatus(row) === 'dispensed' && roles.includes('admin')"
                    size="small"
                    text
                    type="primary"
                    @click="reopenRxRow(row)"
                  >
                    {{ t('consultation.reopenRx') }}
                  </el-button>
                  <el-button
                    v-if="getPrescriptionStatus(row) !== 'dispensed' && roles.includes('admin')"
                    size="small"
                    text
                    type="danger"
                    @click="deleteRx(row)"
                  >
                    {{ t('common.delete') }}
                  </el-button>
                </template>
              </el-table-column>
              <el-table-column v-else width="80">
                <template #default="{ row }">
                  <el-button size="small" text type="success" @click="handlePrintRx(row)"><el-icon><Printer /></el-icon> Print</el-button>
                </template>
              </el-table-column>
            </el-table>
          </div>
          <div class="table-rows-count">Rows: {{ visiblePrescriptions.length }}</div>
        </el-card>

        <!-- Prognosis & Feedback (image11) -->
        <el-card class="section-card">
          <template #header><span class="sec-header">Prognosis &amp; Feedback</span></template>
          <el-row :gutter="16">
            <el-col :span="12">
              <div class="prog-label">Prognosis for Current Treatment</div>
              <el-input v-model="form.prognosis" type="textarea" :rows="10"
                :placeholder="t('consultation.prognosisPlaceholder')" :readonly="currentTreatmentLocked" />
            </el-col>
            <el-col :span="12">
              <div class="prog-label">Feedback for Current Treatment</div>
              <el-input :model-value="displayedTreatmentFeedback" type="textarea" :rows="10"
                :placeholder="t('consultation.feedbackPlaceholder')"
                readonly class="readonly-field" />
              <el-button v-if="reviewLoadFailed" link @click="loadTreatmentReview">{{ t('consultation.retryTreatmentReview') }}</el-button>
            </el-col>
          </el-row>
        </el-card>
      </el-tab-pane>

      <!-- Tab 4: Pricing -->

      <el-tab-pane :label="t('consultation.tabPricing')" name="pricing">

        <!-- Service Price List -->
        <el-card class="section-card" style="margin-bottom:12px">
          <el-form label-width="200px" label-position="left" size="small">
            <el-form-item label="Service Price List *">
              <el-select
                v-model="form.servicePriceList"
                :disabled="isReadOnly"
                placeholder="Select price list"
                clearable
                :loading="pricingSettingsRefreshing"
                size="small"
                style="width:200px"
                @visible-change="onPricingSelectVisible"
              >
                <el-option
                  v-for="pl in settingsStore.activePriceLists"
                  :key="pl.id"
                  :label="pl.name"
                  :value="pl.id"
                />
              </el-select>
            </el-form-item>
          </el-form>

          <!-- Services sub-table -->
          <div class="subsection-header">
            <span class="subsec-label">Services</span>
            <el-button v-if="!isReadOnly" size="small" @click="addService">
              <el-icon><Plus /></el-icon> New Service
            </el-button>
          </div>
          <div v-if="serviceSelectionRestricted" style="margin: -4px 0 10px; font-size: 12px; color: #888">
            {{ t('consultation.authorizedServicesHint') }}
          </div>
          <el-table :data="form.services" size="small" :empty-text="t('consultation.noServices')">
            <el-table-column label="Service" min-width="200">
              <template #default="{ row }">
                <el-select
                  v-if="!isReadOnly"
                  v-model="row.name"
                  filterable
                  :allow-create="false"
                  size="small"
                  :placeholder="t('consultation.serviceNamePlaceholder')"
                  :loading="pricingSettingsRefreshing"
                  style="width:100%"
                  @change="onServiceSelect(row, $event)"
                  @visible-change="onPricingSelectVisible"
                >
                  <el-option
                    v-for="opt in priceListServiceOptions"
                    :key="opt.key"
                    :label="opt.name"
                    :value="opt.value"
                  >
                    <div style="display:flex; align-items:center; justify-content:space-between; gap:12px">
                      <span>
                        {{ opt.name }}
                        <span v-if="opt.showSource" style="color:#888; font-size:12px"> · {{ opt.priceListName }}</span>
                      </span>
                      <span style="color:#888; font-size:12px; white-space:nowrap">
                        {{ currencyLabel }} {{ opt.price }}
                        <el-tag v-if="opt.taxable" size="small" type="warning" style="margin-left:4px">HST</el-tag>
                      </span>
                    </div>
                  </el-option>
                </el-select>
                <span v-else>{{ row.name }}</span>
              </template>
            </el-table-column>
            <el-table-column label="Unit" width="80">
              <template #default>time</template>
            </el-table-column>
            <el-table-column label="Price Per" width="120">
              <template #default="{ row }">
                <el-input-number v-if="!isReadOnly" v-model="row.price" :min="0" size="small" style="width:100px" />
                <span v-else>{{ cs }}{{ row.price }}</span>
              </template>
            </el-table-column>
            <el-table-column label="Qty" width="80">
              <template #default="{ row }">
                <el-input-number v-if="!isReadOnly" v-model="row.quantity" :min="1" size="small" style="width:70px" />
                <span v-else>{{ row.quantity }}</span>
              </template>
            </el-table-column>
            <el-table-column label="Manual Discount" width="110">
              <template #default="{ row }">
                <el-input-number v-if="!isReadOnly" v-model="row.manualDiscount" :min="0" size="small" style="width:90px" />
                <span v-else>{{ cs }}{{ row.manualDiscount }}</span>
              </template>
            </el-table-column>
            <el-table-column label="Extended" width="100" align="right">
              <template #default="{ row }">
                <span style="font-weight:600">{{ cs }}{{ getServiceExtended(row).toFixed(2) }}</span>
              </template>
            </el-table-column>
            <el-table-column label="HST" width="70">
              <template #default="{ row }">
                <el-checkbox v-if="!isReadOnly" v-model="row.taxable" />
                <el-icon v-else-if="row.taxable"><Select /></el-icon>
              </template>
            </el-table-column>
            <el-table-column label="HST" width="90" align="right">
              <template #default="{ row }">
                <span v-if="row.taxable" style="color:#888; font-size:12px">{{ cs }}{{ getServiceTax(row).toFixed(2) }}</span>
                <span v-else style="color:#ccc">-</span>
              </template>
            </el-table-column>
            <el-table-column v-if="!isReadOnly" width="60">
              <template #default="{ $index }">
                <el-button type="danger" text size="small" :icon="'Delete'" @click="removeService($index)" />
              </template>
            </el-table-column>
          </el-table>
          <div class="table-rows-count">
            Total Service: <strong>{{ cs }}{{ totalService.toFixed(2) }}</strong>
            <el-icon style="margin-left:4px"><Lock /></el-icon>
          </div>
        </el-card>

        <!-- Pricing Info (image13, 16) -->
        <el-card class="section-card">
          <el-row :gutter="24">
            <el-col :span="12">
              <el-form label-width="200px" label-position="left" size="small">
                <el-form-item label="Currency">
                  <el-select v-model="form.currency" style="width:160px" :disabled="!canEditInvoicePricing">
                    <el-option label="Canadian Dollar CAD" value="CAD" />
                    <el-option label="US Dollar USD" value="USD" />
                  </el-select>
                </el-form-item>
                <el-form-item label="Discount Type *">
                  <div class="discount-btns">
                    <el-button :type="form.discountType === 'percentage' ? 'primary' : ''" size="small"
                      @click="canEditInvoicePricing && (form.discountType = 'percentage')">Percentage %</el-button>
                    <el-button :type="form.discountType === 'amount' ? 'primary' : ''" size="small"
                      @click="canEditInvoicePricing && (form.discountType = 'amount')">Amount {{ cs }}</el-button>
                    <el-button :type="form.discountType === 'none' ? 'primary' : ''" size="small"
                      @click="canEditInvoicePricing && (form.discountType = 'none')">No Disc.</el-button>
                  </div>
                  <el-input-number v-if="form.discountType !== 'none' && canEditInvoicePricing"
                    v-model="form.discountValue" :min="0" size="small" style="width:120px; margin-left:8px" />
                </el-form-item>
                <el-form-item :label="localizeMixedLabel('HST Rate 税率')">
                  <el-radio-group v-model="form.overrideTaxRate" :disabled="!canEditInvoicePricing" size="small">
                    <el-radio-button :value="null">Default ({{ (settingsStore.taxRate * 100).toFixed(0) }}%)</el-radio-button>
                    <el-radio-button :value="0">{{ localizeMixedLabel('0% 免税') }}</el-radio-button>
                    <el-radio-button :value="0.13">13%</el-radio-button>
                  </el-radio-group>
                </el-form-item>
                <el-form-item label="Include Prescription Amount?">
                  <el-switch v-model="form.includeRxAmount" :disabled="!canEditInvoicePricing" active-text="Yes" inactive-text="No" />
                </el-form-item>
                <el-form-item label="Add 3rd Party">
                  <el-switch v-model="form.add3rdParty" :disabled="!canEditInvoicePricing" active-text="Yes" inactive-text="No" />
                </el-form-item>
              </el-form>
            </el-col>
            <el-col :span="12">
              <div class="price-summary">
                <div class="price-row">
                  <span>Consultation Fee</span>
                  <div class="price-val">
                    <el-input-number v-if="canEditInvoicePricing" v-model="form.consultationFee" :min="0" size="small" style="width:110px" />
                    <span v-else>{{ cs }}{{ form.consultationFee.toFixed(2) }}</span>
                  </div>
                </div>
                <div class="price-row">
                  <span>Total Service</span>
                  <span class="price-lock">{{ cs }}{{ totalService.toFixed(2) }} <el-icon><Lock /></el-icon></span>
                </div>
                <div class="price-row" v-if="visiblePrescriptions.length">
                  <span>
                    {{ localizeMixedLabel('Prescription Amount 处方金额') }}
                    <el-tag v-if="!form.includeRxAmount" size="small" type="info">Not included</el-tag>
                  </span>
                  <span class="price-lock">{{ cs }}{{ totalRxAmount.toFixed(2) }} <el-icon><Lock /></el-icon></span>
                </div>
                <div class="price-row" v-if="form.discountType !== 'none'">
                  <span>Discount</span>
                  <span style="color:#e63946">-{{ cs }}{{ form.discountType === 'percentage' ? ((form.consultationFee + totalService + (form.includeRxAmount ? totalRxAmount : 0)) * form.discountValue / 100).toFixed(2) : form.discountValue.toFixed(2) }}</span>
                </div>
                <div class="price-row total-before-tax">
                  <span>Total without Tax</span>
                  <span class="price-lock">{{ cs }}{{ totalWithoutTax.toFixed(2) }} <el-icon><Lock /></el-icon></span>
                </div>
                <div class="price-row tax-row">
                  <span>HST {{ (effectiveTaxRate * 100).toFixed(0) }}% - {{ t('consultation.perItemTax') }}</span>
                  <span>{{ cs }}{{ taxAmount.toFixed(2) }}</span>
                </div>
                <div class="price-row grand-total">
                  <span>Grand Total</span>
                  <span>{{ cs }}{{ totalAmount.toFixed(2) }}</span>
                </div>
              </div>
            </el-col>
          </el-row>
          <el-divider />
          <el-form label-width="80px" size="small">
            <el-form-item label="Comments">
              <el-input v-model="form.comments" type="textarea" :rows="3" :readonly="!canEditInvoicePricing" placeholder="---" />
            </el-form-item>
          </el-form>
        </el-card>
      </el-tab-pane>

      <!-- Tab 5: Invoices -->

      <el-tab-pane v-if="canViewInvoiceTab" :label="t('consultation.tabInvoice')" name="invoices">
        <el-card class="section-card" style="margin-bottom:12px">
          <!-- PDF actions -->
          <div class="pdf-links" style="margin-bottom:12px">
            <el-button
              size="small"
              type="info"
              :loading="invoicePdfGenerating"
              @click="handleGenerateInvoicePdf"
            >
              {{ t('consultation.exportInvoicePdf') }}
            </el-button>
            <el-button
              size="small"
              type="success"
              :loading="invoicePdfGenerating"
              @click="handleSendInvoiceEmail"
            >
              {{ t('consultation.sendInvoiceEmail') }}
            </el-button>
            <el-button
              v-if="canStartInvoicePaymentAction"
              size="small"
              type="primary"
              @click="openInvoicePaymentDialog"
            >
              {{ t('consultation.createInvoiceAndStartPayment') }}
            </el-button>
          </div>

          <el-table :data="paymentRecords" size="small" :empty-text="t('consultation.noInvoice')">
            <el-table-column label="Name" min-width="220">
              <template #default="{ row }">
                <span class="link-text">INV-{{ form.consultationId?.slice(-8) || '------' }} - {{ row.id || row.date }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('cashier.paymentMethod')" width="120">
              <template #default="{ row }">
                <el-tag type="success" size="small">{{ getPaymentMethodLabel(row.method, t) }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="Status" width="90">
              <template #default><el-tag :type="getPaymentStatusTagType()" size="small">{{ getPaymentStatusLabel() }}</el-tag></template>
            </el-table-column>
            <el-table-column label="Created On" width="160">
              <template #default="{ row }">{{ formatDateTime(row.date) }}</template>
            </el-table-column>
          </el-table>
          <div class="table-rows-count">Rows: {{ paymentRecords.length }}</div>
        </el-card>

      </el-tab-pane>

      <!-- Tab 6: History -->

      <el-tab-pane :label="t('consultation.tabHistory')" name="history">
        <el-card class="section-card" style="margin-bottom:12px">
          <template #header><span class="sec-header">Version &amp; Modification History</span></template>
          <div class="version-info">
            <el-descriptions :column="3" size="small" border>
              <el-descriptions-item label="Current Version">v{{ form.version || 1 }}</el-descriptions-item>
              <el-descriptions-item label="Created">{{ formatDateTime(form.createdAt) || '-' }}</el-descriptions-item>
              <el-descriptions-item label="Latest Payment">{{ latestPaymentTime ? formatDateTime(latestPaymentTime) : 'Not paid yet' }}</el-descriptions-item>
            </el-descriptions>
          </div>
          <div v-if="form.modifications && form.modifications.length > 0" style="margin-top:16px">
            <el-timeline>
              <el-timeline-item
                v-for="(mod, idx) in [...form.modifications].reverse()"
                :key="idx"
                :timestamp="formatDateTime(mod.date)"
                :type="mod.type === 'lock' ? 'danger' : 'primary'"
              >
                <div class="mod-entry">
                  <strong>{{ mod.action || mod.type }}</strong>
                  <span class="mod-user">{{ authStore.users.find(u => u.id === mod.userId)?.name || mod.userId }}</span>
                </div>
                <div v-if="mod.reason" class="mod-reason">{{ mod.reason }}</div>
                <div v-if="mod.changes" class="mod-changes">{{ mod.changes }}</div>
              </el-timeline-item>
            </el-timeline>
          </div>
          <el-empty v-else description="No modifications recorded" />
        </el-card>
      </el-tab-pane>

      <!-- Tab 7: Documents -->

      <el-tab-pane label="Documents" name="documents">
        <el-card class="section-card" v-loading="documentsLoading">
          <div class="doc-upload-area">
            <el-icon style="font-size:48px; color:#ccc"><Document /></el-icon>
            <p style="color:#aaa; margin:12px 0">{{ t('consultation.uploadHint') }}</p>
            <el-upload
              v-if="!isReadOnly"
              :auto-upload="false"
              :show-file-list="false"
              accept="image/*,.pdf,.doc,.docx"
              :disabled="documentUploading"
              :on-change="handleDocUpload"
            >
              <el-button :loading="documentUploading" :disabled="documentUploading">
                <el-icon v-if="!documentUploading"><Upload /></el-icon>
                {{ t(documentUploading ? 'consultation.uploadingFile' : 'consultation.uploadFile') }}
              </el-button>
            </el-upload>
          </div>
          <div v-if="documentRows.length" style="margin-top:16px">
            <el-table :data="documentRows" size="small">
              <el-table-column :label="t('consultation.fileName')" min-width="200">
                <template #default="{ row }">
                  <span class="link-text" @click="previewDocument(row)">{{ row.name }}</span>
                </template>
              </el-table-column>
              <el-table-column :label="t('consultation.fileType')" width="120">
                <template #default="{ row }">{{ formatDocumentType(row) }}</template>
              </el-table-column>
              <el-table-column :label="t('consultation.fileSize')" width="100">
                <template #default="{ row }">{{ row.size ? (row.size / 1024).toFixed(1) + 'KB' : '-' }}</template>
              </el-table-column>
              <el-table-column :label="t('consultation.uploadTime')" width="160">
                <template #default="{ row }">{{ formatDateTime(row.uploadedAt) }}</template>
              </el-table-column>
              <el-table-column v-if="!isReadOnly" width="80">
                <template #default="{ row }">
                  <el-button size="small" text type="danger" @click="removeDocumentByRow(row)">{{ t('common.delete') }}</el-button>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </el-card>
      </el-tab-pane>

    </el-tabs>

    <!-- Invoice Payment Dialog -->
    <el-dialog
      v-model="showInvoicePaymentDialog"
      :title="t('consultation.invoicePaymentDialogTitle')"
      width="520px"
    >
      <el-descriptions :column="1" size="small" border>
        <el-descriptions-item :label="t('common.name')">{{ patient?.name || '-' }}</el-descriptions-item>
        <el-descriptions-item :label="t('consultation.consultationId')">{{ form.consultationId || '-' }}</el-descriptions-item>
        <el-descriptions-item :label="t('consultation.visitDate')">{{ form.date || '-' }}</el-descriptions-item>
      </el-descriptions>
      <el-form label-width="140px" size="small" style="margin-top:12px">
        <el-form-item :label="t('consultation.currentInvoiceAmount')">
          <el-input :model-value="`${cs}${invoicePaymentAmount.toFixed(2)}`" readonly />
        </el-form-item>
        <el-form-item :label="t('cashier.paymentMethod')">
          <el-select v-model="invoicePaymentMethod" style="width:100%">
            <el-option
              v-for="option in paymentMethodOptions"
              :key="option.value"
              :label="option.label"
              :value="option.value"
            />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showInvoicePaymentDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="invoicePaymentSubmitting" @click="handleStartInvoicePayment">
          {{ t('consultation.startPayment') }}
        </el-button>
      </template>
    </el-dialog>

    <!-- POS Simulation Dialog -->
    <el-dialog
      v-model="showPosSimulationDialog"
      :title="t('consultation.posSimulationTitle')"
      width="420px"
      :close-on-click-modal="false"
      :close-on-press-escape="false"
      :show-close="false"
    >
      <div style="line-height:1.6">
        <div>{{ t('consultation.posSimulationWaiting') }}</div>
        <div style="margin-top:8px">
          {{ t('consultation.currentInvoiceAmount') }}: {{ cs }}{{ invoicePaymentAmount.toFixed(2) }}
        </div>
      </div>
      <template #footer>
        <el-button :disabled="invoicePaymentSubmitting" @click="handlePosSimulationCancel">{{ t('common.cancel') }}</el-button>
      </template>
    </el-dialog>

    <!-- Prescription Drawer -->
    <el-drawer
      v-model="showRxDialog"
      title="New Prescription"
      :size="rxDrawerSize"
      direction="rtl"
      :close-on-press-escape="true"
      :destroy-on-close="false"
      :before-close="handleRxDrawerBeforeClose"
      @closed="handleRxDialogClosed"
    >
      <div class="rx-dialog-body">
        <el-form :model="rxForm" label-width="160px" size="small" style="margin-bottom:12px">
          <el-row :gutter="16">
            <el-col :span="12">
              <el-form-item label="Direction *">
                <el-select v-model="rxForm.direction" style="width:100%">
                  <el-option v-for="o in TCM_OPTIONS.direction" :key="o" :label="o" :value="o" />
                </el-select>
              </el-form-item>
              <el-form-item label="Where To Get *">
                <el-select v-model="rxForm.whereToGet" style="width:100%">
                  <el-option v-for="o in TCM_OPTIONS.whereToGet" :key="o" :label="o" :value="o" />
                </el-select>
              </el-form-item>
              <el-form-item label="Quantity *">
                <el-input-number v-model="rxForm.quantity" :min="1" @change="recalcRxItems" />
              </el-form-item>
            </el-col>
            <el-col :span="12">
              <el-form-item label="Preferred Unit *">
                <el-select v-model="rxForm.preferredUnit" style="width:100%" @change="(val) => { rxForm.prescriptionType = val.includes('bag') ? 'powder' : 'raw_herbs'; recalcRxItems(); }">
                  <el-option label="bag" value="bag" />
                  <el-option label="g" value="g" />
                </el-select>
              </el-form-item>
              <el-form-item label="Rx Type">
                <el-radio-group v-model="rxForm.prescriptionType" size="small" @change="(val) => { rxForm.preferredUnit = val === 'powder' ? 'bag' : 'g'; recalcRxItems(); }">
                  <el-radio-button value="raw_herbs">Raw</el-radio-button>
                  <el-radio-button value="powder">Powder</el-radio-button>
                  <el-radio-button value="pills">Pills</el-radio-button>
                  <el-radio-button value="none">Rx Only</el-radio-button>
                </el-radio-group>
              </el-form-item>
              <!-- Formula selector (image26) -->
              <el-form-item label="Formula">
                <div style="position:relative; width:100%">
                  <el-input v-model="formulaSearch" :placeholder="t('consultation.formulaSearchPlaceholder')" clearable />
                  <div v-if="formulaSuggestions.length" class="formula-suggestions-dialog">
                    <div v-for="f in formulaSuggestions" :key="f.name" class="formula-item" @click="applyFormulaToDialog(f)">
                      <strong>{{ f.name }}</strong>
                      <span class="fherbs">{{ (f.items || []).map(h => h.herbName).join(', ') }}</span>
                    </div>
                  </div>
                </div>
              </el-form-item>
              <el-form-item label="Formula Name" v-if="rxForm.formulaName">
                <el-tag type="success">{{ rxForm.formulaName }}</el-tag>
              </el-form-item>
            </el-col>
          </el-row>
        </el-form>

        <!-- Prescription Items (image27) -->
        <div class="subsection-header">
            <span class="subsec-label">Prescription Items <span class="rx-summary">{{ prescriptionSummaryLabel(rxForm) }}</span></span>
          <div>
            <el-button size="small" @click="addRxItem"><el-icon><Plus /></el-icon> {{ t('consultation.addHerb') }}</el-button>
          </div>
        </div>
        <div class="wide-table-wrap rx-table-wrap">
          <el-table class="rx-items-table" :data="rxForm.items" size="small" :max-height="rxTableMaxHeight" style="margin-bottom:8px">
          <el-table-column :label="localizeMixedLabel('Herb 药材')" min-width="110">
            <template #default="{ row }">
              <el-autocomplete
                v-model="row.name"
                :fetch-suggestions="(query, cb) => queryHerbs(row, query, cb)"
                size="small"
                :placeholder="t('consultation.herbNamePlaceholder')"
                @select="(item) => handleHerbSelect(item, row)"
                @focus="handleRxAutocompleteFocus"
                @blur="handleRxAutocompleteBlur"
                style="width:100%"
                @change="() => handleHerbInputChange(row)"
              >
                <template #default="{ item }">
                  <div style="display:flex; flex-direction:column; gap:2px">
                    <span style="font-weight:600">{{ item.value }}</span>
                    <span style="font-size:11px; color:#888">{{ formatHerbSuggestionSecondary(item) }}</span>
                  </div>
                </template>
              </el-autocomplete>
            </template>
          </el-table-column>
          <el-table-column :label="localizeMixedLabel('Dosage(g) 剂量')" width="110">
            <template #default="{ row }">
              <el-input-number v-model="row.dosage" :min="0" :step="1" size="small" style="width:95px" @change="recalcRxItems" />
            </template>
          </el-table-column>
          <el-table-column :label="localizeMixedLabel('Converted 转换')" width="140" v-if="rxForm.prescriptionType !== 'none'">
            <template #default="{ row }">
              <span v-if="row.outOfStock" style="color: #e63946; font-weight: 700">
                0{{ row.convertedUnit || '-' }} <span style="font-size:11px">(Out of stock)</span>
              </span>
              <span v-else-if="row.convertedQty != null" :style="{ color: row.stockSufficient === false ? '#e63946' : '#2d6a4f', fontWeight: 600 }">
                {{ row.packetsPerDose != null ? row.packetsPerDose : row.convertedQty }}{{ row.convertedUnit }}
              </span>
              <span v-else style="color:#aaa">-</span>
            </template>
          </el-table-column>
          <el-table-column label="Supplier" width="110" v-if="shouldUseClinicInventory(rxForm)">
            <template #default="{ row, $index }">
              <el-select
                v-if="row.allCandidates && row.allCandidates.length > 0"
                :model-value="row.inventoryId"
                size="small"
                style="width:100px"
                @change="(val) => { const inv = row.allCandidates.find(c => c.id === val); if (inv) switchSupplier($index, inv) }"
              >
                <el-option
                  v-for="c in row.allCandidates"
                  :key="c.id"
                  :label="formatSupplierOption(c)"
                  :value="c.id"
                />
              </el-select>
              <span v-else-if="row.supplierName" style="font-size:12px; color:#888">
                {{ formatSupplierDisplay(row.supplierName, row.gramsPerPacket) }}
              </span>
              <span v-else style="color:#ccc; font-size:12px">-</span>
            </template>
          </el-table-column>
          <el-table-column :label="localizeMixedLabel('Price 价格')" width="110">
            <template #default="{ row }">
              <span style="font-size:13px; color:#555">{{ cs }}{{ (row.pricePerUnit || 0).toFixed(2) }}</span>
            </template>
          </el-table-column>
          <el-table-column width="36" align="center" class-name="rx-action-cell">
            <template #default="{ $index }">
              <el-button type="danger" text size="small" :icon="'Delete'" @click="removeRxItem($index)" />
            </template>
          </el-table-column>
          </el-table>
        </div>
        <div style="text-align:right; font-size:13px; color:#555; padding:8px">
          Prescription Amount:
          <strong style="color:#2d6a4f; font-size:15px">{{ cs }}{{ rxSubtotal.toFixed(2) }}</strong>
          <template v-if="(rxForm.quantity || 1) > 1">
            <el-icon style="margin-left:4px"><Lock /></el-icon>
            <span style="display:block; font-size:11px; color:#888">
              Per dose {{ cs }}{{ rxPerDoseSubtotal.toFixed(2) }} × Qty {{ rxForm.quantity }}
            </span>
          </template>
        </div>
      </div>
      <template #footer>
        <el-button @click="requestCloseRxDialog">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="rxCompleting" @click="saveRx">{{ t('consultation.completeRx') }}</el-button>
      </template>
    </el-drawer>

    <!-- Email Preview Drawer -->
    <el-drawer v-model="showEmailDialog" :title="t('email.preview')" :size="sideDrawerSize" direction="rtl">
      <el-form label-width="60px" size="small">
        <el-form-item :label="t('email.recipient')">
          <el-input v-model="emailData.to" />
        </el-form-item>
        <el-form-item :label="t('email.subject')">
          <el-input v-model="emailData.subject" />
        </el-form-item>
        <el-form-item :label="t('email.body')">
          <el-input v-model="emailData.body" type="textarea" :rows="10" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showEmailDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="emailSending" @click="handleSendPreviewEmail">{{ t('common.sendEmail') }}</el-button>
      </template>
    </el-drawer>

    <!-- Consultation Compare Panel -->
    <ConsultationComparePanel
      v-model:visible="showCompare"
      :patient-id="patientId"
      :current-form="form"
      @copy-section="onCopySection"
      @update-field="onUpdateField"
    />
  </div>

  <div v-else class="not-found">
    <el-empty :description="t('patientDetail.notFound')" />
    <el-button @click="$router.push('/patients')">{{ t('common.back') }}</el-button>
  </div>
</template>

<style scoped>
.cv-wrap { max-width: 100%; }
.cv-header {
  display: flex; justify-content: space-between; align-items: center;
  background: #fff; padding: 10px 16px; border-radius: 10px;
  margin-bottom: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.06);
  flex-wrap: wrap; gap: 8px;
}
.cv-header-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cv-title { display: flex; align-items: center; gap: 4px; }
.cv-patient { font-weight: 700; color: #1b4332; font-size: 15px; }
.cv-sep { color: #aaa; }
.cv-complaint { color: #2d6a4f; font-size: 14px; }
.cv-header-right { display: flex; gap: 8px; flex-wrap: wrap; }

.section-card { border-radius: 10px; }
.sec-header { font-size: 12px; font-weight: 700; color: #555; letter-spacing: 0.5px; text-transform: uppercase; }
.ai-assistant-card { margin-bottom: 12px; border-left: 3px solid #2f80ed; }
.ai-assistant-header,
.ai-assistant-actions,
.ai-assistant-status,
.ai-evidence-list {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ai-assistant-header { justify-content: space-between; }
.ai-assistant-body { display: flex; flex-direction: column; gap: 8px; }
.ai-interim {
  border: 1px dashed #c9d8f6;
  border-radius: 6px;
  color: #5b6f95;
  font-size: 12px;
  line-height: 1.5;
  padding: 6px 8px;
}
.ai-apply-summary { color: #666; font-size: 12px; }
.diff-sections { display: flex; flex-direction: column; gap: 12px; }
.diff-card { border-radius: 10px; }
.diff-header { font-weight: 700; color: #1b4332; font-size: 14px; }
.diff-card-header { display: flex; justify-content: space-between; align-items: center; }
.diff-right-label { font-size: 12px; font-weight: 600; color: #666; margin-bottom: 6px; }
.table-rows-count { font-size: 12px; color: #888; margin-top: 8px; text-align: right; }
.readonly-field { background: #f9f9f9; }

.tongue-upload-area {
  background: #f9f9f9; border: 1px dashed #ddd; border-radius: 8px;
  padding: 30px; text-align: center;
}

.prog-label { font-size: 13px; font-weight: 600; color: #555; margin-bottom: 6px; display: flex; align-items: center; }
.field-hint { font-size: 12px; color: #888; line-height: 1.4; }

.rx-name-cell { font-weight: 600; color: #2d6a4f; }

.subsection-header { display: flex; justify-content: space-between; align-items: center; margin: 8px 0; }
.subsec-label { font-size: 13px; font-weight: 600; color: #444; }
.wide-table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.rx-table-wrap { overflow-x: visible; }
.rx-summary { font-size: 13px; color: #606266; font-weight: 400; }
.rx-items-table :deep(.el-table__cell) { padding: 2px 0; }
.rx-items-table :deep(.cell .el-button) { min-height: 24px; height: 24px; }
.rx-items-table :deep(.rx-action-cell .cell) { padding-left: 0; padding-right: 0; text-align: center; }

.discount-btns { display: flex; gap: 4px; }
.third-party-upload { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.third-party-preview { width: 120px; height: 48px; display: block; }

.price-summary {
  background: #f9fafb; border-radius: 8px; padding: 16px;
  display: flex; flex-direction: column; gap: 8px;
}
.price-row { display: flex; justify-content: space-between; align-items: center; font-size: 13px; color: #555; }
.price-lock { display: flex; align-items: center; gap: 4px; }
.total-before-tax { border-top: 1px solid #e0e0e0; padding-top: 8px; font-weight: 600; }
.tax-row { color: #e9a000; }
.grand-total { font-size: 16px; font-weight: 700; color: #1b4332; border-top: 2px solid #2d6a4f; padding-top: 10px; }

.link-text { color: #409eff; cursor: pointer; }
.link-text:hover { text-decoration: underline; }
.pdf-links { display: flex; gap: 16px; flex-wrap: wrap; }
.pdf-link-item { display: flex; align-items: center; gap: 4px; font-size: 13px; }

/* Formula suggestions in dialog */
.formula-suggestions-dialog {
  position: absolute; top: 100%; left: 0; right: 0;
  background: #fff; border: 1px solid #ddd; border-radius: 6px;
  z-index: 9999; box-shadow: 0 4px 12px rgba(0,0,0,0.1); max-height: 200px; overflow-y: auto;
}
.formula-item { padding: 8px 12px; cursor: pointer; border-bottom: 1px solid #f5f5f5; }
.formula-item:hover { background: #f0faf5; }
.fherbs { font-size: 11px; color: #888; margin-left: 8px; }

.doc-upload-area { display: flex; flex-direction: column; align-items: center; padding: 40px; }
.not-found { display: flex; flex-direction: column; align-items: center; gap: 16px; padding: 60px; }

/* History tab */
.version-info { margin-bottom: 8px; }
.mod-entry { display: flex; gap: 8px; align-items: center; }
.mod-user { font-size: 12px; color: #888; }
.mod-reason { font-size: 12px; color: #666; margin-top: 2px; }
.mod-changes { font-size: 11px; color: #aaa; margin-top: 2px; }

/* ?- ?*/
.history-med-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  user-select: none;
}
.history-med-header:hover {
  opacity: 0.85;
}
.history-med-card :deep(.el-card__header) {
  padding: 10px 16px;
  background: linear-gradient(135deg, #fffbe6 0%, #fff8e1 100%);
}
.history-med-body {
  overflow: hidden;
  transition: all 0.3s ease;
}

@media (max-width: 1024px) {
  .cv-wrap {
    padding-bottom: 12px;
  }

  .cv-header {
    padding: 10px 12px;
  }

  .cv-header-left,
  .cv-header-right,
  .ai-assistant-header,
  .ai-assistant-actions,
  .diff-card-header,
  .subsection-header,
  .price-row,
  .history-med-header {
    align-items: flex-start;
    flex-direction: column;
  }

  .cv-header-right {
    width: 100%;
  }

  .cv-header-right :deep(.el-button),
  .ai-assistant-actions :deep(.el-button),
  .subsection-header :deep(.el-button),
  .pdf-links :deep(.el-button) {
    width: 100%;
    justify-content: center;
  }

  :deep(.el-row) {
    row-gap: 12px;
  }

  :deep(.el-col) {
    max-width: 100%;
    flex: 0 0 100%;
  }

  .wide-table-wrap :deep(.el-table) {
    min-width: 720px;
  }

  .rx-table-wrap :deep(.el-table) {
    min-width: 0;
  }

  .pdf-links,
  .discount-btns,
  .third-party-upload {
    flex-direction: column;
    align-items: stretch;
    width: 100%;
  }

  .discount-btns :deep(.el-button) {
    margin-left: 0;
  }

  .doc-upload-area {
    align-items: stretch;
  }

  .section-card :deep(.el-card__body) {
    padding: 12px;
  }

  .price-summary {
    padding: 12px;
  }

  .doc-upload-area,
  .not-found {
    padding: 24px 12px;
  }
}
</style>


