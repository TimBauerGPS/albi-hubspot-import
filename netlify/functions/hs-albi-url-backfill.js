/**
 * POST /.netlify/functions/hs-albi-url-backfill
 *
 * Fills albi_url on existing HubSpot deals from the Albi links saved by past
 * imports. Body: { after?: string } — the cursor from the previous call.
 * Returns { after, done, scanned, updated, noLink, failed, remaining }.
 * The page calls again with `after` until `done`.
 */

import { getHubspotKey, jsonResponse, hsGet, hsPost } from './_getHubspotKey.js'
import { runAlbiUrlBackfill } from './_albiUrlBackfill.js'
import { albiUrlFor, ALBI_URL_PROPERTY } from '../../shared/albiUrl.js'

async function makeLinkLookup(supabase, userId) {
  const { data: member } = await supabase
    .from('company_members')
    .select('company_id')
    .eq('user_id', userId)
    .maybeSingle()
  const companyId = member?.company_id || null

  return async projectIds => {
    let query = supabase
      .from('hs_deals')
      .select('job_id, project_url')
      .in('job_id', projectIds)
      .not('project_url', 'is', null)
    // Imports run as whoever owns the HubSpot key, so a teammate's links are
    // found through the company, not only the caller's own rows.
    query = companyId
      ? query.or(`company_id.eq.${companyId},user_id.eq.${userId}`)
      : query.eq('user_id', userId)

    const { data, error } = await query
    if (error) throw new Error('Could not read saved Albi links: ' + error.message)

    const links = new Map()
    for (const row of data || []) {
      if (!links.has(row.job_id) && albiUrlFor(row.project_url)) links.set(row.job_id, row.project_url)
    }
    return links
  }
}

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return jsonResponse(405, { error: 'Method not allowed' })

  let user, config, supabase
  try {
    ;({ user, config, supabase } = await getHubspotKey(event.headers.authorization))
  } catch (err) {
    return jsonResponse(401, { error: err.message })
  }

  let body = {}
  try {
    body = JSON.parse(event.body || '{}')
  } catch {
    return jsonResponse(400, { error: 'Invalid request body.' })
  }
  const after = body.after ? String(body.after) : null
  if (after && !/^\d+$/.test(after)) return jsonResponse(400, { error: 'Invalid cursor.' })

  const apiKey = config.hubspot_api_key

  if (!after) {
    try {
      await hsGet(`/crm/v3/properties/deals/${ALBI_URL_PROPERTY}`, apiKey)
    } catch (err) {
      if (/HubSpot 404/.test(err.message)) {
        return jsonResponse(400, { error: 'This HubSpot account has no albi_url deal property. Create it as a URL property first.' })
      }
      return jsonResponse(502, { error: 'Could not check the albi_url property: ' + err.message })
    }
  }

  try {
    const result = await runAlbiUrlBackfill({
      hsPost: (path, payload) => hsPost(path, payload, apiKey),
      lookupLinks: await makeLinkLookup(supabase, user.id),
      after,
      budgetMs: 6000,
    })
    return jsonResponse(200, result)
  } catch (err) {
    return jsonResponse(502, { error: err.message, after })
  }
}
