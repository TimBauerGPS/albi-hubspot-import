import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createOverviewRepository,
  createOverviewHandler,
  getOverview,
  sanitizeOverviewRun,
} from '../../netlify/functions/h2a-overview.js'

const timestamp = '2026-10-05T12:00:00.000Z'
const runId = '00000000-0000-4000-8000-000000000001'

function run(overrides = {}) {
  return {
    id: runId,
    company_id: 'company-1',
    mode: 'live',
    trigger: 'manual',
    status: 'completed',
    totals: { created: 2, delivered: 3 },
    requested_by: 'private-user-id',
    created_at: timestamp,
    started_at: timestamp,
    finished_at: '2026-10-05T12:05:00.000Z',
    error_summary: null,
    ...overrides,
  }
}

function repository(overrides = {}) {
  const calls = []
  return {
    calls,
    async listRuns(companyId, options) {
      calls.push(['listRuns', companyId, options])
      return { items: [run()], hasMore: false }
    },
    async getActiveRun(companyId) {
      calls.push(['getActiveRun', companyId])
      return run({ status: 'running', finished_at: null })
    },
    async getRecentRun(companyId) {
      calls.push(['getRecentRun', companyId])
      return run()
    },
    async getLastCompletedRun(companyId) {
      calls.push(['getLastCompletedRun', companyId])
      return run()
    },
    async countOpenConflicts(companyId) {
      calls.push(['countOpenConflicts', companyId])
      return 4
    },
    async countWaitingActivities(companyId) {
      calls.push(['countWaitingActivities', companyId])
      return 9
    },
    async getSampleReviewRuns(companyId) {
      calls.push(['getSampleReviewRuns', companyId])
      return { latest: null, completed: null }
    },
    async listSampleReviewItems(companyId, runIds) {
      calls.push(['listSampleReviewItems', companyId, runIds])
      return []
    },
    ...overrides,
  }
}

function recordingSupabase() {
  const queries = []
  class Query {
    constructor(table) {
      this.table = table
      this.operations = []
      queries.push(this)
    }

    operation(method, ...args) {
      this.operations.push({ method, args })
      return this
    }

    select(...args) { return this.operation('select', ...args) }
    eq(...args) { return this.operation('eq', ...args) }
    gt(...args) { return this.operation('gt', ...args) }
    not(...args) { return this.operation('not', ...args) }
    is(...args) { return this.operation('is', ...args) }
    in(...args) { return this.operation('in', ...args) }
    order(...args) { return this.operation('order', ...args) }
    range(...args) { return this.operation('range', ...args) }
    limit(...args) { return this.operation('limit', ...args) }
    or(...args) { return this.operation('or', ...args) }
    maybeSingle() { return this.operation('maybeSingle') }
    then(resolve, reject) {
      const result = this.table === 'h2a_conflicts'
        ? { data: null, count: 0, error: null }
        : { data: this.operations.some(item => item.method === 'maybeSingle') ? null : [], error: null }
      return Promise.resolve(result).then(resolve, reject)
    }
  }
  return { queries, from: table => new Query(table) }
}

test('overview is tenant scoped and returns active, recent, last-success, and open-conflict summary', async () => {
  const repo = repository()
  const result = await getOverview({ repository: repo, companyId: 'company-1', limit: 25 })

  assert.deepEqual(repo.calls.map(call => call[1]), Array(7).fill('company-1'))
  assert.equal(result.summary.activeRun.status, 'running')
  assert.equal(result.summary.recentRun.status, 'completed')
  assert.equal(result.summary.lastSuccessfulRun.status, 'completed')
  assert.equal(result.summary.unresolvedConflictCount, 4)
  assert.equal(result.summary.waitingActivityCount, 9)
  assert.equal(result.runs.length, 1)
  assert.equal(result.nextCursor, null)
})

