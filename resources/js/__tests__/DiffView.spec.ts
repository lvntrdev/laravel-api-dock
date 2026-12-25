import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import DiffView from '@/components/DiffView.vue'
import EndpointSidebar from '@/components/EndpointSidebar.vue'
import { operationDiffSeverity } from '@/lib/diff'
import type { SpecDiffResult } from '@/types/diff'
import type { OpenApiDocument, OperationEntry } from '@/types/openapi'

const sampleDocument: OpenApiDocument = {
  openapi: '3.1.0',
  paths: {
    '/users': {
      get: { summary: 'List users', responses: { '200': { description: 'OK' } } },
      post: { summary: 'Create user', responses: { '201': { description: 'Created' } } },
    },
    '/health': {
      get: { summary: 'Health check', responses: { '200': { description: 'OK' } } },
    },
  },
}

const getUsersEntry: OperationEntry = {
  key: 'get:/users',
  method: 'get',
  path: '/users',
  operation: sampleDocument.paths!['/users']!.get!,
  parameters: [],
}

describe('DiffView', () => {
  it('groups every change into the matching severity bucket', () => {
    const diff: SpecDiffResult = {
      has_breaking: true,
      changes: [
        {
          severity: 'breaking',
          path: '/users.get.responses.200',
          operation: 'GET /users',
          type: 'response_code_removed',
          description: 'Response 200 was removed.',
        },
        {
          severity: 'additive',
          path: '/users.post',
          operation: 'POST /users',
          type: 'operation_added',
          description: 'POST /users was added.',
        },
        {
          severity: 'cosmetic',
          path: '/users.get.summary',
          operation: 'GET /users',
          type: 'cosmetic_change',
          description: 'The summary changed.',
        },
      ],
    }

    const wrapper = mount(DiffView, { props: { diff } })
    const breaking = wrapper.get('[data-severity="breaking"]')
    const additive = wrapper.get('[data-severity="additive"]')
    const cosmetic = wrapper.get('[data-severity="cosmetic"]')

    expect(breaking.text()).toContain('Response 200 was removed.')
    expect(breaking.text()).not.toContain('POST /users was added.')
    expect(additive.text()).toContain('POST /users was added.')
    expect(additive.text()).not.toContain('The summary changed.')
    expect(cosmetic.text()).toContain('The summary changed.')
    expect(cosmetic.text()).not.toContain('Response 200 was removed.')
  })

  it('accepts pasted api-dock:diff JSON', async () => {
    const wrapper = mount(DiffView)

    await wrapper.get('[data-testid="diff-input"]').setValue(JSON.stringify({
      has_breaking: false,
      changes: [{
        severity: 'additive',
        path: '/health.get',
        operation: 'GET /health',
        type: 'operation_added',
        description: 'GET /health was added.',
      }],
    }))

    expect(wrapper.get('[data-severity="additive"]').text()).toContain('GET /health was added.')
  })

  it('filters live snapshot diffs to the current operation and toggles to the whole contract', async () => {
    const diff: SpecDiffResult = {
      has_snapshot: true,
      has_breaking: true,
      changes: [
        {
          severity: 'breaking',
          path: '/users.get.responses.200',
          operation: 'GET /users',
          type: 'response_code_removed',
          description: 'GET /users lost 200.',
        },
        {
          severity: 'additive',
          path: '/users.post',
          operation: 'POST /users',
          type: 'operation_added',
          description: 'POST /users was added.',
        },
      ],
    }

    const wrapper = mount(DiffView, {
      props: {
        document: sampleDocument,
        operation: getUsersEntry,
        diff,
      },
    })

    expect(wrapper.find('[data-testid="diff-live-badge"]').exists()).toBe(true)
    expect(wrapper.get('[data-severity="breaking"]').text()).toContain('GET /users lost 200.')
    expect(wrapper.get('[data-severity="additive"]').text()).not.toContain('POST /users was added.')

    await wrapper.get('[data-testid="diff-scope-all"]').trigger('click')
    expect(wrapper.get('[data-severity="additive"]').text()).toContain('POST /users was added.')

    await wrapper.get('[data-testid="diff-operation-jump"]').trigger('click')
    expect(wrapper.emitted('select')?.[0]?.[0]).toMatchObject({ key: 'post:/users' })
  })

  it('shows a missing-snapshot notice when has_snapshot is false and marks modified operations in the sidebar', () => {
    const noSnapshot = mount(DiffView, {
      props: {
        diff: { has_snapshot: false, has_breaking: false, changes: [] },
      },
    })
    expect(noSnapshot.find('[data-testid="diff-no-snapshot"]').exists()).toBe(true)

    const liveDiff: SpecDiffResult = {
      has_snapshot: true,
      has_breaking: true,
      changes: [
        {
          severity: 'breaking',
          path: '/users.get.responses.200',
          operation: 'GET /users',
          type: 'response_code_removed',
          description: 'Breaking change on GET /users.',
        },
      ],
    }

    expect(operationDiffSeverity(liveDiff, getUsersEntry)).toBe('breaking')

    const sidebar = mount(EndpointSidebar, {
      props: {
        document: sampleDocument,
        selectedKey: 'get:/users',
        liveDiff,
      },
    })

    expect(sidebar.find('[data-testid="open-diff"]').exists()).toBe(true)
    expect(sidebar.find('.operation-diff-dot[data-severity="breaking"]').exists()).toBe(true)
  })
})
