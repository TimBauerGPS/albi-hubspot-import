import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useOutletContext } from 'react-router-dom'
import { getH2AOverview, retryH2ARefusedActivities, runH2ASync } from '../../lib/hubspotToAlbi'
import { mergeOverviewRefresh, overviewPollingPauseNotice, presentRunTotals } from './operations.js'
import { presentReviewBreakdown } from './reviewBreakdown.js'

const ACTIVITY_TYPE_LABELS = { meetings: 'meetings', calls: 'calls', emails: 'emails', communications: 'texts', notes: 'notes' }

const ACTIVE_STATUSES = new Set(['queued', 'running', 'paused'])
const MAX_ACTIVE_POLLS = 12
const POLL_DELAY_MS = 5000
const statusTone = {
  completed: 'bg-green-50 text-green-800 ring-green-600/20',
  partially_failed: 'bg-amber-50 text-amber-800 ring-amber-600/20',
  failed: 'bg-red-50 text-red-800 ring-red-600/20',
  paused: 'bg-amber-50 text-amber-800 ring-amber-600/20',
  cancelled: 'bg-gray-100 text-gray-700 ring-gray-500/20',
  queued: 'bg-brand-50 text-brand-800 ring-brand-600/20',
  running: 'bg-brand-50 text-brand-800 ring-brand-600/20',
}
const buttonPrimary = 'rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50'
const buttonSecondary = 'rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-gray-700 transition hover:border-brand-300 hover:bg-brand-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-50'

function words(value) {
  return String(value ?? 'Unknown').replaceAll('_', ' ')
}

function dateTime(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return 'Not yet'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function dateOnly(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value))
}

// A live run that failed nothing but left activities waiting on records to resolve finished normally.
function waitingOnly(run) {
  return run?.status === 'partially_failed' && run?.mode !== 'dry_run' && !(Number(run?.totals?.failed) > 0)
}
function runStatusLabel(run) {
  return waitingOnly(run) ? 'Finished, some waiting' : words(run?.status)
}

function StatusBadge({ status, run }) {
  const waiting = waitingOnly(run)
  return (
    <span className={`inline-flex rounded-md px-2 py-1 text-xs font-semibold ring-1 ring-inset ${waiting ? statusTone.completed : `capitalize ${statusTone[status] ?? statusTone.cancelled}`}`}>
      {waiting ? 'Finished, some waiting' : words(status)}
    </span>
  )
}

function RunTotals({ run }) {
  const totals = presentRunTotals(run)
  if (totals.length === 0) return <span className="text-xs text-gray-500">No outcome totals recorded</span>
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1">
      {totals.map(total => (
        <div key={total.key} className="flex gap-1 text-xs">
          <dt className="text-gray-500">{total.label}</dt>
          <dd className="font-semibold tabular-nums text-gray-900">{total.value}</dd>
        </div>
      ))}
    </dl>
  )
}

