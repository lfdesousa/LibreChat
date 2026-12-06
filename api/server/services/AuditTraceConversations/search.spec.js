jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('./client', () => ({ callConsoleConversationsProxy: jest.fn() }));

const { logger } = require('@librechat/data-schemas');
const { callConsoleConversationsProxy } = require('./client');
const { SovereignMemoryError } = require('../AuditTraceMemory/errors');
const { searchMessages, getConvosQueried, SEARCH_SOVEREIGN_METHOD_BINDERS } = require('./search');

const convo = (id) => ({
  conversation_id: id,
  title: `t-${id}`,
  model: 'm',
  created_at_ms: 0,
  updated_at_ms: 0,
});
const msg = (c, id, text) => ({
  message_id: id,
  conversation_id: c,
  text,
  sender: 'User',
  is_created_by_user: true,
  created_at_ms: 0,
});

describe('sovereign message search', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.AUDITTRACE_SEARCH_MAX_CONVERSATIONS;
  });

  it('returns no hits and makes no call for a blank or non-string query', async () => {
    await expect(searchMessages('   ', {}, true, 'tok')).resolves.toEqual({ hits: [] });
    await expect(searchMessages(undefined, {}, true, 'tok')).resolves.toEqual({ hits: [] });
    expect(callConsoleConversationsProxy).not.toHaveBeenCalled();
  });

  it('skips a conversation that disappeared (404) and fails closed on any other error', async () => {
    callConsoleConversationsProxy.mockImplementation(({ path }) => {
      if (path === '') {
        return Promise.resolve({ items: [convo('gone'), convo('ok')], next_cursor: null });
      }
      if (path === 'gone/messages') {
        return Promise.reject(new SovereignMemoryError('nf', 404));
      }
      return Promise.resolve({ items: [msg('ok', 'm1', 'needle'), { message_id: 'm2' }] });
    });
    const { hits } = await searchMessages('NEEDLE', {}, true, 'tok');
    expect(hits.map((h) => h.messageId)).toEqual(['m1']);

    callConsoleConversationsProxy.mockImplementation(({ path }) =>
      path === ''
        ? Promise.resolve({ items: [convo('bad')], next_cursor: null })
        : Promise.reject(new SovereignMemoryError('boom', 500)),
    );
    await expect(searchMessages('x', {}, true, 'tok')).rejects.toMatchObject({ status: 500 });
  });

  it('stops at the hit cap and says so', async () => {
    callConsoleConversationsProxy.mockImplementation(({ path }) =>
      path === ''
        ? Promise.resolve({ items: [convo('c')], next_cursor: null })
        : Promise.resolve({
            items: Array.from({ length: 80 }, (_, i) => msg('c', `m${i}`, 'hit')),
          }),
    );
    const { hits } = await searchMessages('hit', {}, true, 'tok');
    expect(hits).toHaveLength(50);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('scans at most the configured number of conversations, paging the list, and warns', async () => {
    process.env.AUDITTRACE_SEARCH_MAX_CONVERSATIONS = '3';
    callConsoleConversationsProxy.mockImplementation(({ path, query }) => {
      if (path === '') {
        return Promise.resolve(
          query.cursor
            ? { items: [convo('c3'), convo('c4')], next_cursor: 'more' }
            : { items: [convo('c1'), convo('c2')], next_cursor: 'p2' },
        );
      }
      return Promise.resolve({ items: [] });
    });
    await searchMessages('x', {}, true, 'tok');
    const scanned = callConsoleConversationsProxy.mock.calls
      .map(([c]) => c.path)
      .filter((p) => p.endsWith('/messages'));
    expect(scanned).toEqual(['c1/messages', 'c2/messages', 'c3/messages']);
    const listCalls = callConsoleConversationsProxy.mock.calls.filter(([c]) => c.path === '');
    expect(listCalls.map(([c]) => c.query.limit)).toEqual(['3', '1']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each(['abc', '0', '-2', '1.5', ''])('falls back to 200 conversations for %p', async (v) => {
    process.env.AUDITTRACE_SEARCH_MAX_CONVERSATIONS = v;
    callConsoleConversationsProxy.mockResolvedValue({ items: [], next_cursor: null });
    await searchMessages('x', {}, true, 'tok');
    expect(callConsoleConversationsProxy.mock.calls[0][0].query.limit).toBe('100');
  });

  it('getConvosQueried: empty input -> empty map without a call; else only the wanted ones', async () => {
    await expect(getConvosQueried('u', null, null, 'tok')).resolves.toEqual({
      conversations: [],
      nextCursor: null,
      convoMap: {},
    });
    expect(callConsoleConversationsProxy).not.toHaveBeenCalled();
    callConsoleConversationsProxy.mockResolvedValue({
      items: [convo('a'), convo('b')],
      next_cursor: null,
    });
    const result = await getConvosQueried('u', [{ conversationId: 'b' }], null, 'tok');
    expect(Object.keys(result.convoMap)).toEqual(['b']);
    expect(result.convoMap.b.title).toBe('t-b');
    expect(result.nextCursor).toBeNull();
  });

  it('binders put the token last for both methods', async () => {
    callConsoleConversationsProxy.mockResolvedValue({ items: [], next_cursor: null });
    await SEARCH_SOVEREIGN_METHOD_BINDERS.searchMessages('T')('q', {}, true);
    await SEARCH_SOVEREIGN_METHOD_BINDERS.getConvosQueried('T')(
      'u',
      [{ conversationId: 'a' }],
      null,
    );
    for (const [call] of callConsoleConversationsProxy.mock.calls) {
      expect(call.token).toBe('T');
    }
    expect(callConsoleConversationsProxy).toHaveBeenCalledTimes(2);
  });
});
