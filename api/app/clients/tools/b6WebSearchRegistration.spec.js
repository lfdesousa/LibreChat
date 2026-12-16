/**
 * B6 WEB-SEARCH-AUDITED: where the tool is registered and where the notice is shown.
 * Files are read as data (JSON and source text), so every case is its own failing test at base.
 * ADDENDUM-1 (Q6): the notice sentences are the operator's wording of 2026-12-15.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const NOTICE_EN = 'Search queries leave this environment; your documents stay in Switzerland.';
const NOTICE_FR = 'Les recherches quittent cet environnement ; vos documents restent en Suisse.';

describe('B6 registration of audittrace_web_search', () => {
  it('the manifest lists it for agents only, with no auth field and the notice', () => {
    const manifest = JSON.parse(read('api/app/clients/tools/manifest.json'));
    const entries = manifest.filter((entry) => entry.pluginKey === 'audittrace_web_search');
    expect(entries).toHaveLength(1);
    expect(entries[0].agentsOnly).toBe(true);
    expect(entries[0].authConfig).toEqual([]);
    expect(entries[0].description).toContain(NOTICE_EN);
  });

  it('the tools index exports the class', () => {
    expect(read('api/app/clients/tools/index.js')).toMatch(
      /AuditTraceWebSearch = require\('\.\/structured\/AuditTraceWebSearch'\)/,
    );
  });

  it('handleTools maps the key to the class, once', () => {
    const source = read('api/app/clients/tools/util/handleTools.js');
    expect(source.match(/audittrace_web_search: AuditTraceWebSearch,/g)).toHaveLength(1);
  });

  it('the registry definition exists for the definitions-only agents path', () => {
    expect(read('packages/api/src/tools/registry/definitions.ts')).toMatch(
      /audittrace_web_search: \{\s+name: 'audittrace_web_search',/,
    );
  });

  it.each([
    ['en', NOTICE_EN],
    ['fr', NOTICE_FR],
  ])('the %s locale carries the notice sentence', (locale, sentence) => {
    const messages = JSON.parse(read(`client/src/locales/${locale}/translation.json`));
    expect(messages.com_ui_audittrace_web_search_notice).toBe(sentence);
  });

  it('the tool call view shows the notice for this tool', () => {
    const view = read('client/src/components/Chat/Messages/Content/ToolCall.tsx');
    expect(view).toContain('com_ui_audittrace_web_search_notice');
    expect(view).toContain('audittrace_web_search');
  });
});
