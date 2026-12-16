/**
 * AuditTraceWebSearch (B6 WU-F1): the status branches the ratified RED file does not pin.
 * axios is stubbed at the request seam; the header resolver is the real one.
 */
const axios = require('axios');
const AuditTraceWebSearch = require('./AuditTraceWebSearch');

const nowSec = () => Math.floor(Date.now() / 1000);
const user = {
  id: 'u1',
  provider: 'openid',
  openidId: 'sub-1',
  federatedTokens: { access_token: 'tok', id_token: undefined, expires_at: nowSec() + 3600 },
};
const RUN_CONFIG = { configurable: { requestBody: { messageId: 'm', conversationId: 'c' } } };
const textOf = (result) => result[0][0].text;

const callWith = async (response) => {
  jest.spyOn(axios, 'request').mockResolvedValue(response);
  const tool = new AuditTraceWebSearch({ isAgent: true, req: { user } });
  return tool._call({ query: 'q' }, undefined, RUN_CONFIG);
};

afterEach(() => jest.restoreAllMocks());

describe('AuditTraceWebSearch status branches', () => {
  it('a 429 is reported as a refusal with its status', async () => {
    const result = await callWith({ status: 429, data: {} });
    expect(textOf(result)).toBe(
      'The web search service refused the request (429). No search result is available.',
    );
  });

  it('a 3xx is reported as a failure with its status', async () => {
    const result = await callWith({ status: 302, data: '' });
    expect(textOf(result)).toBe(
      'The web search service failed (302). No search result is available.',
    );
  });

  it('a 200 with an empty model_context is not passed to the model', async () => {
    const result = await callWith({ status: 200, data: { model_context: '' } });
    expect(textOf(result)).toBe('The web search service returned no usable result.');
  });

  it('a non-timeout abort is a transport failure, not a timeout', async () => {
    jest
      .spyOn(axios, 'request')
      .mockRejectedValue(Object.assign(new Error('x'), { code: 'ECONNRESET' }));
    const tool = new AuditTraceWebSearch({ isAgent: true, req: { user } });
    const result = await tool._call({ query: 'q' }, undefined, RUN_CONFIG);
    expect(textOf(result)).toBe(
      'The web search service failed (unreachable). No search result is available.',
    );
  });

  it('an invalid AUDITTRACE_WEB_SEARCH_TIMEOUT_MS falls back to the default', () => {
    process.env.AUDITTRACE_WEB_SEARCH_TIMEOUT_MS = 'nope';
    try {
      expect(AuditTraceWebSearch.resolveTimeoutMs()).toBe(AuditTraceWebSearch.DEFAULT_TIMEOUT_MS);
    } finally {
      delete process.env.AUDITTRACE_WEB_SEARCH_TIMEOUT_MS;
    }
  });
});
