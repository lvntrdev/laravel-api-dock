<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import AuditPanel from '@/components/AuditPanel.vue'
import ChangelogPanel from '@/components/ChangelogPanel.vue'
import CommandPalette from '@/components/CommandPalette.vue'
import type { ExportArtifactKind } from '@/components/CommandPalette.vue'
import DiffPanel from '@/components/DiffPanel.vue'
import EndpointSidebar from '@/components/EndpointSidebar.vue'
import ModelsPanel from '@/components/ModelsPanel.vue'
import OperationDetail from '@/components/OperationDetail.vue'
import SettingsPanel from '@/components/SettingsPanel.vue'
import {
  auditOpen,
  changelogOpen,
  closeSettings,
  diffOpen,
  mainView,
  modelsOpen,
  openAudit,
  openChangelog,
  openDiff,
  openModels,
  openSettings,
  selectedModelName,
  selectedOperationTab,
  settingsOpen,
} from '@/lib/appView'
import { buildFullLlmsTxt, buildPostmanCollection } from '@/lib/collectionExport'
import { LOCALE_LABELS, locale, setLocale, SUPPORTED_LOCALES, t } from '@/lib/i18n'
import {
  collectOperations,
  encodeOperationHash,
  encodeViewHash,
  findOperation,
  parseAppHash,
} from '@/lib/operations'
import { buildFullTypeScriptDefinitions } from '@/lib/schemaTypeScript'
import { theme, toggleTheme } from '@/lib/theme'
import type { ProfileStorageMode } from '@/lib/tryItProfiles'
import { setActiveSessionApi } from '@/lib/tryItSession'
import type { SpecDiffResult } from '@/types/diff'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const props = withDefaults(
  defineProps<{
    specUrl: string
    baseUrl: string
    csrfToken: string
    version: string
    // Passed straight through to the settings panel, which states the credential
    // lifetime this installation actually keeps.
    profileStorage: ProfileStorageMode
    profileLifetimeMinutes: number
    apis?: Record<string, string>
    defaultApi?: string
  }>(),
  {
    apis: () => ({}),
    defaultApi: 'default',
  },
)

const document = ref<OpenApiDocument>()
const liveDiff = ref<SpecDiffResult>()
const loading = ref(true)
const error = ref<string>()
const selectedKey = ref<string>()
const paletteOpen = ref(false)

const availableApis = computed<Record<string, string>>(() => {
  const entries = Object.entries(props.apis ?? {})
  return entries.length > 0 ? Object.fromEntries(entries) : { [props.defaultApi]: props.defaultApi }
})
const resolvedDefaultApi = computed(() =>
  Object.hasOwn(availableApis.value, props.defaultApi)
    ? props.defaultApi
    : Object.keys(availableApis.value)[0] ?? 'default',
)
const activeApi = ref<string>(resolvedDefaultApi.value)
const nonDefaultApiParam = computed(() =>
  Object.keys(availableApis.value).length > 1 && activeApi.value !== resolvedDefaultApi.value
    ? activeApi.value
    : undefined,
)

watch(
  nonDefaultApiParam,
  (apiParam) => {
    setActiveSessionApi(apiParam ?? '')
  },
  { immediate: true },
)

const operationCount = computed(() =>
  document.value ? collectOperations(document.value).length : 0,
)
const selectedOperation = computed(() =>
  document.value ? findOperation(document.value, selectedKey.value) : undefined,
)
// A tagged install reports `0.0.3`, a branch install `dev-main`: the `v`
// prefix belongs only on the former.
const versionLabel = computed(() =>
  /^\d/.test(props.version) ? `v${props.version}` : props.version,
)
const themeToggleLabel = computed(() =>
  theme.value === 'dark' ? t('shell.lightTheme') : t('shell.darkTheme'),
)

let suppressHashSync = false
let specRequestGeneration = 0
let diffRequestGeneration = 0

function onHashChange(): void {
  syncHash(false)
}

onMounted(() => {
  window.addEventListener('hashchange', onHashChange)
  window.addEventListener('keydown', onGlobalKeydown)
  syncHash(true)
  void loadSpec()
})

onBeforeUnmount(() => {
  window.removeEventListener('hashchange', onHashChange)
  window.removeEventListener('keydown', onGlobalKeydown)
})

watch([mainView, selectedModelName, selectedOperationTab, activeApi], () => {
  if (suppressHashSync || !document.value) {
    return
  }

  writeCurrentHash(true)
})