test('overview sanitizes run metadata, totals, and fixed error categories', () => {
  const value = sanitizeOverviewRun(run({
    totals: {
      created: 2,
      would_create_contacts: 5,
      failed: -1,
      conflict: 1.2,
      provider_payload: { token: 'must-not-leak' },
    },
    error_summary: 'transient:timeout',
    source_snapshot: { email: 'private@example.com' },
    api_key: 'must-not-leak',
  }))

  assert.deepEqual(value.totals, { created: 2, would_create_contacts: 5 })
  assert.equal(value.errorCategory, 'Temporary provider problem')
  assert.equal(value.company_id, undefined)
  assert.equal(value.requested_by, undefined)
  assert.equal(value.error_summary, undefined)
  assert.equal(value.source_snapshot, undefined)
  assert.equal(value.api_key, undefined)

  const inheritedKey = sanitizeOverviewRun(run({ error_summary: 'constructor' }))
  assert.equal(inheritedKey.errorCategory, undefined)

  const named = sanitizeOverviewRun(run({ error_summary: 'transient:operation_failed at listContacts (503)' }))
  assert.equal(named.errorCategory, 'Temporary provider problem')
  assert.equal(named.errorCall, 'listContacts (503)')
  assert.equal(sanitizeOverviewRun(run({ error_summary: 'transient:timeout at listActivities' })).errorCall, 'listActivities')
  assert.equal(sanitizeOverviewRun(run({ error_summary: 'constructor at listContacts' })).errorCategory, undefined)
})

test('overview exposes only validated sample metadata needed to label bounded dry runs', () => {
  const sample = sanitizeOverviewRun(run({ mode: 'dry_run', sample_limit_per_type: 10 }))
  assert.equal(sample.sampleLimitPerType, 10)

  for (const value of [0, 51, 1.5, '10']) {
    assert.equal(sanitizeOverviewRun(run({ mode: 'dry_run', sample_limit_per_type: value })).sampleLimitPerType, undefined)
  }
  assert.equal(sanitizeOverviewRun(run({ mode: 'live', sample_limit_per_type: 10 })).sampleLimitPerType, undefined)
})

test('overview exposes the camel-case capture marker only for exact version-one bounded dry runs', () => {
  const sample = sanitizeOverviewRun(run({ mode: 'dry_run', sample_limit_per_type: 10, review_capture_version: 1 }))
  assert.equal(sample.reviewCaptureVersion, 1)
  assert.equal(sample.review_capture_version, undefined)
  for (const malformed of [
    { mode: 'live', sample_limit_per_type: 10, review_capture_version: 1 },
    { mode: 'dry_run', sample_limit_per_type: null, review_capture_version: 1 },
    { mode: 'dry_run', sample_limit_per_type: 9, review_capture_version: 1 },
    { mode: 'dry_run', sample_limit_per_type: '10', review_capture_version: 1 },
    { mode: 'dry_run', sample_limit_per_type: 10, review_capture_version: '1' },
    { mode: 'dry_run', sample_limit_per_type: 10, review_capture_version: 2 },
  ]) assert.equal(sanitizeOverviewRun(run(malformed)).reviewCaptureVersion, undefined)
})

test('overview retains the completed review set independently from a newer failed bounded attempt', async () => {
  const completed = run({ id: 'completed-set', mode: 'dry_run', sample_limit_per_type: 10, review_capture_version: 1 })
  const failed = run({ id: 'failed-attempt', mode: 'dry_run', sample_limit_per_type: 10, review_capture_version: 1,
    status: 'failed', created_at: '2026-10-06T00:00:00Z', source_snapshot: { email: 'private@example.com' }, error_summary: 'private provider text' })
  const repo = repository({
    async listRuns() { return { items: [failed], hasMore: true } },
    async getSampleReviewRuns(companyId) { assert.equal(companyId, 'company-1'); return { latest: failed, completed } },
  })
  const result = await getOverview({ repository: repo, companyId: 'company-1', limit: 1 })
  assert.equal(result.summary.latestSampleRun.id, 'failed-attempt')
  assert.equal(result.summary.latestSampleRun.status, 'failed')
  assert.equal(result.summary.completedSampleRun.id, 'completed-set')
  assert.equal(result.summary.completedSampleRun.reviewCaptureVersion, 1)
  for (const unsafe of ['private@example.com', 'source_snapshot', 'private provider text', 'review_capture_version']) {
    assert.equal(JSON.stringify(result).includes(unsafe), false)
  }
})

