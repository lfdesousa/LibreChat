/**
 * WS-SESSION-EXPIRY-MID-TURN, the pins: what may replace a session id, what may run a terminal save, and the
 * two copies of the session texts (server message, client translation) staying the same.
 */
const fs = require('fs');
const path = require('path');
const {
  SOVEREIGN_SESSION_FAILURE_CODES,
  messageForSovereignFailure,
} = require('../sessionFailureMessages');

const ROOT = path.resolve(__dirname, '../../../../..');
const SOURCE = /\.(js|ts)$/;
const NOT_SOURCE = /(^|\/)(node_modules|dist|__tests__|__mocks__)(\/|$)|\.(spec|test)\.[jt]s$/;

/** @returns {string[]} the non-test source files under `directory`, relative to the repository root */
const sourcesUnder = (directory) =>
  fs
    .readdirSync(path.join(ROOT, directory), { recursive: true })
    .map((entry) => path.posix.join(directory, String(entry)))
    .filter((file) => SOURCE.test(file) && !NOT_SOURCE.test(file));

const files = [...sourcesUnder('api/server'), ...sourcesUnder('packages/api/src')];
const code = (file) =>
  fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

/** @returns {Record<string, number>} file -> how many times `pattern` occurs in its code */
const occurrences = (pattern) =>
  Object.fromEntries(
    files
      .map((file) => [file, code(file).match(pattern)?.length ?? 0])
      .filter(([, count]) => count > 0),
  );

describe('pins', () => {
  it('reads a source tree, not nothing', () => {
    expect(files.length).toBeGreaterThan(500);
  });

  it('only the two recorded sites replace a session id', () => {
    expect(
      occurrences(/(?<!function )\bregenerateSession\(|\.regenerate\(|\bregenerate\.call\(/g),
    ).toEqual({
      'api/server/services/AuditTraceAuth/settle.js': 2,
      'packages/api/src/oauth/callback.ts': 2,
    });
    expect(occurrences(/(?<!function )\breplaceSession\(/g)).toEqual({
      'api/server/services/AuditTraceAuth/silentCallback.js': 1,
    });
  });

  it('the OpenID callback route records its replacement', () => {
    expect(code('api/server/routes/oauth.js')).toMatch(
      /createOpenIDCallbackAuthenticator\(\{[^}]*beginSessionReplacement: beginForRequest,/,
    );
  });

  it('only the failed-turn save of the agent controller runs as a terminal save', () => {
    expect(occurrences(/(?<!function )\brunTerminalSave\(/g)).toEqual({
      'api/server/controllers/agents/request.js': 2,
    });
    expect(
      code('api/server/controllers/agents/request.js').match(
        /runTerminalSave\(\(\) =>\s*saveErrorTurn\(/g,
      ),
    ).toHaveLength(2);
    expect(occurrences(/(?<!function )\bsaveErrorTurn\(/g)).toEqual({
      'api/server/controllers/agents/request.js': 2,
    });
  });

  it('the client shows the very texts the server saves', () => {
    const translation = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'client/src/locales/en/translation.json'), 'utf8'),
    );
    const client = fs.readFileSync(
      path.join(ROOT, 'client/src/hooks/SSE/sessionFailureText.ts'),
      'utf8',
    );
    for (const failureCode of SOVEREIGN_SESSION_FAILURE_CODES) {
      const key = client.match(new RegExp(`${failureCode}: '(com_ui_[a-z_]+)'`))?.[1];
      expect(translation[key]).toBe(messageForSovereignFailure(failureCode).text);
    }
    expect(SOVEREIGN_SESSION_FAILURE_CODES).toHaveLength(4);
  });
});
