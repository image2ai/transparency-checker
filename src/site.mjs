// Used by build.mjs only. True for an address like https://name.example/ and nothing else.
export function isSite(text) {
  let host;
  try {
    host = new URL(text).hostname;
  } catch {
    return false;
  }
  const labels = host.split('.');
  return text === `https://${host}/` // so no port, path, query, user name or capital letters
    && labels.length >= 2
    && host.length <= 253
    && labels.every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && /^[a-z]{2,}$/.test(labels.at(-1));
}
