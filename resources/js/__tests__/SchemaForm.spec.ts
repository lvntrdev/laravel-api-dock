import { mount, type VueWrapper } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import SchemaForm from '@/components/SchemaForm.vue'
import { setLocale, t } from '@/lib/i18n'
import { fieldKind, isFileSchema } from '@/lib/schemaForm'
import type { OpenApiDocument, ReferenceObject, SchemaObject } from '@/types/openapi'

const document: OpenApiDocument = {
  openapi: '3.1.0',
  paths: {},
  components: {
    schemas: {
      Address: {
        type: 'object',
        properties: { city: { type: 'string' } },
      },
      Node: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          child: { $ref: '#/components/schemas/Node' },
        },
      },
    },
  },
}

const bodySchema: SchemaObject = {
  type: 'object',
  required: ['status'],
  properties: {
    status: { type: 'string', enum: ['draft', 'published'] },
    active: { type: 'boolean' },
    address: { $ref: '#/components/schemas/Address' },
    lines: {
      type: 'array',
      items: { type: 'object', properties: { qty: { type: 'integer' } } },
    },
    avatar: { type: 'string', format: 'binary' },
    meta: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
  },
}

const initialValue = {
  status: 'draft',
  active: false,
  address: { city: 'Izmir', zip: '35000' },
  lines: [{ qty: 1 }],
  meta: 'x',
  extra: { keep: true },
}

function mountForm(
  modelValue: unknown = initialValue,
  schema: SchemaObject | ReferenceObject = bodySchema,
  allowFiles = true,
) {
  setLocale('en')

  return mount(SchemaForm, { props: { schema, document, modelValue, files: {}, allowFiles } })
}

function control(wrapper: VueWrapper, label: string) {
  const labelElement = wrapper.findAll('label').find((candidate) => candidate.text().replace('*', '').trim() === label)

  if (!labelElement) {
    throw new Error(`No label "${label}"`)
  }

  return wrapper.find(`[id="${labelElement.attributes('for')}"]`)
}

function lastValue(wrapper: VueWrapper): unknown {
  const emitted = wrapper.emitted('update:modelValue') ?? []

  return emitted.at(-1)?.[0]
}

describe('fieldKind', () => {
  it.each<[string, SchemaObject, string]>([
    ['enum', { type: 'string', enum: ['a'] }, 'select'],
    ['boolean', { type: 'boolean' }, 'checkbox'],
    ['number', { type: 'number' }, 'number'],
    ['integer', { type: 'integer' }, 'integer'],
    ['nullable integer', { type: ['integer', 'null'] }, 'integer'],
    ['date', { type: 'string', format: 'date' }, 'date'],
    ['password format', { type: 'string', format: 'password' }, 'password'],
    ['writeOnly string', { type: 'string', writeOnly: true }, 'password'],
    ['string', { type: 'string' }, 'text'],
    ['object', { type: 'object', properties: { a: { type: 'string' } } }, 'object'],
    ['array', { type: 'array', items: { type: 'string' } }, 'array'],
    ['binary', { type: 'string', format: 'binary' }, 'file'],
    ['contentMediaType', { type: 'string', contentMediaType: 'image/png' }, 'file'],
    ['oneOf union', { oneOf: [{ type: 'string' }, { type: 'integer' }] }, 'json'],
    ['type union', { type: ['string', 'integer'] }, 'json'],
    ['free-form object', { type: 'object' }, 'json'],
    ['untyped', {}, 'json'],
  ])('maps %s', (_, schema, expected) => {
    expect(fieldKind(schema, document)).toBe(expected)
  })

  it('resolves references and falls back to json for a dangling one', () => {
    expect(fieldKind({ $ref: '#/components/schemas/Address' }, document)).toBe('object')
    expect(fieldKind({ $ref: '#/components/schemas/Missing' }, document)).toBe('json')
  })

  it('treats file arrays as file schemas', () => {
    expect(isFileSchema({ type: 'string', format: 'binary' }, document)).toBe(true)
    expect(isFileSchema({ type: 'array', items: { type: 'string', format: 'binary' } }, document)).toBe(true)
    expect(isFileSchema({ type: 'array', items: { type: 'string' } }, document)).toBe(false)
  })
})

