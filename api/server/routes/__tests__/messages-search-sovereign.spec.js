/**
 * F32b r4 (AV1): message SEARCH on the sovereign backend. The route used
 * Meili (`db.searchMessages`) and Mongo (`db.getConvosQueried`), neither of
 * which exists once Mongo is eliminated, then called `db.getMessages`
 * without `conversationId` (sovereign 400). These tests run the REAL
 * chokepoint (`wrapModelMethods`) and the REAL sovereign methods with only
 * the HTTP proxy mocked, and the Mongo-side methods rigged to fail the way
 * they do without Mongo/Meili.
 */
const express = require('express');
const request = require('supertest');

jest.mock('@librechat/agents', () => ({ sleep: jest.fn() }));

jest.mock('@librechat/api', () => ({
  unescapeLaTeX: jest.fn((value) => value),
  countTokens: jest.fn().mockResolvedValue(2),
  createContentFilter: jest.fn(() => (_req, _res, next) => next()),
  sendFeedbackScore: jest.fn().mockResolvedValue(undefined),
  traceIdForMessage: jest.fn((messageId) => `trace-${messageId}`),
  mergeQuotedTextForCount: jest.fn((text) => text),
  assertStoredMessageMutationAllowed: jest.fn(),
  assertChatMutationAllowed: jest.fn(),
  assertStoredMessageBranchAllowed: jest.fn(),
  mergeUserSubmittedPaths: (...lists) => [...new Set(lists.flat().filter(Boolean))],
  mergeUserSubmittedMessageFieldPaths: (...lists) => lists.flat().filter(Boolean),
  isContentFilterError: jest.fn(() => false),
  CHILD_THREAD_READ_ONLY_ERROR: 'Child thread is view-only.',
  isSubagentThreadWriteBlocked: jest.fn().mockResolvedValue(false),
  requireFeedbackEnabled: (req, res, next) => next(),
}));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('~/server/services/AuditTraceConversations/client', () => ({
  callConsoleConversationsProxy: jest.fn(),
}));

jest.mock('~/models', () => {
  const { wrapModelMethods } = jest.requireActual('~/server/services/AuditTraceConversations');
  const noMongo = () =>
    Promise.reject(new Error('MeiliSearch plugin not registered on Message model'));
  return wrapModelMethods({
    searchMessages: jest.fn(noMongo),
    getConvosQueried: jest.fn(noMongo),
    getMessages: jest.fn(noMongo),
    getConvoOwnership: jest.fn(),
    getMessagesByCursor: jest.fn(),
  });
});

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
  validateMessageReq: (req, res, next) => next(),
  configMiddleware: (req, res, next) => next(),
  sendValidationResponse: jest.fn(),
  prepareMessageRequestValidation: jest.fn(),
}));

describe('message search on the sovereign backend (F32b r4)', () => {
  let app;
  const {
    callConsoleConversationsProxy,
  } = require('~/server/services/AuditTraceConversations/client');
  const {
    runWithRequestAccessToken,
  } = require('~/server/services/AuditTraceConversations/requestContext');
  const previousBackend = process.env.AUDITTRACE_MEMORY_BACKEND;

  const convo = (id, title) => ({
    conversation_id: id,
    title,
    model: 'qwen',
    endpoint: 'agents',
    created_at_ms: 0,
    updated_at_ms: 0,
  });
  const msg = (conversationId, messageId, text, byUser) => ({
    message_id: messageId,
    conversation_id: conversationId,
    sender: byUser ? 'User' : 'Assistant',
    text,
    is_created_by_user: byUser,
    created_at_ms: 0,
  });

  const proxyFixture = ({ path }) => {
    if (path === '') {
      return Promise.resolve({
        items: [convo('convA', 'Alpha'), convo('convB', 'Beta'), convo('convC', 'Gamma')],
        next_cursor: null,
      });
    }
    if (path === 'convA/messages') {
      return Promise.resolve({
        items: [msg('convA', 'a1', 'Hello world', true), msg('convA', 'a2', 'unrelated', false)],
      });
    }
    if (path === 'convB/messages') {
      return Promise.resolve({ items: [msg('convB', 'b1', 'say HELLO again', false)] });
    }
    if (path === 'convC/messages') {
      return Promise.resolve({ items: [msg('convC', 'c1', 'nothing here', true)] });
    }
    if (path === 'convA' || path === 'convB' || path === 'convC') {
      return Promise.resolve(convo(path, path));
    }
    return Promise.reject(new Error(`unexpected proxy path ${path}`));
  };

  beforeAll(() => {
    process.env.AUDITTRACE_MEMORY_BACKEND = 'sovereign';
    const messagesRouter = require('../messages');
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: 'user-1' };
      runWithRequestAccessToken({ accessToken: 'test-token' }, next);
    });
    app.use('/api/messages', messagesRouter);
  });

  afterAll(() => {
    if (previousBackend === undefined) {
      delete process.env.AUDITTRACE_MEMORY_BACKEND;
    } else {
      process.env.AUDITTRACE_MEMORY_BACKEND = previousBackend;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    callConsoleConversationsProxy.mockImplementation(proxyFixture);
  });

  it('200 with the matching messages across conversations, case-insensitive, titles attached', async () => {
    const response = await request(app).get('/api/messages').query({ search: 'hello' });

    expect(response.status).toBe(200);
    const byId = Object.fromEntries(response.body.messages.map((m) => [m.messageId, m]));
    expect(Object.keys(byId).sort()).toEqual(['a1', 'b1']);
    expect(byId.a1).toEqual(
      expect.objectContaining({ conversationId: 'convA', title: 'Alpha', isCreatedByUser: true }),
    );
    expect(byId.b1).toEqual(
      expect.objectContaining({ conversationId: 'convB', title: 'Beta', isCreatedByUser: false }),
    );
    expect(response.body.nextCursor).toBeNull();
  });

  it('200 with an empty list when nothing matches', async () => {
    const response = await request(app).get('/api/messages').query({ search: 'zzz-no-match' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ messages: [], nextCursor: null });
  });

  it('every proxy call carries the request token and only reads', async () => {
    await request(app).get('/api/messages').query({ search: 'hello' });

    expect(callConsoleConversationsProxy).toHaveBeenCalled();
    for (const [call] of callConsoleConversationsProxy.mock.calls) {
      expect(call.method).toBe('GET');
      expect(call.token).toBe('test-token');
    }
  });
});
