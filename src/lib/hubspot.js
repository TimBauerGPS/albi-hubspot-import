/**
 * Client-side helpers that call our Netlify serverless functions.
 * The HubSpot API key is NEVER sent from the browser — only the Supabase JWT is sent.
 * All functions include the Authorization header so Netlify can validate the user.
 */

import { withoutAlbiUrlOnConflict } from '../../shared/albiUrl.js'

const BASE = '/.netlify/functions'

async function call(path, body, session) {
  const res = await fetch(`${BASE}/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || `Request failed: ${res.status}`)
  return data
}

export async function runConfigCheck(session) {
  return call('hs-config-check', {}, session)
}

export async function searchDeal(projectId, session) {
  return call('hs-deal-search', { projectId }, session)
}

export async function createDeal(properties, associations, session) {
  return withoutAlbiUrlOnConflict(properties, props => call('hs-deal-create', { properties: props, associations }, session))
}

export async function updateDeal(dealId, properties, session) {
  return withoutAlbiUrlOnConflict(properties, props => call('hs-deal-update', { dealId, properties: props }, session))
}

export async function associateDeal(dealId, objectType, objectId, session) {
  return call('hs-associate', { dealId, objectType, objectId }, session)
}

export async function syncDealReferrerAssociations(dealId, contactId, companyId, session) {
  return call('hs-sync-referrer-associations', { dealId, contactId, companyId }, session)
}

// Search by email, or by first+last name split from the Referrer field.
// Returns { contactId, companyId } — the contact's associated HubSpot company
// is included so Import.jsx can associate both with the deal in one pass.
export async function searchContact(email, firstName, lastName, session) {
  return call('hs-contact-search', { email, firstName, lastName }, session)
}

export async function searchCompany(name, session) {
  return call('hs-company-search', { name }, session)
}

export async function createCompany(name, session) {
  return call('hs-company-create', { name }, session)
}

// One step of filling albi_url on existing deals. Pass the previous step's `after`.
export async function backfillAlbiUrls(after, session) {
  return call('hs-albi-url-backfill', { after: after || null }, session)
}

export async function fetchPipelinesAndOwners(session) {
  return call('hs-meta', {}, session)
}

/**
 * Attempt to automatically create required deal properties in HubSpot.
 * Returns { created, alreadyExisted, failed } or throws with error.error === 'missing_scope'.
 */
export async function createRequiredProperties(session) {
  const res = await fetch(`/.netlify/functions/hs-property-create`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({}),
  })
  const data = await res.json()
  if (res.status === 403 && data.error === 'missing_scope') {
    // Return the instructions rather than throwing — caller handles this case
    return { missingScope: true, message: data.message, manualInstructions: data.manualInstructions }
  }
  if (!res.ok) throw new Error(data.error || `Request failed: ${res.status}`)
  return data
}

/**
 * Triggers a full HubSpot sync (contacts → companies → deals) and writes
 * hs_user_config.updated_at when complete — the caller polls for that change.
 *
 * Always calls hs-sync-background, which works in both environments:
 *
 * Production: Netlify returns 202 immediately; handler runs in the background
 * for up to 15 minutes, then writes updated_at to signal completion.
 *
 * Local dev (netlify functions:serve): the current CLI executes the handler
 * synchronously (await invoke), then returns 202. updated_at is already set
 * by the time the 202 arrives, so the first poll tick detects completion.
 * Background functions also get a 900-second timeout locally (vs 30s for
 * regular functions), so large accounts don't hit the timeout.
 */
export async function syncHubspotData(session) {
  const res = await fetch(`/.netlify/functions/hs-sync-background`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({}),  // no type = sync all three in sequence
  })
  // Background functions always return 202 — any non-2xx means a network/config error
  if (!res.ok && res.status !== 202) {
    throw new Error(`Sync request failed: ${res.status}`)
  }
  return { background: true }
}

// The Albi-to-HubSpot deal import read from Mother Brain.
export async function queueMotherBrainImport(session) {
  const res = await fetch(`/.netlify/functions/mother-brain-import-background`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
    body: '{}',
  })
  if (!res.ok && res.status !== 202) {
    const data = await res.json().catch(() => ({}))
    throw new Error(data.error || `Mother Brain import request failed: ${res.status}`)
  }
  return { background: true }
}

export async function queueGoogleSheetImport(sheetUrl, session) {
  const res = await fetch(`/.netlify/functions/google-sheet-import-background`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify({ sheetUrl }),
  })

  if (!res.ok && res.status !== 202) {
    const data = await res.json().catch(() => ({}))
    throw new Error(data.error || `Google Sheet import request failed: ${res.status}`)
  }

  return { background: true }
}
