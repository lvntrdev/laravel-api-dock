import { computed, ref } from 'vue'

// Which surface the main column shows. Settings, changelog, contract diff,
// models catalogue and contract audit are peers of the operation detail.
export type MainView = 'operation' | 'settings' | 'changelog' | 'diff' | 'models' | 'audit'

export const mainView = ref<MainView>('operation')
export const selectedModelName = ref<string>('')
export const selectedOperationTab = ref<string>('')

export const settingsOpen = computed(() => mainView.value === 'settings')
export const changelogOpen = computed(() => mainView.value === 'changelog')
export const diffOpen = computed(() => mainView.value === 'diff')
export const modelsOpen = computed(() => mainView.value === 'models')
export const auditOpen = computed(() => mainView.value === 'audit')

export function openSettings(): void {
  mainView.value = 'settings'
}

export function openChangelog(): void {
  mainView.value = 'changelog'
}

export function openDiff(): void {
  mainView.value = 'diff'
}

export function openModels(modelName = ''): void {
  selectedModelName.value = modelName
  mainView.value = 'models'
}

export function openAudit(): void {
  mainView.value = 'audit'
}

export function closeSettings(): void {
  mainView.value = 'operation'
}
