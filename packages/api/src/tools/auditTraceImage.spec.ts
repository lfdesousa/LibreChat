import type { LoadToolDefinitionsDeps } from './definitions';
import { loadToolDefinitions } from './definitions';

/**
 * F36b r2 (C1): the console agents path is definitions-only, so the model sees the REGISTRY
 * definition of audittrace_image, not the class schema. These tests read the loadToolDefinitions
 * output, the exact thing handed to the model.
 */
const ENV = 'AUDITTRACE_IMAGE_MAX_PROMPT_CHARS';

const deps: LoadToolDefinitionsDeps = {
  getOrFetchMCPServerTools: jest.fn().mockResolvedValue(null),
  isBuiltInTool: jest.fn().mockReturnValue(true),
};

async function imageDefinition() {
  const result = await loadToolDefinitions(
    { userId: 'u', agentId: 'a', tools: ['audittrace_image'] },
    deps,
  );
  const def = result.toolDefinitions.find((d) => d.name === 'audittrace_image');
  if (def == null) {
    throw new Error('audittrace_image definition missing');
  }
  return def;
}

function promptDescriptionOf(parameters: unknown): string {
  return (parameters as { properties: { prompt: { description: string } } }).properties.prompt
    .description;
}

describe('audittrace_image registry definition (loadToolDefinitions output)', () => {
  const original = process.env[ENV];

  afterEach(() => {
    if (original === undefined) {
      delete process.env[ENV];
    } else {
      process.env[ENV] = original;
    }
  });

  it('carries no maxLength anywhere and no stale 4000 limit', async () => {
    delete process.env[ENV];
    const def = await imageDefinition();
    const serialised = JSON.stringify(def);
    expect(serialised).not.toMatch(/maxLength/);
    expect(serialised).not.toMatch(/4000/);
  });

  it('states the default limit of 400 in words, in the prompt field and in the tool description', async () => {
    delete process.env[ENV];
    const def = await imageDefinition();
    const promptDescription = promptDescriptionOf(def.parameters);
    expect(promptDescription).toMatch(/at most 400 characters/);
    expect(promptDescription).toMatch(/about 57 words/);
    expect(def.description).toMatch(/at most 400 characters/);
    expect(def.description).toMatch(/about 57 words/);
  });

  it('states the configured limit', async () => {
    process.env[ENV] = '250';
    const def = await imageDefinition();
    const promptDescription = promptDescriptionOf(def.parameters);
    expect(promptDescription).toMatch(/at most 250 characters/);
    expect(promptDescription).toMatch(/about 35 words/);
    expect(def.description).toMatch(/at most 250 characters/);
    expect(def.description).toMatch(/about 35 words/);
  });

  it.each(['abc', '0', '-5', '', '12.5'])(
    'falls back to 400 for the invalid value %p',
    async (v) => {
      process.env[ENV] = v;
      const def = await imageDefinition();
      expect(def.description).toMatch(/at most 400 characters/);
    },
  );
});
