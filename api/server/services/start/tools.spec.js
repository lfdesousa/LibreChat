/**
 * F37: `loadAndFormatTools` require()s every `*.js` in the tools directory. Test files
 * sitting next to the tools (`*.spec.js`, `*.test.js`) use jest globals that do not exist in
 * production, so requiring them logged "beforeAll/jest is not defined" at every startup.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { logger } = require('@librechat/data-schemas');
const { loadAndFormatTools } = require('./tools');

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const TOOL_SOURCE = `
const { Tool } = require(${JSON.stringify(require.resolve('@librechat/agents/langchain/tools'))});
class F37Tool extends Tool {
  constructor() {
    super();
    this.name = 'f37_tool';
    this.description = 'f37 fixture tool';
    this.schema = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
  }
  async _call() {
    return 'ok';
  }
}
module.exports = F37Tool;
`;
const SPEC_SOURCE =
  "global.__f37SpecRequired = (global.__f37SpecRequired || 0) + 1;\nthrow new Error('test file was required');\n";

describe('loadAndFormatTools skips test files (F37)', () => {
  let directory;

  beforeAll(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'f37-tools-'));
    fs.writeFileSync(path.join(directory, 'F37Tool.js'), TOOL_SOURCE);
    fs.writeFileSync(path.join(directory, 'F37Tool.spec.js'), SPEC_SOURCE);
    fs.writeFileSync(path.join(directory, 'Other.test.js'), SPEC_SOURCE);
  });

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete global.__f37SpecRequired;
  });

  it('never requires *.spec.js or *.test.js and logs no error for them', () => {
    const tools = loadAndFormatTools({ directory });

    expect(global.__f37SpecRequired).toBeUndefined();
    expect(logger.error).not.toHaveBeenCalled();
    expect(Object.keys(tools)).toContain('f37_tool');
  });
});
