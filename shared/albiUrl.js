// The HubSpot deal property that holds the link to the Albi project.
export const ALBI_URL_PROPERTY = 'albi_url'

// Returns the project link as a URL HubSpot accepts, or '' when there is none.
// A URL property rejects a blank or malformed value, and that would fail the
// whole deal create or update, so anything that is not http(s) is dropped.
export function albiUrlFor(link) {
  const raw = String(link || '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
  } catch {
    return ''
  }
}

// Adds albi_url to deal properties when the account has the property and the
// row has a usable link. Returns the same object.
export function addAlbiUrl(properties, link, accountHasProperty) {
  if (!accountHasProperty) return properties
  const url = albiUrlFor(link)
  if (url) properties[ALBI_URL_PROPERTY] = url
  return properties
}

// HubSpot refuses albi_url when the property requires unique values and the
// link is already on another deal (one Albi project can cover several jobs).
export function isAlbiUrlConflict(err) {
  const message = String(err?.message || err || '')
  return message.includes(ALBI_URL_PROPERTY) && /CONFLICTING_UNIQUE_VALUE|must be unique|already has that value/i.test(message)
}

// Links named in a HubSpot unique-value refusal, so only those are dropped.
export function conflictingAlbiUrls(err) {
  const message = String(err?.message || err || '').replace(/\\+"/g, '"')
  const urls = new Set()
  for (const match of message.matchAll(/"propertyValue"\s*:\s*"([^"]+)"/g)) urls.add(match[1])
  for (const match of message.matchAll(/value "(https?:\/\/[^"]+)"/g)) urls.add(match[1])
  return [...urls]
}

// Runs a HubSpot write; if albi_url is refused as a repeated link, writes
// again without it so the deal itself is never lost over its link.
export async function withoutAlbiUrlOnConflict(properties, write) {
  try {
    return await write(properties)
  } catch (err) {
    if (!properties?.[ALBI_URL_PROPERTY] || !isAlbiUrlConflict(err)) throw err
    const { [ALBI_URL_PROPERTY]: _dropped, ...rest } = properties
    return write(rest)
  }
}
