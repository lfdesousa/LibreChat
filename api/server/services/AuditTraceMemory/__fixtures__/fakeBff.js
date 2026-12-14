/**
 * In-memory stand-in for the BFF `/memory/*` proxy, for the B3 tests (v2, ADDENDUM-1).
 * Its contract is the one MEASURED on the memory server:
 *  - a list item carries no content; a per-item GET returns {content, metadata};
 *  - PUT replaces the whole content; POST on an existing key replaces the whole content;
 *  - the per-item semantic routes are `/semantic/{collection}/{document_id}` and each
 *    segment matches `[^/]+`: an id that contains '/' CANNOT be addressed, so GET, PUT
 *    and DELETE answer 404 even when the item is stored (gate r1, B1). POST takes the
 *    id in the body and stores it.
 */
const { SovereignMemoryError } = require('../errors');

function createFakeBff(seed = {}) {
  const store = { procedural: new Map(), semantic: new Map() };
  for (const layer of Object.keys(store)) {
    for (const [ref, doc] of Object.entries(seed[layer] || {})) {
      store[layer].set(ref, { tier: 'private', title: null, ...doc });
    }
  }
  const calls = [];
  const getFailures = new Map();
  const list = (layer) => ({
    items: [...store[layer].entries()].map(([key, doc]) => ({
      key,
      title: doc.title,
      tier: doc.tier,
      modified_at_ms: 1,
    })),
  });
  /** `true` iff the server router can address this per-item path. */
  const addressable = (layer, ref) => {
    if (layer !== 'semantic') {
      return true;
    }
    const separator = ref.indexOf('/');
    return separator > 0 && !ref.slice(separator + 1).includes('/') && separator < ref.length - 1;
  };
  async function handler({ method, path, body }) {
    calls.push({ method, path });
    if (method === 'GET' && getFailures.has(path)) {
      throw new SovereignMemoryError('upstream unavailable', getFailures.get(path));
    }
    if (method === 'GET' && (path === 'episodic' || path === 'conversational')) {
      return { items: [] };
    }
    if (method === 'GET' && (path === 'procedural' || path === 'semantic')) {
      return list(path);
    }
    if (method === 'POST' && (path === 'procedural' || path === 'semantic')) {
      const ref = path === 'procedural' ? body.filename : `${body.collection}/${body.document_id}`;
      const content = path === 'procedural' ? body.content : body.text;
      store[path].set(ref, {
        tier: 'private',
        title: null,
        ...(store[path].get(ref) || {}),
        content,
      });
      return {};
    }
    const separator = path.indexOf('/');
    const layer = path.slice(0, separator);
    const ref = path.slice(separator + 1);
    const doc = store[layer] && addressable(layer, ref) ? store[layer].get(ref) : undefined;
    if (doc == null) {
      throw new SovereignMemoryError('not found', 404);
    }
    if (method === 'GET') {
      return { content: doc.content, metadata: { tier: doc.tier }, manifest: null };
    }
    if (method === 'PUT') {
      doc.content = layer === 'procedural' ? body.content : body.text;
      return {};
    }
    if (method === 'DELETE') {
      store[layer].delete(ref);
      return {};
    }
    throw new Error(`fake BFF: unhandled ${method} ${path}`);
  }
  return {
    handler,
    calls,
    forwarded: (method) => calls.filter((call) => call.method === method),
    contentOf: (layer, ref) => (store[layer].get(ref) || {}).content,
    has: (layer, ref) => store[layer].has(ref),
    /** The next GETs of `path` answer `status` (an upstream failure, not a 404). */
    failGet: (path, status) => getFailures.set(path, status),
  };
}

const SKILL = 'SKILL-pr-descriptions.md';
const SKILL_BODY =
  '# SKILL: PR descriptions\n\n## When to use\nBefore opening a pull request.\n\n## Rules\n1. Verification first.\n2. No attribution lines.\n';
const UNTITLED = 'SKILL-untitled-notes.md';
const UNTITLED_BODY = '# Notes\n\nA private skill stored without a manifest title.\n';
const FACT = 'librechat_personalization/timezone';
const FACT_BODY = 'The user works in the Europe/Zurich timezone and prefers 24 h times.';
const CHUNK = 'decisions/private-note-chunk-0';
const CHUNK_BODY = 'Chunk 0 of an indexed private document: front matter and first section.';
/** A semantic id that contains '/', outside the personalization pool. */
const SLASH = 'decisions/notes/2026-12-14';
const SLASH_BODY = 'A private note whose document id contains a slash.';
/** Collections that only LOOK like the pool: prefix, suffix digit, other case. */
const LOOKALIKES = [
  'librechat_personalization_old/x',
  'librechat_personalization2/x',
  'LibreChat_Personalization/x',
];
const LOOKALIKE_BODY = 'A note in a collection that is not the personalization pool.';

const seed = () => ({
  procedural: {
    [SKILL]: { title: 'PR descriptions', content: SKILL_BODY },
    [UNTITLED]: { title: null, content: UNTITLED_BODY },
  },
  semantic: {
    [FACT]: { title: 'timezone', content: FACT_BODY },
    [CHUNK]: { title: 'Private note', content: CHUNK_BODY },
    [SLASH]: { title: 'Slash note', content: SLASH_BODY },
    ...Object.fromEntries(
      LOOKALIKES.map((ref) => [ref, { title: 'Look-alike', content: LOOKALIKE_BODY }]),
    ),
  },
});

/** [label, layer, native ref, stored body] */
const CASES = [
  ['a titled private skill', 'procedural', SKILL, SKILL_BODY],
  [
    'an untitled private skill (the value falls back to the key)',
    'procedural',
    UNTITLED,
    UNTITLED_BODY,
  ],
  ['a personalization fact', 'semantic', FACT, FACT_BODY],
  ['a private chunk of an indexed document', 'semantic', CHUNK, CHUNK_BODY],
];

module.exports = {
  createFakeBff,
  seed,
  CASES,
  SKILL,
  SKILL_BODY,
  FACT,
  FACT_BODY,
  CHUNK,
  CHUNK_BODY,
  SLASH,
  SLASH_BODY,
  LOOKALIKES,
  LOOKALIKE_BODY,
};