function onGlobalKeydown(event: KeyboardEvent): void {
  if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
    if (!document.value) {
      return
    }

    event.preventDefault()
    paletteOpen.value = !paletteOpen.value
  }
}

function appendApiQuery(rawUrl: string): string {
  if (!nonDefaultApiParam.value) {
    return rawUrl
  }

  const separator = rawUrl.includes('?') ? '&' : '?'
  return `${rawUrl}${separator}api=${encodeURIComponent(nonDefaultApiParam.value)}`
}

async function loadSpec(): Promise<void> {
  const generation = ++specRequestGeneration
  diffRequestGeneration += 1
  const requestedApi = activeApi.value
  loading.value = true
  error.value = undefined
  liveDiff.value = undefined

  try {
    const response = await fetch(appendApiQuery(props.specUrl), {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
    })

    if (generation !== specRequestGeneration) {
      return
    }

    if (!response.ok) {
      error.value = t('shell.loadError')
      return
    }

    const payload: unknown = await response.json()

    if (generation !== specRequestGeneration) {
      return
    }

    if (!isOpenApiDocument(payload)) {
      error.value = t('shell.invalidSpec')
      return
    }

    document.value = payload

    const firstOperation = findOperation(payload, selectedKey.value)
    if (firstOperation) {
      selectedKey.value = firstOperation.key
      if (mainView.value === 'operation') {
        writeCurrentHash(true)
      }
    }

    void loadLiveDiff(requestedApi)
  } catch {
    if (generation === specRequestGeneration) {
      error.value = t('shell.loadError')
    }
  } finally {
    if (generation === specRequestGeneration) {
      loading.value = false
    }
  }
}

function selectOperation(entry: OperationEntry, replace = false): void {
  // Picking an operation leaves whichever panel is open: the reader asked for that
  // endpoint, not for the settings or changelog page they came from.
  suppressHashSync = true
  closeSettings()
  selectedKey.value = entry.key
  suppressHashSync = false

  writeCurrentHash(replace)
}

function switchApi(nextApi: string): void {
  if (!Object.hasOwn(availableApis.value, nextApi) || nextApi === activeApi.value) {
    return
  }

  activeApi.value = nextApi
  selectedKey.value = undefined
  void loadSpec()
}

function writeCurrentHash(replace: boolean): void {
  const hash = mainView.value === 'operation'
    ? (selectedKey.value
        ? encodeOperationHash(selectedKey.value, {
            tab: selectedOperationTab.value,
            api: nonDefaultApiParam.value,
          })
        : '')
    : encodeViewHash(mainView.value, {
        model: selectedModelName.value,
        api: nonDefaultApiParam.value,
      })

  if (!hash || window.location.hash === hash) {
    return
  }

  if (replace) {
    window.history.replaceState(null, '', hash)
    return
  }

  window.location.hash = hash
}

function syncHash(initial = false): void {
  const parsed = parseAppHash(window.location.hash)
  suppressHashSync = true

  const previousApi = activeApi.value
  if (parsed.api && Object.hasOwn(availableApis.value, parsed.api)) {
    activeApi.value = parsed.api
  } else if (Object.keys(availableApis.value).length > 1 && !parsed.api) {
    activeApi.value = resolvedDefaultApi.value
  }

  if (parsed.operationKey) {
    selectedKey.value = parsed.operationKey
  }

  selectedOperationTab.value = parsed.tab ?? ''

  if (parsed.view === 'models') {
    openModels(parsed.model ?? '')
  } else if (parsed.view === 'audit') {
    openAudit()
  } else if (parsed.view === 'diff') {
    openDiff()
  } else if (parsed.view === 'changelog') {
    openChangelog()
  } else if (parsed.view === 'settings') {
    openSettings()
  } else if (parsed.operationKey || parsed.view === 'operation') {
    closeSettings()
  }

  suppressHashSync = false

  if (!initial && activeApi.value !== previousApi) {
    void loadSpec()
  }
}

