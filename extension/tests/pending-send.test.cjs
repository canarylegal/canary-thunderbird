const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')

function load(rel) {
  const ctx = vm.createContext({ console, Date, setTimeout, clearTimeout, URL, TextEncoder })
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'), ctx)
  return ctx
}

test('attach rows pick the same type icons as the matter document list', () => {
  const ui = load('compose-attach-ui.js').canaryComposeAttachUi
  assert.equal(ui.fileIconName({ mime_type: 'application/pdf', original_filename: 'a.pdf' }), 'file-pdf.svg')
  assert.equal(ui.fileIconName({ mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', original_filename: 'Fresh note 02.docx' }), 'file-office.svg')
  assert.equal(ui.fileIconName({ mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', original_filename: 'a.xlsx' }), 'file-office-green.svg')
  assert.equal(ui.fileIconName({ mime_type: 'image/png', original_filename: 'a.png' }), 'file-image.svg')
  assert.equal(ui.fileIconName({ mime_type: 'message/rfc822', original_filename: 'note.eml' }), 'file-mail.svg')
  assert.equal(ui.fileIconName({ mime_type: 'application/octet-stream', original_filename: 'blob.bin' }), 'file-generic.svg')
  for (const name of ['file-pdf.svg', 'file-office.svg', 'file-office-green.svg', 'file-image.svg', 'file-text.svg', 'file-archive.svg', 'file-generic.svg', 'file-mail.svg']) {
    assert.equal(fs.existsSync(path.join(__dirname, '..', 'compose-panel', 'icons', name)), true, name)
  }
})

test('only a recent mailto handoff binds; leftovers do not', () => {
  const ctx = vm.createContext({ console, Date, setTimeout, clearTimeout, URL, TextEncoder })
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'canary-shared.js'), 'utf8'), ctx)
  ctx.canaryShared.getGecko = () => null
  ctx.canaryComposeStore = {
    blankState() { return {} },
    getTabState: async () => ({}),
    setTabState: async () => ({}),
    clearTabState: async () => {},
    setActiveComposeTab: async () => {},
    getActiveComposeTab: async () => null,
    registerComposeTabTracking() {},
  }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'compose-prefill.js'), 'utf8'), ctx)
  const classify = ctx.canaryPendingSend.classifyPendingSend
  const now = 1_700_000_000_000
  const mailto = (ageMs) => ({
    active: true,
    case_id: 'matter',
    expires_at: new Date(now - ageMs + 900 * 1000).toISOString(),
  })
  assert.equal(classify(mailto(0), now), 'fresh')
  assert.equal(classify(mailto(2 * 60 * 1000), now), 'fresh')
  assert.equal(classify(mailto(10 * 60 * 1000), now), 'stale')
  assert.equal(classify({ active: true, case_id: 'matter', expires_at: new Date(now + 86400 * 1000).toISOString() }, now), 'long-lived')
  assert.equal(classify({ active: false }, now), 'absent')
  assert.equal(classify({ active: true, case_id: 'matter' }, now), 'unknown')
})
