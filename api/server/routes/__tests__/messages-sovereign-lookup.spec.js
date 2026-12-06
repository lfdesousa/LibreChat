/**
 * F32b r3: the feedback and edit routes look the message up with
 * `db.getMessages(filter)` BEFORE writing. The sovereign `getMessages`
 * throws 400 unless `filter.conversationId` is present, so a filter without
 * it breaks both routes on the deployed (sovereign) backend. These tests run
 * the REAL sovereign `getMessages` with only the HTTP proxy mocked, so a
 * lookup filter missing `conversationId` turns them red.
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
  // The REAL sovereign getMessages, bound to a fixed token; only the proxy is mocked.
  const sovereign = jest.requireActual('~/server/services/AuditTraceConversations');
  return {
    getMessages: (filter, select, options) =>
      sovereign.getMessages(filter, select, options, 'test-token'),
    updateMessage: jest.fn(),
  };
});

jest.mock('~/server/services/Artifacts/update', () => ({
  findAllArtifacts: jest.fn(),
  replaceArtifactContent: jest.fn(),
}));

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => next(),
  validateMessageReq: (req, res, next) => next(),
  configMiddleware: (req, res, next) => next(),
  sendValidationResponse: jest.fn(),
  prepareMessageRequestValidation: jest.fn(),
}));

describe('feedback and edit message lookups on the sovereign backend (F32b r3)', () => {
  let app;
  const {
    callConsoleConversationsProxy,
  } = require('~/server/services/AuditTraceConversations/client');
  const { updateMessage } = require('~/models');

  const item = (conversationId) => ({
    message_id: 'msgA',
    conversation_id: conversationId,
    sender: 'User',
    text: 'hi',
    is_created_by_user: true,
    created_at_ms: 0,
  });

  beforeAll(() => {
    const messagesRouter = require('../messages');
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = { id: 'user-1' };
      next();
    });
    app.use('/api/messages', messagesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    updateMessage.mockImplementation((userId, update) =>
      Promise.resolve({ ...update, endpoint: 'assistants' }),
    );
  });

  it('feedback: 200 and the proxy is asked for the URL conversation', async () => {
    callConsoleConversationsProxy.mockResolvedValue({ items: [item('convA')] });

    const response = await request(app)
      .put('/api/messages/convA/msgA/feedback')
      .send({ feedback: { rating: 'thumbsUp', tag: 'accurate_reliable' } });

    expect(response.status).toBe(200);
    expect(callConsoleConversationsProxy).toHaveBeenCalledTimes(1);
    expect(callConsoleConversationsProxy).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', path: 'convA/messages', token: 'test-token' }),
    );
    expect(updateMessage).toHaveBeenCalledTimes(1);
  });

  it('feedback: 404 and no write when the message is not in the URL conversation', async () => {
    callConsoleConversationsProxy.mockResolvedValue({ items: [] });

    const response = await request(app)
      .put('/api/messages/convB/msgA/feedback')
      .send({ feedback: { rating: 'thumbsUp', tag: 'accurate_reliable' } });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'Message not found' });
    expect(callConsoleConversationsProxy).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'convB/messages' }),
    );
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('edit: 200 and the proxy is asked for the URL conversation', async () => {
    callConsoleConversationsProxy.mockResolvedValue({ items: [item('convA')] });

    const response = await request(app)
      .put('/api/messages/convA/msgA')
      .send({ text: 'edited', model: 'gpt-5' });

    expect(response.status).toBe(200);
    expect(callConsoleConversationsProxy).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', path: 'convA/messages', token: 'test-token' }),
    );
    expect(updateMessage).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ conversationId: 'convA', messageId: 'msgA' }),
    );
  });

  it('edit: 404 and no write when the message is not in the URL conversation', async () => {
    callConsoleConversationsProxy.mockResolvedValue({ items: [] });

    const response = await request(app)
      .put('/api/messages/convB/msgA')
      .send({ text: 'edited', model: 'gpt-5' });

    expect(response.status).toBe(404);
    expect(updateMessage).not.toHaveBeenCalled();
  });
});