test('overview sample lookup scopes current and completed metadata after the tenant date lock', async () => {
  const supabase = recordingSupabase()
  const originalFrom = supabase.from
  supabase.from = table => table === 'h2a_company_config'
    ? { select: columns => { assert.equal(columns, 'initial_start_locked_at'); return {
      eq: (key, value) => { assert.equal(key, 'company_id'); assert.equal(value, 'company-1'); return {
        maybeSingle: async () => ({ data: { initial_start_locked_at: timestamp }, error: null }),
      } },
    } } } : originalFrom(table)
  await createOverviewRepository(supabase).getSampleReviewRuns('company-1')
  assert.equal(supabase.queries.length, 2)
  for (const query of supabase.queries) {
    for (const [key, value] of [['company_id', 'company-1'], ['mode', 'dry_run'], ['sample_limit_per_type', 10]]) {
      assert.ok(query.operations.some(op => op.method === 'eq' && op.args[0] === key && op.args[1] === value))
    }
    assert.ok(query.operations.some(op => op.method === 'gt' && op.args[0] === 'created_at' && op.args[1] === timestamp))
    assert.deepEqual(query.operations.filter(op => op.method === 'order').map(op => op.args), [
      ['created_at', { ascending: false }], ['id', { ascending: false }],
    ])
    assert.ok(query.operations.find(op => op.method === 'select').args[0].includes('review_capture_version'))
  }
  assert.ok(supabase.queries[1].operations.some(op => op.method === 'eq' && op.args[0] === 'status' && op.args[1] === 'completed'))
})

test('sample dry-run review breakdown is deduplicated and exposes only fixed safe categories', async () => {
  const sampleRunId = '00000000-0000-4000-8000-000000000009'
  const sample = run({
    id: sampleRunId,
    mode: 'dry_run',
    sample_limit_per_type: 10,
    totals: { requires_review: 7 },
  })
  const items = [
    {
      id: '00000000-0000-4000-8000-000000000101', run_id: sampleRunId,
      object_type: 'contacts', source_id: 'private-contact-id', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'dry_run_preview', email: 'private@example.com' },
      created_at: '2026-10-05T12:00:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000102', run_id: sampleRunId,
      object_type: 'contacts', source_id: 'private-contact-id', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'create_contact', reason: 'private-replaced-reason' },
      created_at: '2026-10-05T12:01:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000103', run_id: sampleRunId,
      object_type: 'companies', source_id: 'private-company-id', albi_target_type: 'organization', albi_target_id: 'private-albi-id',
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'name_only_candidate', providerMessage: 'must not leak' },
      created_at: '2026-10-05T12:02:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000104', run_id: sampleRunId,
      object_type: 'secret-provider-object', source_id: 'private-source-id', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'provider_secret_detail' },
      created_at: '2026-10-05T12:03:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000105', run_id: sampleRunId,
      object_type: 'emails', source_id: 'private-email-id', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'dry_run_preview' },
      created_at: '2026-10-05T12:04:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000106', run_id: sampleRunId,
      object_type: 'companies', source_id: 'private-company-id', albi_target_type: 'organization', albi_target_id: 'private-albi-id',
      outcome: 'skipped', sanitized_details: { reason: 'superseded_review' },
      created_at: '2026-10-05T12:05:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000107', run_id: sampleRunId,
      object_type: 'calls', source_id: 'private-call-id', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'name_only_candidate' },
      created_at: '2026-10-05T12:06:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000108', run_id: sampleRunId,
      object_type: 'contacts', source_id: 'private-contact-id-2', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'name_only_candidate' },
      created_at: '2026-10-05T12:07:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000109', run_id: sampleRunId,
      object_type: 'meetings', source_id: 'private-meeting-id', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'contact_fields_require_review' },
      created_at: '2026-10-05T12:08:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000110', run_id: sampleRunId,
      object_type: 'emails', source_id: 'private-email-id-2', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'organization_fields_require_review' },
      created_at: '2026-10-05T12:09:00.000Z',
    },
    {
      id: '00000000-0000-4000-8000-000000000111', run_id: sampleRunId,
      object_type: 'notes', source_id: 'private-note-id', albi_target_type: null, albi_target_id: null,
      outcome: 'dry_run', sanitized_details: { proposedAction: 'review_conflict', reason: 'association_contract_unverified' },
      created_at: '2026-10-05T12:10:00.000Z',
    },
  ]
  const repo = repository({
    async listRuns() { return { items: [sample], hasMore: false } },
    async listSampleReviewItems(companyId, runIds) {
      assert.equal(companyId, 'company-1')
      assert.deepEqual(runIds, [sampleRunId])
      return items
    },
  })

  const result = await getOverview({ repository: repo, companyId: 'company-1', limit: 25 })

  assert.deepEqual(result.runs[0].reviewBreakdown, [
    { kind: 'activity', objectType: 'calls', reason: 'name_only_candidate', count: 1 },
    { kind: 'activity', objectType: 'emails', reason: 'organization_fields_require_review', count: 1 },
    { kind: 'activity', objectType: 'meetings', reason: 'contact_fields_require_review', count: 1 },
    { kind: 'activity', objectType: 'notes', reason: 'association_contract_unverified', count: 1 },
    { kind: 'activity', objectType: 'other', reason: 'other_review_reason', count: 1 },
    { kind: 'record', objectType: 'contacts', reason: 'name_only_candidate', count: 1 },
    { kind: 'simulation', objectType: 'emails', reason: 'planned_record_dependency', count: 1 },
  ])
  assert.equal(result.runs[0].reviewBreakdown.reduce((sum, item) => sum + item.count, 0),
    result.runs[0].totals.requires_review)
  const serialized = JSON.stringify(result.runs[0].reviewBreakdown)
  for (const secret of ['private@example.com', 'private-contact-id', 'private-company-id', 'private-albi-id',
    'providerMessage', 'must not leak', 'provider_secret_detail', 'secret-provider-object']) {
    assert.equal(serialized.includes(secret), false)
  }
})