function ReviewBreakdown({ run, canReview }) {
  const breakdown = presentReviewBreakdown(run)
  if (!breakdown) return null

  return (
    <details className="mt-3 max-w-2xl text-xs text-gray-600">
      <summary className="w-fit cursor-pointer rounded font-semibold text-brand-700 hover:text-brand-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2">
        Why {breakdown.count} need review
      </summary>
      <div className="mt-3 space-y-3 border-l-2 border-gray-200 pl-3">
        {breakdown.groups.map(group => (
          <section key={group.key}>
            <h4 className="flex items-baseline gap-1.5 font-semibold text-gray-900">
              <span>{group.label}</span>
              <span className="text-gray-500 tabular-nums">({group.total})</span>
            </h4>
            <p className="mt-0.5 leading-5 text-gray-500">{group.description}</p>
            <ul className="mt-1.5 space-y-1">
              {group.items.map(item => (
                <li key={item.key} className="flex items-start justify-between gap-4 leading-5">
                  {canReview && group.key === 'record' && /^(contacts|organizations|companies):/.test(item.key) ? (
                    <Link to={`/hubspot-to-albi/sample-review?objectType=${item.key.startsWith('contacts:') ? 'contacts' : 'companies'}&reason=${encodeURIComponent(item.key.slice(item.key.indexOf(':') + 1))}`} className="rounded underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
                      <span className="font-medium text-gray-700">{item.objectLabel}</span><span className="text-gray-500"> · {item.reasonLabel}</span>
                    </Link>
                  ) : (
                    <span><span className="font-medium text-gray-700">{item.objectLabel}</span><span className="text-gray-500"> · {item.reasonLabel}</span></span>
                  )}
                  <span className="shrink-0 font-semibold tabular-nums text-gray-900">{item.count}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </details>
  )
}

export default function OverviewPage() {
  const { session, companyId, companyName, isAdmin, tenantRevision, completeTenantTransition, syncLive } = useOutletContext()
  const [overview, setOverview] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [runningNow, setRunningNow] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [lastUpdatedAt, setLastUpdatedAt] = useState('')
  const [pollingPauseReason, setPollingPauseReason] = useState(null)
  const [retryToken, setRetryToken] = useState(0)
  const requestRevision = useRef(0)
  const pollCount = useRef(0)
  const mutationControllers = useRef(new Set())
  const tenantKey = `${companyId ?? 'none'}:${tenantRevision}`
  const tenantKeyRef = useRef(tenantKey)
  tenantKeyRef.current = tenantKey

  const fetchFirstPage = useCallback(signal => getH2AOverview(session, companyId, { limit: 15, signal }), [companyId, session])

  const refreshFirstPage = useCallback(async signal => {
    const request = ++requestRevision.current
    const value = await fetchFirstPage(signal)
    if (!signal?.aborted && requestRevision.current === request && tenantKeyRef.current === tenantKey) {
      setOverview(current => mergeOverviewRefresh(current, value))
      setLastUpdatedAt(new Date().toISOString())
    }
    return value
  }, [fetchFirstPage, tenantKey])

  useEffect(() => {
    const controller = new AbortController()
    const request = ++requestRevision.current
    setOverview(null)
    setLoadError('')
    setActionError('')
    setNotice('')
    setLoading(true)
    setLastUpdatedAt('')
    setPollingPauseReason(null)
    pollCount.current = 0
    if (!companyId) {
      setLoading(false)
      setLoadError('Select a company to load the sync overview.')
      completeTenantTransition(tenantRevision)
      return () => controller.abort()
    }
    fetchFirstPage(controller.signal)
      .then(value => {
        if (requestRevision.current === request && tenantKeyRef.current === tenantKey) {
          setOverview(value)
          setLastUpdatedAt(new Date().toISOString())
        }
      })
      .catch(cause => {
        if (cause?.name !== 'AbortError' && requestRevision.current === request && tenantKeyRef.current === tenantKey) {
          setLoadError(cause.message)
        }
      })
      .finally(() => {
        if (requestRevision.current === request && tenantKeyRef.current === tenantKey) {
          setLoading(false)
          completeTenantTransition(tenantRevision)
        }
      })
    return () => controller.abort()
  }, [companyId, completeTenantTransition, fetchFirstPage, retryToken, tenantKey, tenantRevision])

  useEffect(() => () => {
    for (const controller of mutationControllers.current) controller.abort()
    mutationControllers.current.clear()
  }, [tenantKey])

  const activeStatus = overview?.summary?.activeRun?.status
  const activeId = overview?.summary?.activeRun?.id
  useEffect(() => {
    if (!ACTIVE_STATUSES.has(activeStatus) || pollCount.current >= MAX_ACTIVE_POLLS) return undefined
    const controller = new AbortController()
    const startedFor = tenantKey
    const timer = window.setTimeout(async () => {
      pollCount.current += 1
      try {
        const refreshed = await refreshFirstPage(controller.signal)
        if (pollCount.current >= MAX_ACTIVE_POLLS && ACTIVE_STATUSES.has(refreshed?.summary?.activeRun?.status)) {
          setPollingPauseReason('limit')
        }
      } catch (cause) {
        if (cause?.name !== 'AbortError' && tenantKeyRef.current === startedFor) {
          setPollingPauseReason('request_failed')
        }
      }
    }, POLL_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [activeId, activeStatus, refreshFirstPage, tenantKey, overview])

  const recentTotal = useMemo(() => presentRunTotals(overview?.summary?.recentRun)
    .reduce((sum, item) => sum + item.value, 0), [overview?.summary?.recentRun])

  async function runNow() {
    const controller = new AbortController()
    mutationControllers.current.add(controller)
    const startedFor = tenantKey
    setRunningNow(true)
    setActionError('')
    setNotice('')
    try {
      const result = await runH2ASync(session, companyId, 'live', { signal: controller.signal })
      if (tenantKeyRef.current !== startedFor) return
      setNotice(result?.status === 'already_running' ? 'A sync is already active for this company.' : 'Live sync queued.')
      pollCount.current = 0
      setPollingPauseReason(null)
      await refreshFirstPage(controller.signal)
    } catch (cause) {
      if (cause?.name !== 'AbortError' && tenantKeyRef.current === startedFor) setActionError(cause.message)
    } finally {
      mutationControllers.current.delete(controller)
      if (tenantKeyRef.current === startedFor) setRunningNow(false)
    }
  }

  const [retryingRefused, setRetryingRefused] = useState(false)
  async function retryRefused() {
    const controller = new AbortController()
    mutationControllers.current.add(controller)
    const startedFor = tenantKey
    setRetryingRefused(true)
    setActionError('')
    setNotice('')
    try {
      const result = await retryH2ARefusedActivities(session, companyId, { signal: controller.signal })
      if (tenantKeyRef.current !== startedFor) return
      setNotice(`${result?.queued ?? 0} refused ${result?.queued === 1 ? 'activity is' : 'activities are'} queued to send again. They go out within the hour; any Albi refuses again come back here with its reason.`)
    } catch (cause) {
      if (cause?.name !== 'AbortError' && tenantKeyRef.current === startedFor) setActionError(cause.message)
    } finally {
      mutationControllers.current.delete(controller)
      if (tenantKeyRef.current === startedFor) setRetryingRefused(false)
    }
  }

  async function refreshOverview() {
    const controller = new AbortController()
    mutationControllers.current.add(controller)
    const startedFor = tenantKey
    setRefreshing(true)
    setActionError('')
    try {
      await refreshFirstPage(controller.signal)
      if (tenantKeyRef.current !== startedFor) return
      pollCount.current = 0
      setPollingPauseReason(null)
    } catch (cause) {
      if (cause?.name !== 'AbortError' && tenantKeyRef.current === startedFor) {
        setActionError('The overview could not be refreshed. Try Refresh again.')
      }
    } finally {
      mutationControllers.current.delete(controller)
      if (tenantKeyRef.current === startedFor) setRefreshing(false)
    }
  }

  async function loadMore() {
    if (!overview?.nextCursor) return
    const controller = new AbortController()
    mutationControllers.current.add(controller)
    const startedFor = tenantKey
    const request = ++requestRevision.current
    setLoadingMore(true)
    setActionError('')
    try {
      const page = await getH2AOverview(session, companyId, { cursor: overview.nextCursor, limit: 15, signal: controller.signal })
      if (controller.signal.aborted || requestRevision.current !== request || tenantKeyRef.current !== startedFor) return
      setOverview(current => ({ ...current, summary: page.summary,
        runs: [...new Map([...current.runs, ...page.runs].map(run => [run.id, run])).values()],
        nextCursor: page.nextCursor }))
    } catch (cause) {
      if (cause?.name !== 'AbortError' && tenantKeyRef.current === startedFor) setActionError(cause.message)
    } finally {
      mutationControllers.current.delete(controller)
      if (tenantKeyRef.current === startedFor) setLoadingMore(false)
    }
  }

  if (loading) {
    return <div className="rounded-xl border border-gray-200 bg-white px-5 py-10 text-sm text-gray-600" role="status" aria-live="polite">Loading sync overview…</div>
  }

  if (loadError) {
    return (
      <section className="rounded-xl border border-red-200 bg-red-50 px-5 py-6" role="alert">
        <h2 className="font-semibold text-red-900">Overview could not be loaded</h2>
        <p className="mt-1 text-sm text-red-800">{loadError}</p>
        <button className={`${buttonSecondary} mt-4`} onClick={() => setRetryToken(value => value + 1)}>Try again</button>
      </section>
    )
  }

  const summary = overview?.summary ?? {}
  const activeRun = summary.activeRun
  const recentRun = summary.recentRun
  const lastSuccess = summary.lastSuccessfulRun
  // More than two days behind means the nightly sync has not caught up yet.
  const behind = Boolean(summary.syncedThrough) && Date.now() - Date.parse(summary.syncedThrough) > 2 * 86400000
  const completedSample = summary.completedSampleRun
  const newerSampleFailed = !syncLive && ['failed', 'partially_failed'].includes(summary.latestSampleRun?.status) &&
    summary.latestSampleRun.id !== completedSample?.id
  // A live company's history shows live runs only; its dry runs and samples belonged to setup.
  const runs = syncLive ? overview.runs.filter(run => run.mode !== 'dry_run') : overview.runs
  const runDisabled = runningNow || ACTIVE_STATUSES.has(activeRun?.status)
  const pollingPauseNotice = overviewPollingPauseNotice(pollingPauseReason)

  return (
    <div className="space-y-5">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-brand-600">{companyName || 'Selected company'}</p>
          <h2 className="mt-1 text-xl font-semibold tracking-tight text-gray-900">Operations overview</h2>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-gray-500">A safe, tenant-scoped view of recent sync health and outcomes.</p>
        </div>
        <div className="flex flex-col items-stretch gap-2 sm:items-end">
          <div className="flex flex-wrap gap-2 sm:justify-end">
            <button className={buttonSecondary} onClick={refreshOverview} disabled={refreshing} aria-busy={refreshing}>
              <span>Refresh</span>
            </button>
            {isAdmin && (
              <button className={buttonPrimary} onClick={runNow} disabled={runDisabled}>
                {runningNow ? 'Queueing…' : ACTIVE_STATUSES.has(activeRun?.status) ? 'Run active' : 'Run now'}
              </button>
            )}
          </div>
          <p className="text-xs text-gray-500">Last updated {dateTime(lastUpdatedAt)}</p>
          {!isAdmin && <p className="max-w-xs text-xs leading-5 text-gray-600">Run now is admin-only. Your operational view is read-only.</p>}
        </div>
      </header>

      <div className="min-h-5 text-sm" aria-live="polite">
        {notice && <p className="text-green-800" role="status">{notice}</p>}
        {actionError && <p className="text-red-700" role="alert">{actionError}</p>}
      </div>

      {pollingPauseNotice && ACTIVE_STATUSES.has(activeRun?.status) && (
        <p className={`rounded-lg border px-3 py-2 text-sm ${pollingPauseNotice.kind === 'error' ? 'border-red-200 bg-red-50 text-red-900' : 'border-brand-200 bg-brand-50 text-brand-900'}`}
          role={pollingPauseNotice.kind === 'error' ? 'alert' : 'status'}>
          <strong>Polling paused.</strong> {pollingPauseNotice.message}
        </p>
      )}

      {activeRun && (
        <section className="flex flex-col gap-3 border-l-4 border-brand-500 bg-brand-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between" aria-labelledby="h2a-active-run">
          <div>
            <h3 id="h2a-active-run" className="text-sm font-semibold text-brand-950">Active sync · {words(activeRun.status)}</h3>
            <p className="mt-0.5 text-xs text-brand-800">{activeRun.sampleLimitPerType ? 'Sample dry run' : activeRun.mode === 'dry_run' ? 'Full dry run' : `${words(activeRun.mode)} mode`}, started {dateTime(activeRun.started_at || activeRun.created_at)}. Status refresh is bounded to one minute.</p>
          </div>
          <StatusBadge status={activeRun.status} />
        </section>
      )}

      {newerSampleFailed && (
        <section className="rounded-lg border border-red-200 bg-red-50 px-4 py-3" role="status">
          <h3 className="text-sm font-semibold text-red-900">Newer sample failed</h3>
          <p className="mt-1 text-xs leading-5 text-red-800">{completedSample
            ? 'The prior completed sample remains available for review. Check the failed attempt in run history, then retry the sample in Settings.'
            : 'No sample has completed yet. Check the failed attempt in run history, then retry the sample in Settings.'}</p>
          <div className="mt-2 flex flex-wrap gap-3">
            {isAdmin && completedSample?.status === 'completed' && completedSample?.reviewCaptureVersion === 1 && (
              <Link to="/hubspot-to-albi/sample-review" className="text-xs font-semibold text-brand-700 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">Review underlying records</Link>
            )}
            <Link to="/hubspot-to-albi/settings" className="text-xs font-semibold text-brand-700 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">Open Settings</Link>
          </div>
        </section>
      )}

      {syncLive && (summary.refusedActivityCount ?? 0) > 0 && (
        <section className="rounded-xl border border-amber-300 bg-amber-50 px-5 py-4" aria-label="Activities Albi refused">
          <p className="text-sm font-semibold text-amber-950">Albi refused {summary.refusedActivityCount} {summary.refusedActivityCount === 1 ? 'activity' : 'activities'}</p>
          <p className="mt-1 text-xs text-amber-900">These are set aside so the rest keep syncing. Albi said:</p>
          <ul className="mt-1 list-disc pl-5 text-xs text-amber-900">
            {(summary.refusedActivityReasons ?? []).map(row => <li key={row.reason}>{row.reason} ({row.count})</li>)}
          </ul>
          <p className="mt-2 text-xs text-amber-900">Fix the cause first (for a missing activity type, choose a new one in Settings), then send them again.</p>
          {isAdmin && <button type="button" onClick={retryRefused} disabled={retryingRefused} className={`${buttonSecondary} mt-2`}>
            {retryingRefused ? 'Queueing…' : 'Retry refused activities'}</button>}
        </section>
      )}

      <section aria-labelledby="h2a-health-title">
        <h3 id="h2a-health-title" className="sr-only">Sync health</h3>
        <dl className="grid gap-px overflow-hidden rounded-xl border border-gray-200 bg-gray-200 sm:grid-cols-2 lg:grid-cols-4">
          {(syncLive ? [
            ['Activities synced through', summary.syncedThrough ? dateOnly(summary.syncedThrough) : 'Not yet',
              behind ? `Behind${summary.syncedThroughType ? ` on ${ACTIVITY_TYPE_LABELS[summary.syncedThroughType] ?? summary.syncedThroughType}` : ''}: the nightly sync catches up on its own`
                : 'HubSpot activities up to this date are in Albi or waiting below', behind],
            ['Last nightly sync', summary.lastNightlyRun ? dateTime(summary.lastNightlyRun.finished_at || summary.lastNightlyRun.started_at || summary.lastNightlyRun.created_at) : 'Not yet',
              summary.lastNightlyRun ? runStatusLabel(summary.lastNightlyRun) : 'Runs every night after 2 AM Pacific'],
            ['To resolve', summary.unresolvedConflictCount ?? 0,
              summary.waitingActivityCount > 0 ? `${summary.waitingActivityCount} activities are sent once these are resolved` : 'Nothing is waiting on you', false, true],
            ['Recent status', recentRun ? runStatusLabel(recentRun) : 'No runs yet', lastSuccess ? `Last finished ${dateTime(lastSuccess.finished_at)}` : null],
          ] : [
            ['Recent status', recentRun ? words(recentRun.status) : 'No runs yet'],
            ['Last successful sync', lastSuccess ? dateTime(lastSuccess.finished_at) : 'Not yet'],
            ['Open conflicts', summary.unresolvedConflictCount ?? 0,
              summary.waitingActivityCount > 0 ? `${summary.waitingActivityCount} activities waiting on these` : null],
            ['Recent processed / proposed', recentRun ? recentTotal : 0],
          ]).map(([label, value, note, warn, resolve]) => (
            <div key={label} className={`px-4 py-4 ${warn ? 'bg-amber-50' : 'bg-white'}`}>
              <dt className="text-xs font-medium text-gray-500">{label}</dt>
              <dd className={`mt-1 text-lg font-semibold ${warn ? 'text-amber-900' : 'text-gray-900'}`}>{value}</dd>
              {note && <dd className={`mt-0.5 text-xs ${warn ? 'text-amber-800' : 'text-gray-500'}`}>{note}</dd>}
              {resolve && (summary.unresolvedConflictCount ?? 0) > 0 && <dd className="mt-2">
                <Link to="/hubspot-to-albi/conflicts" className="inline-flex rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">Resolve now</Link></dd>}
            </div>
          ))}
        </dl>
      </section>

      <section className="overflow-hidden rounded-xl border border-gray-200 bg-white" aria-labelledby="h2a-runs-title">
        <div className="border-b border-gray-200 px-5 py-4 sm:px-6">
          <h3 id="h2a-runs-title" className="font-semibold text-gray-900">Recent runs</h3>
          <p className="mt-1 text-xs text-gray-500">{syncLive ? 'Newest first. A sync runs every night after 2 AM Pacific.' : 'Newest first. Dry runs describe what would happen; live runs show recorded outcomes.'}</p>
        </div>
        {runs.length === 0 ? (
          <div className="px-5 py-8 sm:px-6">
            <p className="text-sm font-medium text-gray-900">No sync runs yet</p>
            <p className="mt-1 text-sm text-gray-500">Finish activation in Settings, then queue a dry or live run.</p>
            <Link className="mt-4 inline-flex text-sm font-semibold text-brand-700 hover:text-brand-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" to="/hubspot-to-albi/settings">Open Settings</Link>
          </div>
        ) : (
          <ol className="divide-y divide-gray-100">
            {runs.map(item => (
              <li key={item.id} className="px-5 py-4 sm:px-6">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusBadge status={item.status} run={item} />
                      <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">{item.sampleLimitPerType ? 'Sample dry run' : item.mode === 'dry_run' ? 'Full dry run' : 'Live'} · {words(item.trigger)}</span>
                    </div>
                    <p className="mt-2 text-sm font-medium text-gray-900">{dateTime(item.started_at || item.created_at)}</p>
                    <div className="mt-2"><RunTotals run={item} /></div>
                    <ReviewBreakdown run={item} canReview={isAdmin && item.id === completedSample?.id && item.status === 'completed' && item.reviewCaptureVersion === 1} />
                    {item.mode === 'dry_run' && item.sampleLimitPerType === 10 && item.status === 'completed' && (
                      item.reviewCaptureVersion === 1
                        ? isAdmin && item.id === completedSample?.id && (
                          <Link to="/hubspot-to-albi/sample-review" className="mt-2 inline-flex text-xs font-semibold text-brand-700 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">Review underlying records</Link>
                        )
                        : <p className="mt-2 text-xs leading-5 text-gray-500">Run a new sample to create detailed review data. This historical sample has aggregate totals only.</p>
                    )}
                    {item.errorCategory && <p className="mt-2 text-xs font-medium text-red-700">{item.errorCategory}{item.errorCall && <span className="font-normal text-red-600"> · {item.errorCall}</span>}</p>}
                  </div>
                  <p className="text-xs text-gray-500">{item.finished_at ? `Finished ${dateTime(item.finished_at)}` : 'Not finished'}</p>
                </div>
              </li>
            ))}
          </ol>
        )}
        {overview.nextCursor && (
          <div className="border-t border-gray-100 px-5 py-4 sm:px-6">
            <button className={buttonSecondary} onClick={loadMore} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load more'}</button>
          </div>
        )}
      </section>
    </div>
  )
}
