/**
 * Message search on the sovereign backend (F32b r4, AV1).
 *
 * The sovereign conversations API has no search endpoint, and the Mongo/Meili pair the route used
 * (`searchMessages`, `getConvosQueried`) does not exist once Mongo is gone. This module serves the
 * same two method names through the chokepoint with what the store does support: list the caller's
 * conversations, read each one's messages, match the text locally. Every call is a GET with the
 * caller's own token, so ownership is enforced by the store, never by a filter built here.
 *
 * Bounded by design (never an unbounded scan): at most `AUDITTRACE_SEARCH_MAX_CONVERSATIONS`
 * conversations (default 200, newest first) and `MAX_HITS` hits. A result cut by either bound is
 * logged, not silently presented as complete.
 */

const { logger } = require('@librechat/data-schemas');
const { callConsoleConversationsProxy } = require('./client');
const { apiToConvo, apiToMessage } = require('./mapping');
const { SovereignMemoryError } = require('../AuditTraceMemory/errors');

const LIST_PAGE_SIZE = 100;
const DEFAULT_MAX_CONVERSATIONS = 200;
const MAX_HITS = 50;

/** AUDITTRACE_SEARCH_MAX_CONVERSATIONS as an integer > 0; anything else falls back to the default. */
function resolveMaxConversations() {
  const parsed = Number(process.env.AUDITTRACE_SEARCH_MAX_CONVERSATIONS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONVERSATIONS;
}

/**
 * The caller's newest conversations, at most `limit`.
 * @returns {Promise<{conversations: Record<string, unknown>[], truncated: boolean}>}
 */
async function listConversations(token, limit) {
  const conversations = [];
  let cursor;
  for (;;) {
    const query = { limit: String(Math.min(LIST_PAGE_SIZE, limit - conversations.length)) };
    if (cursor) {
      query.cursor = cursor;
    }
    const resp = await callConsoleConversationsProxy({ method: 'GET', path: '', token, query });
    const items = Array.isArray(resp && resp.items) ? resp.items : [];
    const room = limit - conversations.length;
    conversations.push(...items.slice(0, room).map((item) => apiToConvo(item, undefined)));
    const next = (resp && resp.next_cursor) ?? null;
    if (!next) {
      return { conversations, truncated: false };
    }
    if (conversations.length >= limit) {
      return { conversations, truncated: true };
    }
    cursor = next;
  }
}

/** @param {unknown} error @returns {boolean} */
function isNotFound(error) {
  return error instanceof SovereignMemoryError && error.status === 404;
}

/**
 * Mirrors Mongo's `searchMessages(query, searchOptions, hydrate)` with `token` appended; returns
 * `{hits}` like the Meili call. `searchOptions` (a Meili filter string) is not used: the token scopes it.
 *
 * @param {string} query
 * @param {Record<string, unknown>} _searchOptions
 * @param {boolean} _hydrate
 * @param {string|null|undefined} token
 * @returns {Promise<{hits: Record<string, unknown>[]}>}
 */
async function searchMessages(query, _searchOptions, _hydrate, token) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (needle === '') {
    return { hits: [] };
  }
  const { conversations, truncated } = await listConversations(token, resolveMaxConversations());
  const hits = [];
  for (const { conversationId } of conversations) {
    let items;
    try {
      const resp = await callConsoleConversationsProxy({
        method: 'GET',
        path: `${conversationId}/messages`,
        token,
      });
      items = Array.isArray(resp && resp.items) ? resp.items : [];
    } catch (error) {
      if (isNotFound(error)) {
        continue;
      }
      throw error;
    }
    for (const item of items) {
      if (typeof item.text === 'string' && item.text.toLowerCase().includes(needle)) {
        hits.push(apiToMessage(item, undefined));
        if (hits.length >= MAX_HITS) {
          logger.warn('[AuditTraceConversations] message search stopped at the hit cap', {
            maxHits: MAX_HITS,
          });
          return { hits };
        }
      }
    }
  }
  if (truncated) {
    logger.warn('[AuditTraceConversations] message search covered only the newest conversations', {
      scanned: conversations.length,
    });
  }
  return { hits };
}

/**
 * Mirrors Mongo's `getConvosQueried(user, convoIds, cursor)` with `token` appended: the
 * conversations (title, model) behind the hits, keyed by id. Single page; `nextCursor` is null.
 *
 * @param {string} _user
 * @param {Array<{conversationId: string}>|null} convoIds
 * @param {string|null} _cursor
 * @param {string|null|undefined} token
 * @returns {Promise<{conversations: Record<string, unknown>[], nextCursor: null, convoMap: Record<string, unknown>}>}
 */
async function getConvosQueried(_user, convoIds, _cursor, token) {
  const wanted = new Set((convoIds || []).map((convo) => convo.conversationId));
  if (wanted.size === 0) {
    return { conversations: [], nextCursor: null, convoMap: {} };
  }
  const { conversations } = await listConversations(token, resolveMaxConversations());
  const matched = conversations.filter((convo) => wanted.has(convo.conversationId));
  const convoMap = Object.fromEntries(matched.map((convo) => [convo.conversationId, convo]));
  return { conversations: matched, nextCursor: null, convoMap };
}

const SEARCH_SOVEREIGN_METHOD_BINDERS = {
  searchMessages: (token) => (query, searchOptions, hydrate) =>
    searchMessages(query, searchOptions, hydrate, token),
  getConvosQueried: (token) => (user, convoIds, cursor) =>
    getConvosQueried(user, convoIds, cursor, token),
};

module.exports = { searchMessages, getConvosQueried, SEARCH_SOVEREIGN_METHOD_BINDERS };