test('overview uses an opaque deterministic effective-time and id cursor', async () => {
  const second = run({ id: '00000000-0000-4000-8000-000000000002', started_at: null,
    created_at: '2026-10-04T09:00:00.000Z' })
  const repo = repository({
    async listRuns(companyId, options) {
      assert.equal(companyId, 'company-1')
      assert.deepEqual(options, { limit: 2, before: null })
      return { items: [run(), second, run({ id: '00000000-0000-4000-8000-000000000003' })], hasMore: true }
    },
  })

  const first = await getOverview({ repository: repo, companyId: 'company-1', limit: 2 })
  assert.equal(first.runs.length, 2)
  assert.deepEqual(first.nextCursor, { effectiveAt: '2026-10-04T09:00:00.000Z', id: second.id })

  await getOverview({ repository: repository(), companyId: 'company-1', limit: 2, cursor: first.nextCursor })
  await assert.rejects(
    () => getOverview({ repository: repository(), companyId: 'company-1', cursor: { effectiveAt: 'not-a-date', id: second.id } }),
    error => error.statusCode === 400,
  )
})

test('overview repository scopes both cursor branches and constructs stable descending keyset queries', async () => {
  const supabase = recordingSupabase()
  const repo = createOverviewRepository(supabase)
  const before = { effectiveAt: '2026-10-04T09:00:00.000Z', id: '00000000-0000-4000-8000-000000000002' }

  await repo.listRuns('company-1', { limit: 2, before })
  const runQueries = supabase.queries.filter(query => query.table === 'h2a_sync_runs')
  assert.equal(runQueries.length, 2)

  for (const query of runQueries) {
    assert.deepEqual(query.operations.find(item => item.method === 'eq')?.args, ['company_id', 'company-1'])
    assert.deepEqual(query.operations.find(item => item.method === 'limit')?.args, [3])
  }
  assert.deepEqual(runQueries[0].operations.filter(item => item.method === 'order').map(item => item.args), [
    ['started_at', { ascending: false }],
    ['id', { ascending: false }],
  ])
  assert.deepEqual(runQueries[0].operations.find(item => item.method === 'not')?.args, ['started_at', 'is', null])
  assert.deepEqual(runQueries[1].operations.filter(item => item.method === 'order').map(item => item.args), [
    ['created_at', { ascending: false }],
    ['id', { ascending: false }],
  ])
  assert.deepEqual(runQueries[1].operations.find(item => item.method === 'is')?.args, ['started_at', null])
  assert.deepEqual(runQueries[0].operations.find(item => item.method === 'or')?.args, [
    `started_at.lt.${before.effectiveAt},and(started_at.eq.${before.effectiveAt},id.lt.${before.id})`,
  ])
  assert.deepEqual(runQueries[1].operations.find(item => item.method === 'or')?.args, [
    `created_at.lt.${before.effectiveAt},and(created_at.eq.${before.effectiveAt},id.lt.${before.id})`,
  ])
})