function downloadArtifact(kind: ExportArtifactKind): void {
  if (!document.value) {
    return
  }

  const slug = (document.value.info?.title || 'api-dock')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'api-dock'

  let filename: string
  let mime: string
  let content: string

  if (kind === 'openapi') {
    filename = `${slug}.openapi.json`
    mime = 'application/json;charset=utf-8'
    content = `${JSON.stringify(document.value, null, 2)}\n`
  } else if (kind === 'postman') {
    filename = `${slug}.postman_collection.json`
    mime = 'application/json;charset=utf-8'
    content = `${JSON.stringify(buildPostmanCollection(document.value, window.location.origin), null, 2)}\n`
  } else if (kind === 'typescript') {
    filename = `${slug}.d.ts`
    mime = 'text/typescript;charset=utf-8'
    content = buildFullTypeScriptDefinitions(document.value)
  } else {
    filename = `${slug}.llms.txt`
    mime = 'text/plain;charset=utf-8'
    content = buildFullLlmsTxt(document.value)
  }

  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = window.document.createElement('a')
  link.href = url
  link.download = filename
  window.document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

async function loadLiveDiff(forApi = activeApi.value): Promise<void> {
  const generation = ++diffRequestGeneration

  try {
    const diffUrl = appendApiQuery(`${props.baseUrl.replace(/\/$/, '')}/diff`)
    const response = await fetch(diffUrl, {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
    })

    if (generation !== diffRequestGeneration || activeApi.value !== forApi || !response.ok) {
      return
    }

    const payload: unknown = await response.json()

    if (generation !== diffRequestGeneration || activeApi.value !== forApi) {
      return
    }

    if (
      typeof payload === 'object'
      && payload !== null
      && 'has_breaking' in payload
      && typeof payload.has_breaking === 'boolean'
      && 'changes' in payload
      && Array.isArray(payload.changes)
    ) {
      liveDiff.value = payload as SpecDiffResult
    }
  } catch {
    // Live diff is optional; manual JSON pasting remains available when offline.
  }
}

function isOpenApiDocument(payload: unknown): payload is OpenApiDocument {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'paths' in payload &&
    typeof payload.paths === 'object' &&
    payload.paths !== null
  )
}
</script>

