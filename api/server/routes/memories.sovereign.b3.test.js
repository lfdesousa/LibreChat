/**
 * B3 SOUVENIRS-EDIT-OVERWRITE, through the HTTP surface: the REAL route file
 * and the REAL adapter, with only the BFF HTTP boundary replaced by the fake.
 */
const express = require('express');
const request = require('supertest');

jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));
jest.mock('@librechat/api', () => ({
  Tokenizer: { getTokenCount: jest.fn((value) => String(value || '').length) },
  generateCheckAccess: jest.fn(() => (_req, _res, next) => next()),
  blockFilteredMemoryContent: jest.fn(() => false),
  projectStoredMemories: jest.fn((memories) => memories),
  createMemoryManagementHandlers: jest.fn(() => ({ updateById: jest.fn(), deleteById: jest.fn() })),
}));
jest.mock('librechat-data-provider', () => ({
  PermissionTypes: { MEMORIES: 'MEMORIES' },
  Permissions: { USE: 'USE', READ: 'READ', CREATE: 'CREATE', UPDATE: 'UPDATE', OPT_OUT: 'OPT_OUT' },
  ResourceType: { AGENT: 'agent' },
  PermissionBits: { VIEW: 1 },
}));
jest.mock('~/server/services/PermissionService', () => ({
  findAccessibleResources: jest.fn().mockResolvedValue([]),
}));
jest.mock('~/models', () => ({
  getAllUserMemories: jest.fn(),
  getUserMemories: jest.fn(),
  toggleUserMemories: jest.fn(),
  getRoleByName: jest.fn(),
  createMemory: jest.fn(),
  deleteMemory: jest.fn(),
  setMemory: jest.fn(),
  setMemoryById: jest.fn(),
  deleteMemoryById: jest.fn(),
  getAgents: jest.fn(),
}));
jest.mock('~/server/services/AuditTraceAuth', () => ({
  getFreshAccessToken: jest.fn(async () => 'session-access-token'),
}));
jest.mock('~/server/services/AuditTraceMemory/client', () => ({ callMemoryProxy: jest.fn() }));
jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, _res, next) => {
    req.user = { id: 'user-1', role: 'USER' };
    next();
  },
  configMiddleware: (req, _res, next) => {
    req.config = { filters: undefined, memory: undefined };
    next();
  },
}));

const { callMemoryProxy } = require('~/server/services/AuditTraceMemory/client');
const fixtures = require('~/server/services/AuditTraceMemory/__fixtures__/fakeBff');
const memoriesRouter = require('./memories');

const { SKILL, SKILL_BODY, FACT, FACT_BODY } = fixtures;
const app = express();
app.use(express.json());
app.use('/api/memories', memoriesRouter);

describe('B3 SOUVENIRS-EDIT-OVERWRITE through /api/memories (sovereign backend)', () => {
  const ORIGINAL_FLAG = process.env.AUDITTRACE_MEMORY_BACKEND;
  let bff;

  beforeEach(() => {
    process.env.AUDITTRACE_MEMORY_BACKEND = 'sovereign';
    bff = fixtures.createFakeBff(fixtures.seed());
    callMemoryProxy.mockImplementation(bff.handler);
  });
  afterEach(() => {
    callMemoryProxy.mockReset();
    // eslint-disable-next-line jest/no-standalone-expect -- S3: no PUT is ever observed, asserted after every test
    expect(bff.forwarded('PUT')).toEqual([]);
    if (ORIGINAL_FLAG === undefined) {
      delete process.env.AUDITTRACE_MEMORY_BACKEND;
    } else {
      process.env.AUDITTRACE_MEMORY_BACKEND = ORIGINAL_FLAG;
    }
  });

  it('RED-3 GET then PATCH /:key with the listed value keeps the skill content and answers 405', async () => {
    const list = await request(app).get('/api/memories');
    const entry = list.body.memories.find((memory) => memory.key === `procedural:${SKILL}`);
    expect(entry.value).toBe('PR descriptions');

    const response = await request(app)
      .patch(`/api/memories/${encodeURIComponent(entry.key)}`)
      .send({ key: entry.key, value: entry.value });

    expect(bff.contentOf('procedural', SKILL)).toBe(SKILL_BODY);
    expect(response.status).toBe(405);
    expect(response.body.error).toMatch(/not supported/i);
    expect(bff.forwarded('PUT')).toEqual([]);
  });

  it('RED-3 PATCH /id/:id on a personalization fact keeps its content and answers 405', async () => {
    const id = `semantic:${FACT}`;
    const response = await request(app)
      .patch(`/api/memories/id/${encodeURIComponent(id)}`)
      .send({ value: 'timezone' });

    expect(bff.contentOf('semantic', FACT)).toBe(FACT_BODY);
    expect(response.status).toBe(405);
    expect(bff.forwarded('PUT')).toEqual([]);
  });

  it('RED-3 a rename (body key differs from the URL key) changes nothing: 405, no PUT, no DELETE', async () => {
    const response = await request(app)
      .patch(`/api/memories/${encodeURIComponent(`semantic:${FACT}`)}`)
      .send({ key: 'semantic:librechat_personalization/tz', value: 'timezone' });

    expect(response.status).toBe(405);
    expect(bff.contentOf('semantic', FACT)).toBe(FACT_BODY);
    expect(bff.has('semantic', 'librechat_personalization/tz')).toBe(false);
    expect(bff.forwarded('PUT')).toEqual([]);
    expect(bff.forwarded('DELETE')).toEqual([]);
  });

  it('RED-3 POST / with the composite key of an existing skill keeps its content and answers 409', async () => {
    const response = await request(app)
      .post('/api/memories')
      .send({ key: `procedural:${SKILL}`, value: 'PR descriptions' });

    expect(bff.contentOf('procedural', SKILL)).toBe(SKILL_BODY);
    expect(response.status).toBe(409);
    expect(response.body.error).toMatch(/already exists/i);
    expect(bff.forwarded('POST')).toEqual([]);
  });

  it('RED-3 POST / with a slash id outside the pool keeps the content, answers 409 and forwards nothing', async () => {
    const key = `semantic:${fixtures.SLASH}`;
    const response = await request(app).post('/api/memories').send({ key, value: 'one line' });

    expect(bff.contentOf('semantic', fixtures.SLASH)).toBe(fixtures.SLASH_BODY);
    expect(response.status).toBe(409);
    expect(response.body.error).toBe(
      `'${key}' cannot be checked for existing content because its id contains '/', so it is treated as existing. Replacing existing content is not supported in the console yet. Nothing was changed.`,
    );
    expect(bff.calls).toEqual([]);
  });

  it('EXACT the live check bodies: PATCH answers the update message, POST over an existing skill the create message', async () => {
    const key = `procedural:${SKILL}`;
    const patch = await request(app)
      .patch(`/api/memories/${encodeURIComponent(key)}`)
      .send({ value: 'x' });
    const post = await request(app).post('/api/memories').send({ key, value: 'x' });

    expect([patch.status, post.status]).toEqual([405, 409]);
    expect(patch.body).toEqual({
      error: `Editing '${key}' is not supported in the console yet: the panel shows titles, not content, so saving would replace the content. Nothing was changed.`,
    });
    expect(post.body).toEqual({
      error: `'${key}' already exists. Replacing existing content is not supported in the console yet. Nothing was changed.`,
    });
    expect(bff.contentOf('procedural', SKILL)).toBe(SKILL_BODY);
  });
});
