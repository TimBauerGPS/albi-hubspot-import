import test from 'node:test'
import assert from 'node:assert/strict'
import { addAlbiUrl, albiUrlFor } from '../../shared/albiUrl.js'
import { runAlbiUrlBackfill } from '../../netlify/functions/_albiUrlBackfill.js'

const LINK = 'https://app.albiware.com/projects/123'

test('albiUrlFor keeps http(s) links and drops anything HubSpot would reject', () => {
  assert.equal(albiUrlFor(` ${LINK} `), LINK)
  assert.equal(albiUrlFor(''), '')
  assert.equal(albiUrlFor(null), '')
  assert.equal(albiUrlFor('GPC-24-WTR1'), '')
  assert.equal(albiUrlFor('javascript:alert(1)'), '')
})

test('addAlbiUrl only sets the property when the account has it and the link is usable', () => {
  assert.deepEqual(addAlbiUrl({ dealname: 'A' }, LINK, true), { dealname: 'A', albi_url: LINK })
  assert.deepEqual(addAlbiUrl({ dealname: 'A' }, LINK, false), { dealname: 'A' })
  assert.deepEqual(addAlbiUrl({ dealname: 'A' }, 'not a link', true), { dealname: 'A' })
})

function deals(from, count) {
  return Array.from({ length: count }, (_, i) => ({ id: String(from + i), properties: { project_id: `JOB-${from + i}` } }))
}

function fakeHubSpot(pages) {
  const calls = []
  const hsPost = async (path, body) => {
    calls.push({ path, body })
    if (path.endsWith('/search')) return pages.shift()
    return { results: body.inputs.map(input => ({ id: input.id })) }
  }
  return { calls, hsPost }
}

test('backfill writes links in batches, skips deals with no saved link, and walks by id', async () => {
  const hs = fakeHubSpot([
    { total: 103, results: deals(1, 100), paging: { next: { after: '100' } } },
    { total: 3, results: deals(101, 3) },
  ])
  const lookupLinks = async ids => new Map(ids.filter(id => id !== 'JOB-2').map(id => [id, `${LINK}/${id}`]))

  const result = await runAlbiUrlBackfill({ hsPost: hs.hsPost, lookupLinks, budgetMs: 60_000 })

  assert.deepEqual(result, { after: '103', done: true, scanned: 103, updated: 102, noLink: 1, sharedLink: 0, failed: 0, remaining: 0 })
  const searches = hs.calls.filter(c => c.path.endsWith('/search'))
  assert.equal(searches.length, 2)
  assert.deepEqual(searches[1].body.filterGroups[0].filters.at(-1), { propertyName: 'hs_object_id', operator: 'GT', value: '100' })
  assert.ok(searches[0].body.filterGroups[0].filters.some(f => f.propertyName === 'albi_url' && f.operator === 'NOT_HAS_PROPERTY'))
  const updates = hs.calls.filter(c => c.path.endsWith('/batch/update'))
  assert.equal(updates.length, 2)
  assert.equal(updates[0].body.inputs.length, 99)
  assert.deepEqual(updates[1].body.inputs[0], { id: '101', properties: { albi_url: `${LINK}/JOB-101` } })
})

test('backfill stops at its time budget and hands back a cursor', async () => {
  const hs = fakeHubSpot([{ total: 500, results: deals(1, 100), paging: { next: { after: '100' } } }])
  let clock = 0
  const result = await runAlbiUrlBackfill({
    hsPost: async (path, body) => { clock += 5000; return hs.hsPost(path, body) },
    lookupLinks: async ids => new Map(ids.map(id => [id, `${LINK}/${id}`])),
    budgetMs: 6000,
    now: () => clock,
  })
  assert.equal(result.done, false)
  assert.equal(result.after, '100')
  assert.equal(result.remaining, 400)
  assert.equal(result.updated, 100)
})

test('backfill waits and retries when HubSpot rate-limits', async () => {
  let searches = 0
  const waits = []
  const result = await runAlbiUrlBackfill({
    hsPost: async path => {
      if (path.endsWith('/search') && searches++ === 0) throw new Error('HubSpot 429: too many')
      return { total: 0, results: [] }
    },
    lookupLinks: async () => new Map(),
    sleep: async ms => { waits.push(ms) },
  })
  assert.deepEqual(waits, [1000])
  assert.equal(result.done, true)
})