<template>
  <div class="app-shell">
    <div v-if="loading" class="state-screen" aria-live="polite">
      <div class="loading-orbit" aria-hidden="true"><span></span></div>
      <p class="section-kicker">{{ t('shell.loadingKicker') }}</p>
      <h1>{{ t('shell.loadingTitle') }}</h1>
      <p><code>{{ t('shell.loadingDescription', { url: specUrl }) }}</code></p>
    </div>

    <div v-else-if="error" class="state-screen state-screen--error" role="alert">
      <span class="state-screen__symbol" aria-hidden="true">!</span>
      <p class="section-kicker">{{ t('shell.errorKicker') }}</p>
      <h1>{{ t('shell.errorTitle') }}</h1>
      <p>{{ error }}</p>
      <button type="button" @click="loadSpec">{{ t('shell.retry') }}</button>
      <!-- The sidebar is not mounted on this screen, so the switcher lives here too:
           an API that fails to load or documents nothing must not strand the reader. -->
      <label v-if="Object.keys(availableApis).length > 1" class="sidebar-api-switcher">
        <span class="sr-only">{{ t('sidebar.apiSwitcherLabel') }}</span>
        <i class="pi pi-sitemap" aria-hidden="true" />
        <select
          data-testid="api-switcher"
          :value="activeApi"
          :aria-label="t('sidebar.apiSwitcherLabel')"
          @change="switchApi(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="(apiLabel, apiKey) in availableApis" :key="apiKey" :value="apiKey">
            {{ apiLabel }}
          </option>
        </select>
      </label>
    </div>

    <div v-else-if="document && operationCount === 0" class="state-screen">
      <span class="state-screen__symbol" aria-hidden="true">∅</span>
      <p class="section-kicker">{{ t('shell.emptyKicker') }}</p>
      <h1>{{ t('shell.emptyTitle') }}</h1>
      <p>{{ t('shell.emptyDescription') }}</p>
      <label v-if="Object.keys(availableApis).length > 1" class="sidebar-api-switcher">
        <span class="sr-only">{{ t('sidebar.apiSwitcherLabel') }}</span>
        <i class="pi pi-sitemap" aria-hidden="true" />
        <select
          data-testid="api-switcher"
          :value="activeApi"
          :aria-label="t('sidebar.apiSwitcherLabel')"
          @change="switchApi(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="(apiLabel, apiKey) in availableApis" :key="apiKey" :value="apiKey">
            {{ apiLabel }}
          </option>
        </select>
      </label>
    </div>

    <template v-else-if="document && selectedOperation">
      <EndpointSidebar
        :document="document"
        :selected-key="selectedOperation.key"
        :live-diff="liveDiff"
        :apis="availableApis"
        :active-api="activeApi"
        @select="selectOperation"
        @switch-api="switchApi"
        @open-palette="paletteOpen = true"
      />
      <main class="app-main">
        <div class="app-main__content">
          <div class="shell-controls">
            <button
              type="button"
              class="export-bar__button palette-trigger-button"
              data-testid="open-command-palette"
              :title="t('shell.openCommandPalette')"
              :aria-label="t('shell.openCommandPalette')"
              @click="paletteOpen = true"
            >
              <i class="pi pi-search" aria-hidden="true" />
              <kbd>⌘K</kbd>
            </button>

            <div class="export-bar" role="group" :aria-label="t('shell.exportLabel')">
              <button
                type="button"
                class="export-bar__button"
                data-testid="export-openapi"
                :title="t('shell.exportOpenApiTitle')"
                @click="downloadArtifact('openapi')"
              >
                <i class="pi pi-download" aria-hidden="true" />
                <span>OpenAPI</span>
              </button>
              <button
                type="button"
                class="export-bar__button"
                data-testid="export-postman"
                :title="t('shell.exportPostmanTitle')"
                @click="downloadArtifact('postman')"
              >
                <i class="pi pi-download" aria-hidden="true" />
                <span>Postman</span>
              </button>
              <button
                type="button"
                class="export-bar__button"
                data-testid="export-llms"
                :title="t('shell.exportLlmsTitle')"
                @click="downloadArtifact('llms')"
              >
                <i class="pi pi-download" aria-hidden="true" />
                <span>llms.txt</span>
              </button>
              <button
                type="button"
                class="export-bar__button"
                data-testid="export-typescript"
                :title="t('shell.exportTypeScriptTitle')"
                @click="downloadArtifact('typescript')"
              >
                <i class="pi pi-download" aria-hidden="true" />
                <span>.d.ts</span>
              </button>
            </div>

            <div class="locale-switch" role="group" :aria-label="t('shell.language')">
              <button
                v-for="supportedLocale in SUPPORTED_LOCALES"
                :key="supportedLocale"
                type="button"
                class="locale-switch__button"
                :class="{ 'locale-switch__button--active': locale === supportedLocale }"
                :aria-label="`${t('shell.language')}: ${LOCALE_LABELS[supportedLocale]}`"
                :aria-pressed="locale === supportedLocale"
                :title="LOCALE_LABELS[supportedLocale]"
                @click="setLocale(supportedLocale)"
              >
                {{ supportedLocale.toUpperCase() }}
              </button>
            </div>

            <button
              type="button"
              class="theme-toggle"
              :aria-label="themeToggleLabel"
              :title="themeToggleLabel"
              @click="toggleTheme"
            >
              <i
                class="pi"
                :class="theme === 'dark' ? 'pi-sun' : 'pi-moon'"
                aria-hidden="true"
              />
            </button>
          </div>

          <ChangelogPanel
            v-if="changelogOpen"
            :document="document"
            @select="selectOperation"
          />
          <ModelsPanel
            v-else-if="modelsOpen"
            :document="document"
            @select="selectOperation"
            @export-typescript="downloadArtifact('typescript')"
          />
          <AuditPanel
            v-else-if="auditOpen"
            :document="document"
            @select="selectOperation"
          />
          <DiffPanel
            v-else-if="diffOpen"
            :document="document"
            :live-diff="liveDiff"
            @select="selectOperation"
          />
          <SettingsPanel
            v-else-if="settingsOpen"
            :document="document"
            :base-url="baseUrl"
            :csrf-token="csrfToken"
            :profile-storage="profileStorage"
            :profile-lifetime-minutes="profileLifetimeMinutes"
            :active-api="nonDefaultApiParam"
          />
          <OperationDetail
            v-else
            :key="`${activeApi}:${selectedOperation.key}`"
            :document="document"
            :entry="selectedOperation"
            :base-url="baseUrl"
            :csrf-token="csrfToken"
            :live-diff="liveDiff"
            :active-api="Object.keys(availableApis).length > 1 ? activeApi : undefined"
            @select="selectOperation"
          />

          <footer class="app-credit">
            <span class="app-credit__version" :title="t('shell.versionTitle')">{{ versionLabel }}</span>
            <span>{{ t('shell.credit') }}</span>
            <a
              class="app-credit__link"
              href="https://lvntr.dev"
              target="_blank"
              rel="noopener noreferrer"
            >{{ t('shell.creditLink') }}</a>
          </footer>
        </div>
      </main>

      <CommandPalette
        :open="paletteOpen"
        :document="document"
        :has-live-diff="Boolean(liveDiff?.has_snapshot && liveDiff.changes.length > 0)"
        @close="paletteOpen = false"
        @select-operation="selectOperation"
        @export-artifact="downloadArtifact"
      />
    </template>
  </div>
</template>
