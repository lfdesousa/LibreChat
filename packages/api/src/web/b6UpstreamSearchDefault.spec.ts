/**
 * B6 WEB-SEARCH-AUDITED: what does the upstream web search answer on a console that sets
 * NO search variable and NO webSearch block? B6-M1 and B6-M2 are MEASUREMENTS (green at base,
 * they print what they saw); B6-R1 is RED at base; B6-C1 is a control (green before and after).
 * `loadAuthValues` below is a port of api/server/services/Tools/credentials.js with a user
 * who stored nothing (getUserPluginAuthValue raises PLUGIN_AUTH_NOT_FOUND).
 */
import { AuthType } from 'librechat-data-provider';
import { loadWebSearchConfig } from '@librechat/data-schemas';
import { loadWebSearchAuth } from './web';

const SEARCH_ENV = [
  'SERPER_API_KEY',
  'SEARXNG_INSTANCE_URL',
  'SEARXNG_API_KEY',
  'FIRECRAWL_API_KEY',
  'FIRECRAWL_API_URL',
  'FIRECRAWL_VERSION',
  'TAVILY_API_KEY',
  'TAVILY_SEARCH_URL',
  'TAVILY_EXTRACT_URL',
  'KEENABLE_API_KEY',
  'KEENABLE_API_URL',
  'JINA_API_KEY',
  'JINA_API_URL',
  'COHERE_API_KEY',
];

/** What the signed-in user saved through the console's own tool settings. */
let userStore: Record<string, string> = {};

async function loadAuthValues({
  authFields,
  optional,
  throwError = true,
  failOnOptionalError = false,
}: {
  userId: string;
  authFields: string[];
  optional?: Set<string>;
  throwError?: boolean;
  failOnOptionalError?: boolean;
}): Promise<Record<string, string>> {
  const authValues: Record<string, string> = {};
  const getUserPluginAuthValue = async (field: string): Promise<string | undefined> => {
    if (field in userStore) {
      return userStore[field];
    }
    if (throwError) {
      throw Object.assign(new Error('No plugin auth found'), { code: 'PLUGIN_AUTH_NOT_FOUND' });
    }
    return undefined;
  };
  const findAuthValue = async (fields: string[]) => {
    for (const field of fields) {
      const envValue = process.env[field];
      if (envValue && envValue.trim() !== '' && envValue !== AuthType.USER_PROVIDED) {
        return { authField: field, authValue: envValue };
      }
      let value: string | undefined;
      try {
        value = await getUserPluginAuthValue(field);
      } catch (err) {
        const isOptional = optional && optional.has(field);
        const isMissingOptional =
          isOptional && (err as { code?: string })?.code === 'PLUGIN_AUTH_NOT_FOUND';
        if (isOptional && (!failOnOptionalError || isMissingOptional)) {
          return { authField: field, authValue: undefined };
        }
        if (field === fields[fields.length - 1]) {
          throw err;
        }
      }
      if (value) {
        return { authField: field, authValue: value };
      }
    }
    return null;
  };
  const results = await Promise.all(authFields.map((f) => findAuthValue(f.split('||'))));
  for (const result of results) {
    if (result) {
      authValues[result.authField] = result.authValue as string;
    }
  }
  return authValues;
}

describe('B6 measurement: upstream web search with no search variable set', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const name of SEARCH_ENV) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterAll(() => {
    for (const name of SEARCH_ENV) {
      if (saved[name] !== undefined) {
        process.env[name] = saved[name];
      }
    }
  });

  it('B6-M1 reports the measured result (printed, parsed by the measure script)', async () => {
    const result = await loadWebSearchAuth({
      userId: 'user-b6',
      webSearchConfig: loadWebSearchConfig(undefined),
      loadAuthValues,
      throwError: false,
    });

    console.log(
      'B6-M1 ' +
        JSON.stringify({
          authenticated: result.authenticated,
          authTypes: result.authTypes,
          authResult: result.authResult,
        }),
    );
    expect(typeof result.authenticated).toBe('boolean');
  });

  it('B6-M2 reports the result for a user who picked the keyless provider in the console', async () => {
    userStore = {
      LIBRECHAT_WEB_SEARCH_PROVIDER: 'keenable',
      LIBRECHAT_WEB_SEARCH_SCRAPER: 'keenable',
    };
    const result = await loadWebSearchAuth({
      userId: 'user-b6',
      webSearchConfig: loadWebSearchConfig(undefined),
      loadAuthValues,
      throwError: false,
    });
    userStore = {};

    console.log(
      'B6-M2 ' +
        JSON.stringify({
          authenticated: result.authenticated,
          authTypes: result.authTypes,
          authResult: result.authResult,
        }),
    );
    expect(typeof result.authenticated).toBe('boolean');
  });

  it('B6-R1 (RED at base) under the sovereign backend the upstream direct search never authenticates, whatever the user saved', async () => {
    const savedBackend = process.env.AUDITTRACE_MEMORY_BACKEND;
    process.env.AUDITTRACE_MEMORY_BACKEND = 'sovereign';
    userStore = {
      LIBRECHAT_WEB_SEARCH_PROVIDER: 'keenable',
      LIBRECHAT_WEB_SEARCH_SCRAPER: 'keenable',
    };
    try {
      const result = await loadWebSearchAuth({
        userId: 'user-b6',
        webSearchConfig: loadWebSearchConfig(undefined),
        loadAuthValues,
        throwError: false,
      });
      expect(result.authenticated).toBe(false);
      expect(result.authResult.searchProvider).toBeUndefined();
    } finally {
      userStore = {};
      if (savedBackend === undefined) {
        delete process.env.AUDITTRACE_MEMORY_BACKEND;
      } else {
        process.env.AUDITTRACE_MEMORY_BACKEND = savedBackend;
      }
    }
  });

  it('B6-C1 (control, green at base and after) the mongo backend keeps the upstream behaviour', async () => {
    const savedBackend = process.env.AUDITTRACE_MEMORY_BACKEND;
    delete process.env.AUDITTRACE_MEMORY_BACKEND;
    userStore = {
      LIBRECHAT_WEB_SEARCH_PROVIDER: 'keenable',
      LIBRECHAT_WEB_SEARCH_SCRAPER: 'keenable',
    };
    try {
      const result = await loadWebSearchAuth({
        userId: 'user-b6',
        webSearchConfig: loadWebSearchConfig(undefined),
        loadAuthValues,
        throwError: false,
      });
      expect(result.authenticated).toBe(true);
    } finally {
      userStore = {};
      if (savedBackend !== undefined) {
        process.env.AUDITTRACE_MEMORY_BACKEND = savedBackend;
      }
    }
  });
});