test('overview summary repository queries retain the authorized company predicate', async () => {
  const supabase = recordingSupabase()
  const repo = createOverviewRepository(supabase)
  await Promise.all([
    repo.getActiveRun('company-1'),
    repo.getRecentRun('company-1'),
    repo.getLastCompletedRun('company-1'),
    repo.countOpenConflicts('company-1'),
    repo.countWaitingActivities('company-1'),
  ])

  assert.equal(supabase.queries.length, 6)
  assert.ok(supabase.queries.some(query => query.table === 'h2a_dry_run_reviews' &&
    query.operations.some(item => item.method === 'eq' && item.args[0] === 'status' && item.args[1] === 'needs_review')))
  assert.ok(supabase.queries.some(query => query.table === 'h2a_conflicts' &&
    query.operations.some(item => item.method === 'eq' && item.args[0] === 'conflict_type' && item.args[1] === 'activity_target')))
  for (const query of supabase.queries) {
    assert.ok(query.operations.some(item => item.method === 'eq' &&
      item.args[0] === 'company_id' && item.args[1] === 'company-1'))
  }
})

test('sample review item query is company scoped, run bounded, and selects only aggregation fields', async () => {
  const supabase = recordingSupabase()
  const repo = createOverviewRepository(supabase)
  const ids = [runId, '00000000-0000-4000-8000-000000000002']

  await repo.listSampleReviewItems('company-1', ids)

  const query = supabase.queries.find(item => item.table === 'h2a_item_results')
  assert.ok(query)
  assert.deepEqual(query.operations.find(item => item.method === 'select')?.args, [
    'id,run_id,object_type,source_id,albi_target_type,albi_target_id,outcome,sanitized_details,created_at',
  ])
  assert.ok(query.operations.some(item => item.method === 'eq' && item.args[0] === 'company_id' && item.args[1] === 'company-1'))
  assert.equal(query.operations.some(item => item.method === 'eq' && item.args[0] === 'outcome'), false)
  assert.ok(query.operations.some(item => item.method === 'in' && item.args[0] === 'run_id' && item.args[1] === ids))
  assert.deepEqual(query.operations.find(item => item.method === 'range')?.args, [0, 999])
})

test('member reads and super-admin tenant selection use the authorization choke point', async () => {
  const calls = []
  const handler = createOverviewHandler({
    requireRequest: async (_event, options) => {
      calls.push(options)
      return { companyId: 'selected-company', supabase: {} }
    },
    repository: repository({
      async listRuns() { return { items: [], hasMore: false } },
      async getActiveRun() { return null },
      async getRecentRun() { return null },
      async getLastCompletedRun() { return null },
      async countOpenConflicts() { return 0 },
    }),
  })

  const response = await handler({ httpMethod: 'GET', queryStringParameters: { companyId: 'selected-company', limit: '10' } })
  assert.equal(response.statusCode, 200)
  assert.equal(calls[0].requireAdmin, false)
  assert.equal(calls[0].requestedCompanyId, 'selected-company')
})

test('overview errors are no-store and never expose raw database details', async () => {
  const handler = createOverviewHandler({
    requireRequest: async () => { throw new Error('password=private database detail') },
  })
  const response = await handler({ httpMethod: 'GET', queryStringParameters: {} })
  assert.equal(response.statusCode, 500)
  assert.equal(response.headers['Cache-Control'], 'no-store')
  assert.deepEqual(JSON.parse(response.body), { error: 'Unable to load HubSpot to Albi overview.' })
  assert.equal(response.body.includes('private'), false)
})

