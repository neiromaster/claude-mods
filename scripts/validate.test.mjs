import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkReport } from './validate.mjs'

const manifest = { type: 'plugin', file: 'plugin.json', errors: [], warnings: [] }
const report = { success: true, manifest, contents: [] }
const check = data => checkReport(JSON.stringify(data), 'plugin')

test('type errors in warnings fail even when success is true and code is null', () => {
  const warning = { path: 'line 1, column 2', message: 'error TS2322: mismatch', code: null }
  const hook = { file: 'register.tsx', errors: [], warnings: [warning] }
  assert.throws(() => check({ ...report, contents: [hook] }), /register.tsx.*line 1, column 2.*TS2322/)
  assert.throws(() => check({ ...report, manifest: { ...manifest, warnings: [warning] } }), /TS2322/)
})

test('show metadata advice without blocking or scanning notes', () => {
  const warnings = [{ path: 'author', message: 'Missing author' }]
  const directory = { findings: [{ severity: 'warning', code: 'ICON_MISSING', message: 'No icon' }] }
  const output = check({ ...report, manifest: { ...manifest, warnings, notes: ['error TS2322: example'] }, directory })
  assert.match(output.join('\n'), /Missing author/)
  assert.match(output.join('\n'), /No icon/)
  assert.deepEqual(check(report), [])
})

test('reject missing, malformed, mismatched and unsuccessful validation results', () => {
  assert.throws(() => checkReport('not JSON', 'plugin'), /JSON/)
  for (const data of [{}, { ...report, success: false }, { ...report, contents: {} },
    { ...report, contents: [{ ...manifest, warnings: null }] },
    { ...report, manifest: { ...manifest, type: 'marketplace' } },
    { ...report, manifest: { ...manifest, errors: [{ message: 'invalid' }] } },
  ]) assert.throws(() => check(data))
})

test('directory errors and malformed findings cannot pass as advice', () => {
  const error = { file: 'hooks.json', severity: 'error', message: 'invalid hook' }
  assert.throws(() => check({ ...report, directory: { findings: [error] } }), /hooks.json.*invalid hook/)
  for (const findings of ['bad', null, [{}], [{ severity: 'warning' }]]) {
    assert.throws(() => check({ ...report, directory: { findings } }), /finding/)
  }
})
