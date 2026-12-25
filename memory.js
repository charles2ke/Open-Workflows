// Memory management for workflows: values a workflow remembers between runs,
// saved by Memory steps and managed in the Memory tab. Entries are kept newest
// first; when there are more than MAX_ENTRIES, the least recently updated are
// removed. Loaded by the page as a classic script (exposed as
// `WorkflowMemory`) and by Node tests via require.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WorkflowMemory = api;
})(typeof self !== 'undefined' ? self : this, () => {
  const MAX_ENTRIES = 50;
  const MAX_KEY_LENGTH = 40;
  const MAX_VALUE_LENGTH = 1000;
  const list = value => (Array.isArray(value) ? value : []);
  const isObject = value => Boolean(value) && typeof value === 'object';

  // Keys are trimmed, use single spaces and are matched without regard to case.
  const normalizeKey = value => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_KEY_LENGTH).trim();
  const sameKey = (a, b) => normalizeKey(a).toLowerCase() === normalizeKey(b).toLowerCase();
  const entryOf = (key, value, at) => ({ key: normalizeKey(key), value: String(value ?? '').slice(0, MAX_VALUE_LENGTH), at: String(at ?? '') });

  // Drops entries the page cannot show and repeated keys, so a damaged save
  // does not stop the studio from loading.
  function cleanMemory(entries) {
    const seen = new Set();
    const cleaned = [];
    for (const entry of list(entries)) {
      if (!isObject(entry)) continue;
      const clean = entryOf(entry.key, entry.value, entry.at);
      const lower = clean.key.toLowerCase();
      if (!clean.key || seen.has(lower)) continue;
      seen.add(lower);
      cleaned.push(clean);
    }
    return cleaned.slice(0, MAX_ENTRIES);
  }

  const recall = (entries, key) => (normalizeKey(key) ? list(entries).find(entry => isObject(entry) && sameKey(entry.key, key)) : undefined);

  // Returns new entries with `value` saved under `key`, replacing any earlier
  // value for that key. The given entries are not changed.
  function remember(entries, key, value, { at = new Date().toISOString() } = {}) {
    if (!normalizeKey(key)) throw new Error('A memory key is required');
    const others = list(entries).filter(entry => isObject(entry) && !sameKey(entry.key, key));
    return [entryOf(key, value, at), ...others].slice(0, MAX_ENTRIES);
  }

  const forget = (entries, key) => list(entries).filter(entry => isObject(entry) && !sameKey(entry.key, key));

  return { MAX_ENTRIES, MAX_KEY_LENGTH, MAX_VALUE_LENGTH, normalizeKey, cleanMemory, recall, remember, forget };
});