test('the summary says how far activities are synced and when the nightly sync last ran', async () => {
  const repo = repository({
    async getSyncedThrough() { return '2026-11-18T19:15:50.796+00:00' },
    async getLastNightlyRun() { return run({ trigger: 'scheduled' }) },
  })
  const result = await getOverview({ repository: repo, companyId: 'company-1', limit: 25 })
  assert.equal(result.summary.syncedThrough, '2026-11-18T19:15:50.796Z')
  assert.equal(result.summary.lastNightlyRun.trigger, 'scheduled')
  const empty = await getOverview({ repository: repository({ async getSyncedThrough() { return 'nonsense' }, async getLastNightlyRun() { return null } }),
    companyId: 'company-1', limit: 25 })
  assert.equal(empty.summary.syncedThrough, null)
  assert.equal(empty.summary.lastNightlyRun, null)
})

test('the summary counts activities Albi refused, with its most common reasons', async () => {
  const repo = repository({ async getRefusedActivities() { return { count: 5, reasons: [{ reason: 'Notes are required', count: 4 }, { reason: 'x'.repeat(400), count: 1 }] } } })
  const result = await getOverview({ repository: repo, companyId: 'company-1', limit: 25 })
  assert.equal(result.summary.refusedActivityCount, 5)
  assert.equal(result.summary.refusedActivityReasons[0].reason, 'Notes are required')
  assert.equal(result.summary.refusedActivityReasons[1].reason.length, 200)
})

test('synced-through counts a type the sync checked with nothing new, and names a type that is held back', async () => {
  const day = 86400000
  const now = Date.now()
  const iso = ms => new Date(ms).toISOString()
  const make = rows => createOverviewRepository(fakeCursorSupabase(rows))
  // Idle types (no new activity since Nov 23/25) were checked last night: synced through last night.
  const idle = make([
    { object_type: 'meetings', cursor_timestamp: iso(now - 7 * day), checked_through: iso(now - day / 4) },
    { object_type: 'calls', cursor_timestamp: iso(now - 5 * day), checked_through: iso(now - day / 4) },
    { object_type: 'emails', cursor_timestamp: iso(now - day / 3), checked_through: iso(now - day / 4) },
  ])
  assert.deepEqual(await idle.getSyncedThrough('company-1'), { at: iso(now - day / 4), objectType: 'meetings' })
  // A type the run could not finish keeps its last delivered activity and is the one named.
  const held = make([
    { object_type: 'meetings', cursor_timestamp: iso(now - 7 * day), checked_through: iso(now - day / 4) },
    { object_type: 'calls', cursor_timestamp: iso(now - 5 * day), checked_through: iso(now - 5 * day) },
  ])
  assert.deepEqual(await held.getSyncedThrough('company-1'), { at: iso(now - 5 * day), objectType: 'calls' })
  // Before the column exists (or before any run records it), the cursor alone is used, as before.
  const legacy = make([{ object_type: 'notes', cursor_timestamp: iso(now - 2 * day) }])
  assert.deepEqual(await legacy.getSyncedThrough('company-1'), { at: iso(now - 2 * day), objectType: 'notes' })
  assert.equal(await make([]).getSyncedThrough('company-1'), null)

  const result = await getOverview({ repository: repository({ async getSyncedThrough() { return { at: iso(now - 5 * day), objectType: 'calls' } },
    async getLastNightlyRun() { return null } }), companyId: 'company-1', limit: 25 })
  assert.equal(result.summary.syncedThrough, iso(now - 5 * day))
  assert.equal(result.summary.syncedThroughType, 'calls')
})

function fakeCursorSupabase(rows) {
  return {
    from(table) {
      assert.equal(table, 'h2a_cursors')
      const builder = { select() { return builder }, eq() { return builder },
        then(resolve, reject) { return Promise.resolve({ data: rows.map(row => ({ ...row })), error: null }).then(resolve, reject) } }
      return builder
    },
  }
}
