import { useEffect, useRef, useState } from 'react'
import { backfillAlbiUrls } from '../lib/hubspot'

const EMPTY = { scanned: 0, updated: 0, noLink: 0, sharedLink: 0, failed: 0 }

// Fills albi_url on deals that existed before the import started sending it.
// New and updated deals get the link from the import itself.
export default function AlbiUrlBackfillCard({ session }) {
  const [state, setState] = useState('idle') // idle | running | stopping | done | error
  const [totals, setTotals] = useState(EMPTY)
  const [remaining, setRemaining] = useState(null)
  const [error, setError] = useState(null)
  const stopRef = useRef(false)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false; stopRef.current = true }, [])

  async function run() {
    stopRef.current = false
    setState('running')
    setError(null)
    setTotals(EMPTY)
    setRemaining(null)

    let after = null
    const sum = { ...EMPTY }
    try {
      for (;;) {
        const step = await backfillAlbiUrls(after, session)
        sum.scanned += step.scanned
        sum.updated += step.updated
        sum.noLink += step.noLink
        sum.failed += step.failed
        sum.sharedLink += step.sharedLink || 0
        after = step.after
        if (!mounted.current) return
        setTotals({ ...sum })
        setRemaining(step.remaining)
        if (step.done) { setState('done'); return }
        if (stopRef.current) { setState('idle'); return }
      }
    } catch (err) {
      if (!mounted.current) return
      setError(err.message)
      setState('error')
    }
  }

  function stop() {
    stopRef.current = true
    setState('stopping')
  }

  const busy = state === 'running' || state === 'stopping'

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="font-semibold text-gray-900">Fill Albi links on existing deals</h3>
          <p className="text-sm text-gray-500 mt-0.5">
            Sets <code className="font-mono text-xs">albi_url</code> on HubSpot deals that don't have it yet,
            using the project links saved by past imports. New deals get the link when they're imported.
          </p>
        </div>
        {busy ? (
          <button
            onClick={stop}
            disabled={state === 'stopping'}
            className="shrink-0 px-4 py-2 border border-gray-300 text-gray-700 text-sm font-medium rounded-lg hover:bg-gray-50 disabled:opacity-50 transition-colors"
          >
            {state === 'stopping' ? 'Stopping…' : 'Stop'}
          </button>
        ) : (
          <button
            onClick={run}
            className="shrink-0 px-4 py-2 bg-brand-600 text-white text-sm font-medium rounded-lg hover:bg-brand-700 transition-colors"
          >
            {state === 'done' ? 'Run again' : 'Fill links'}
          </button>
        )}
      </div>

      {(busy || state === 'done' || totals.scanned > 0) && (
        <div className="mt-4 text-sm text-gray-700 space-y-1">
          {busy && (
            <p className="flex items-center gap-2 text-gray-500">
              <span className="animate-spin rounded-full h-3 w-3 border-b-2 border-brand-600" />
              Working{remaining ? ` — about ${remaining.toLocaleString()} deals left to check` : '…'}
            </p>
          )}
          {state === 'done' && <p className="font-medium text-green-700">Done.</p>}
          <p>
            {totals.updated.toLocaleString()} deals linked
            {' · '}{totals.scanned.toLocaleString()} checked
            {totals.noLink > 0 && <> · {totals.noLink.toLocaleString()} without a saved Albi link</>}
            {totals.sharedLink > 0 && <> · {totals.sharedLink.toLocaleString()} share a link with another deal</>}
            {totals.failed > 0 && <span className="text-red-600"> · {totals.failed.toLocaleString()} HubSpot refused</span>}
          </p>
          {state === 'done' && totals.noLink > 0 && (
            <p className="text-xs text-gray-500">
              Deals without a saved link are usually older jobs that are no longer in the Albi data.
              If any come back in a later import, run this again to fill them.
            </p>
          )}
        </div>
      )}

      {error && (
        <p className="mt-3 text-xs text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1">{error}</p>
      )}
    </div>
  )
}
