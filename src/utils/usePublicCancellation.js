import { computed, ref, watch } from 'vue'

export function usePublicCancellation(info, loadInfo) {
  const expired = ref(false)
  watch(info, (appointment, _, onCleanup) => {
    expired.value = false
    if (!appointment?.canCancel || !Number.isFinite(appointment.cancelWindowRemainingMs)) return
    // Use the server's remaining time so a patient's device timezone or clock offset does not affect the cutoff.
    const deadline = Date.now() + appointment.cancelWindowRemainingMs
    let timer
    function schedule() {
      const remaining = deadline - Date.now()
      if (remaining < 0) expired.value = true
      else timer = setTimeout(schedule, Math.min(remaining + 1, 2_147_483_647))
    }
    schedule()
    onCleanup(() => clearTimeout(timer))
  })
  const canCancel = computed(() => !expired.value && (info.value?.canCancel ?? info.value?.scope === 'appointment'))

  async function refreshAfterRejection(error) {
    if (error.status !== 400) return
    try {
      info.value = await loadInfo()
    } catch {
      // Keep the details and the original cancellation error available to the patient.
    }
  }
  return { canCancel, refreshAfterRejection }
}