// The refusal HubSpot sent on the first live run, as hsPost reports it.
const REAL_CONFLICT = 'HubSpot 400: ' + JSON.stringify({
  status: 'error',
  message: 'Property values were not valid: ' + JSON.stringify([{ isValid: false, message: 'Values for property "albi_url" must be unique. Given 2 updates with value "https://app.albiware.com/Project/2532247?tab=BasicInfo".', error: 'CONFLICTING_UNIQUE_VALUE', name: 'albi_url', propertyValue: 'https://app.albiware.com/Project/2532247?tab=BasicInfo' }]),
  errors: [{ message: 'Values for property "albi_url" must be unique. Given 2 updates with value "https://app.albiware.com/Project/2532247?tab=BasicInfo".', code: 'CONFLICTING_UNIQUE_VALUE' }],
  category: 'VALIDATION_ERROR',
})

test('a unique-value refusal is recognized and names the link', async () => {
  const { isAlbiUrlConflict, conflictingAlbiUrls } = await import('../../shared/albiUrl.js')
  assert.equal(isAlbiUrlConflict(new Error(REAL_CONFLICT)), true)
  assert.equal(isAlbiUrlConflict(new Error('HubSpot 400: dealstage invalid')), false)
  assert.deepEqual(conflictingAlbiUrls(new Error(REAL_CONFLICT)), ['https://app.albiware.com/Project/2532247?tab=BasicInfo'])
})

test('a deal write refused over its link is sent again without albi_url', async () => {
  const { withoutAlbiUrlOnConflict } = await import('../../shared/albiUrl.js')
  const sent = []
  const result = await withoutAlbiUrlOnConflict({ dealname: 'A', albi_url: LINK }, async props => {
    sent.push(props)
    if (props.albi_url) throw new Error(REAL_CONFLICT)
    return { id: '1' }
  })
  assert.deepEqual(result, { id: '1' })
  assert.deepEqual(sent, [{ dealname: 'A', albi_url: LINK }, { dealname: 'A' }])
  await assert.rejects(withoutAlbiUrlOnConflict({ dealname: 'A', albi_url: LINK }, async () => { throw new Error('HubSpot 500: down') }), /500/)
})

test('deals on one Albi project all get its link when HubSpot allows repeats', async () => {
  const updates = []
  const result = await runAlbiUrlBackfill({
    hsPost: async (path, body) => {
      if (path.endsWith('/search')) return { total: 2, results: deals(1, 2) }
      updates.push(body.inputs)
      return { results: body.inputs }
    },
    lookupLinks: async () => new Map([['JOB-1', LINK], ['JOB-2', LINK]]),
    budgetMs: 60_000,
  })
  assert.equal(result.updated, 2)
  assert.equal(result.sharedLink, 0)
  assert.deepEqual(updates[0].map(i => i.properties.albi_url), [LINK, LINK])
})

test('when albi_url requires unique values, a shared link goes to one deal and a taken link is skipped', async () => {
  const taken = 'https://app.albiware.com/Project/2532247?tab=BasicInfo'
  const held = new Set([taken]) // already on a deal outside this batch
  const refusal = url => new Error(REAL_CONFLICT.replaceAll(taken, url))
  const updates = []
  const result = await runAlbiUrlBackfill({
    hsPost: async (path, body) => {
      if (path.endsWith('/search')) return { total: 4, results: deals(1, 4) }
      updates.push(body.inputs.map(i => i.id))
      const inBatch = new Set()
      for (const { properties: { albi_url: url } } of body.inputs) {
        if (held.has(url) || inBatch.has(url)) throw refusal(url)
        inBatch.add(url)
      }
      for (const url of inBatch) held.add(url)
      return { results: body.inputs }
    },
    lookupLinks: async () => new Map([['JOB-1', `${LINK}/a`], ['JOB-2', `${LINK}/a`], ['JOB-3', taken], ['JOB-4', `${LINK}/b`]]),
    budgetMs: 60_000,
  })
  assert.equal(result.updated, 2)
  assert.equal(result.sharedLink, 2)
  assert.equal(result.failed, 0)
  assert.deepEqual(updates.at(-1), ['1', '4'])
})