describe('SchemaForm', () => {
  it('labels every control and marks required properties', () => {
    const wrapper = mountForm()

    for (const element of wrapper.findAll('input, select')) {
      expect(wrapper.find(`label[for="${element.attributes('id')}"]`).exists()).toBe(true)
    }

    const status = control(wrapper, 'status')
    expect(status.element.tagName).toBe('SELECT')
    expect(status.attributes('required')).toBeDefined()
    expect(wrapper.find('.schema-form__required').attributes('title')).toBe(t('form.required'))
    expect(wrapper.findAll('fieldset legend').map((legend) => legend.text())).toEqual(['address', 'lines', 'lines[0]'])
  })

  it('emits a new object for an enum edit and keeps unknown keys', async () => {
    const wrapper = mountForm()

    await control(wrapper, 'status').setValue('1')

    expect(lastValue(wrapper)).toEqual({ ...initialValue, status: 'published' })
    expect(lastValue(wrapper)).not.toBe(initialValue)
    expect(initialValue.status).toBe('draft')
  })

  it('emits a boolean for a checkbox', async () => {
    const wrapper = mountForm()

    await control(wrapper, 'active').setValue(true)

    expect(lastValue(wrapper)).toEqual({ ...initialValue, active: true })
  })

  it('edits a nested object without dropping its undeclared keys', async () => {
    const wrapper = mountForm()

    await control(wrapper, 'city').setValue('Ankara')

    expect(lastValue(wrapper)).toEqual({
      ...initialValue,
      address: { city: 'Ankara', zip: '35000' },
    })
  })

  it('edits, adds and removes rows of an array of objects', async () => {
    const wrapper = mountForm()

    await control(wrapper, 'qty').setValue('5')
    expect(lastValue(wrapper)).toEqual({ ...initialValue, lines: [{ qty: 5 }] })

    await wrapper.find('.schema-form__add').trigger('click')
    expect(lastValue(wrapper)).toEqual({ ...initialValue, lines: [{ qty: 1 }, { qty: 0 }] })

    await wrapper.find('.schema-form__remove').trigger('click')
    expect(lastValue(wrapper)).toEqual({ ...initialValue, lines: [] })
  })

  it('reports a file selection through update:files only', async () => {
    const wrapper = mountForm()
    const input = control(wrapper, 'avatar')
    const file = new File(['x'], 'avatar.png', { type: 'image/png' })

    expect(input.attributes('type')).toBe('file')
    Object.defineProperty(input.element, 'files', { value: [file] })
    await input.trigger('change')

    expect(wrapper.emitted('update:files')).toEqual([[{ avatar: [file] }]])
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('edits a binary property as a string when the body cannot carry files', async () => {
    const wrapper = mountForm({}, {
      type: 'object',
      properties: { avatar: { type: 'string', contentMediaType: 'image/png' } },
    }, false)
    const input = control(wrapper, 'avatar')

    expect(input.attributes('type')).toBe('text')
    await input.setValue('aGk=')
    expect(lastValue(wrapper)).toEqual({ avatar: 'aGk=' })
    expect(wrapper.emitted('update:files')).toBeUndefined()
  })

  it('writes back a json field only when its text parses', async () => {
    const wrapper = mountForm()
    const input = control(wrapper, 'meta')

    expect((input.element as HTMLInputElement).value).toBe('"x"')

    await input.setValue('{bad')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.text()).toContain(t('form.invalidJson'))
    expect(input.attributes('aria-invalid')).toBe('true')

    await input.setValue('42')
    expect(lastValue(wrapper)).toEqual({ ...initialValue, meta: 42 })
    expect(wrapper.text()).not.toContain(t('form.invalidJson'))
  })

  it('renders a file property below the top level as a text field', () => {
    const wrapper = mountForm({}, {
      type: 'object',
      properties: {
        nested: { type: 'object', properties: { doc: { type: 'string', format: 'binary' } } },
      },
    })

    expect(control(wrapper, 'doc').attributes('type')).toBe('text')
  })

  it('caps recursion depth with a json field', () => {
    const wrapper = mountForm({}, { $ref: '#/components/schemas/Node' })

    expect(wrapper.findAll('fieldset')).toHaveLength(4)
    expect(control(wrapper, 'child').classes()).toContain('schema-form__json')
  })

  it('unwraps Scramble nullable $ref unions into native select and fieldset controls', async () => {
    const docWithEnum: OpenApiDocument = {
      ...document,
      components: {
        schemas: {
          ...document.components?.schemas,
          OrderStatus: { type: 'string', enum: ['open', 'closed'] },
        },
      },
    }
    const nullableEnum = {
      anyOf: [{ $ref: '#/components/schemas/OrderStatus' }, { type: 'null' }],
    }
    const nullableObject = {
      anyOf: [{ $ref: '#/components/schemas/Address' }, { type: 'null' }],
    }

    expect(fieldKind(nullableEnum, docWithEnum)).toBe('select')
    expect(fieldKind(nullableObject, docWithEnum)).toBe('object')

    const wrapper = mount(SchemaForm, {
      props: {
        document: docWithEnum,
        schema: {
          type: 'object',
          properties: {
            status: nullableEnum,
            shipping: nullableObject,
          },
        },
        modelValue: { status: 'open', shipping: { city: 'Ankara' } },
      },
    })

    const select = wrapper.find('select')
    expect(select.exists()).toBe(true)
    expect(select.findAll('option').map((opt) => opt.text())).toEqual([t('form.emptyOption'), 'open', 'closed'])
    await select.setValue('1')
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({
      status: 'closed',
      shipping: { city: 'Ankara' },
    })
    expect(wrapper.find('fieldset').exists()).toBe(true)
  })

  it('does not wipe an in-progress negative sign when validity.badInput is set on a number control', async () => {
    const wrapper = mountForm({ amount: 0 }, {
      type: 'object',
      properties: { amount: { type: 'number' } },
    })
    const input = control(wrapper, 'amount')
    const el = input.element as HTMLInputElement

    el.value = ''
    Object.defineProperty(el, 'validity', { value: { badInput: true }, configurable: true })
    await input.trigger('input')

    expect(wrapper.emitted('update:modelValue')).toBeUndefined()

    Object.defineProperty(el, 'validity', { value: { badInput: false }, configurable: true })
    el.value = '-5'
    await input.trigger('input')

    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({ amount: -5 })
  })
})
