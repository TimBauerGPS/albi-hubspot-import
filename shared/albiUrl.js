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
