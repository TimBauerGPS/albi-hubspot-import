// One-time fill of the albi_url deal property on deals that already exist.
//
// Walks HubSpot deals that have a project_id but no albi_url, in hs_object_id
// order, 100 at a time. Each page's links come from past imports (hs_deals
// .project_url), so this spends no Albi or Mother Brain requests. Deals are
// written with HubSpot's batch update (100 per request).
//
// A call works until its time budget is spent and returns a cursor (the last
// deal id seen); the page calls again with it until done. Deals without a
// known link are skipped and counted, never retried in the same pass.

import { albiUrlFor, ALBI_URL_PROPERTY } from '../../shared/albiUrl.js'

export const BACKFILL_PAGE_SIZE = 100

function searchBody(after) {
  const filters = [
    { propertyName: 'project_id', operator: 'HAS_PROPERTY' },
    { propertyName: ALBI_URL_PROPERTY, operator: 'NOT_HAS_PROPERTY' },
  ]
  if (after) filters.push({ propertyName: 'hs_object_id', operator: 'GT', value: String(after) })
  return {
    filterGroups: [{ filters }],
    sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }],
    properties: ['project_id'],
    limit: BACKFILL_PAGE_SIZE,
  }
}

function isRateLimited(err) {
  return /HubSpot 429/.test(err?.message || '')
}

async function withRateLimitRetry(fn, sleep, attempts = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (!isRateLimited(err) || attempt >= attempts) throw err
      await sleep(1000 * 2 ** (attempt - 1))
    }
  }
}

/**
 * @param {object} deps
 * @param {(path: string, body: object) => Promise<any>} deps.hsPost  HubSpot POST, throws "HubSpot <status>: ..." on failure
 * @param {(projectIds: string[]) => Promise<Map<string,string>>} deps.lookupLinks  project_id → Albi link
 * @param {string|null} [deps.after]  cursor from the previous call
 * @param {number} [deps.budgetMs]  stop starting new pages after this long
 */
export async function runAlbiUrlBackfill({
  hsPost,
  lookupLinks,
  after = null,
  budgetMs = 7000,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const startedAt = now()
  let cursor = after || null
  let scanned = 0
  let updated = 0
  let noLink = 0
  let failed = 0
  let remaining = null
  let done = false

  while (now() - startedAt < budgetMs) {
    const page = await withRateLimitRetry(() => hsPost('/crm/v3/objects/deals/search', searchBody(cursor)), sleep)
    const deals = page?.results || []
    // `total` counts the deals still to look at from this cursor on, this page included.
    if (typeof page?.total === 'number') remaining = page.total

    if (deals.length === 0) {
      done = true
      remaining = 0
      break
    }

    scanned += deals.length
    cursor = deals[deals.length - 1].id

    const projectIds = [...new Set(deals.map(d => d.properties?.project_id).filter(Boolean))]
    const links = projectIds.length > 0 ? await lookupLinks(projectIds) : new Map()

    const inputs = []
    for (const deal of deals) {
      const url = albiUrlFor(links.get(deal.properties?.project_id))
      if (url) inputs.push({ id: deal.id, properties: { [ALBI_URL_PROPERTY]: url } })
      else noLink++
    }

    if (inputs.length > 0) {
      const result = await withRateLimitRetry(() => hsPost('/crm/v3/objects/deals/batch/update', { inputs }), sleep)
      const written = Array.isArray(result?.results) ? result.results.length : inputs.length
      updated += written
      failed += inputs.length - written
    }

    if (remaining !== null) remaining = Math.max(0, remaining - deals.length)
    if (deals.length < BACKFILL_PAGE_SIZE || !page?.paging?.next) {
      done = true
      remaining = 0
      break
    }
  }

  return { after: cursor, done, scanned, updated, noLink, failed, remaining }
}
