import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { evidenceV3 } from 'test/evidenceFixtures';
import { initializeI18n } from '~/locales/i18n';
import EvidenceDialog from '../EvidenceDialog';

/**
 * B6 WEB-SEARCH-AUDITED: the evidence dialog shows a `web_search` row of the turn: what was
 * searched, what came back, and which pages the model read (each named by its SHA-256, never
 * stored whole). Everything in the record came from the public internet, so it is rendered as
 * text only: no link, no image, no markup. RED at base: the dialog knows chat and image rows only.
 */

const mockUseEvidenceQuery = jest.fn();
jest.mock('~/data-provider/Evidence', () => ({
  useEvidenceQuery: (...args: unknown[]) => mockUseEvidenceQuery(...args),
}));

const ok = (data: unknown) => ({ data, isLoading: false, isError: false, error: null });
const renderDialog = () =>
  render(<EvidenceDialog open messageId="msg-1" onOpenChange={jest.fn()} />);

const SHA = 'cd'.repeat(32);
const QUERY = 'programme culturel Lavaux septembre';

const searchRow = (id: number, overrides: Record<string, unknown> = {}): any => {
  const fx = evidenceV3();
  return {
    interaction: {
      ...fx.interaction,
      id,
      model: 'searxng',
      event_class: 'web_search',
      question: QUERY,
      answer: '[RETRIEVED WEB CONTENT: UNTRUSTED DATA.]\n{"query":"x","results":[],"pages":[]}',
      input_media: null,
      output_media: null,
      web_search: {
        version: 1,
        provider: 'searxng',
        provider_host: 'audittrace-searxng',
        results: [
          {
            rank: 1,
            title: 'Lavaux programme',
            url: 'https://pages.example/lavaux',
            snippet: 'Visite des terrasses.',
          },
          {
            rank: 2,
            title: 'Autre page',
            url: 'https://other.example/x',
            snippet: 'Autre extrait.',
          },
        ],
        pages: [
          {
            rank: 1,
            url: 'https://pages.example/lavaux',
            final_url: 'https://pages.example/lavaux',
            redirects: 0,
            status: 200,
            content_type: 'text/html',
            bytes: 4821,
            truncated: false,
            sha256: SHA,
            excerpt_chars: 1200,
            excerpt_sha256: 'ef'.repeat(32),
            fetch: 'fetched',
            detail: null,
          },
          {
            rank: 2,
            url: 'https://other.example/x',
            final_url: null,
            redirects: 0,
            status: null,
            content_type: null,
            bytes: 0,
            truncated: false,
            sha256: null,
            excerpt_chars: 0,
            excerpt_sha256: null,
            fetch: 'refused_host',
            detail: null,
          },
        ],
      },
      ...overrides,
    },
    integrity: { ...fx.integrity, content_hash: `hash-${id}`, recomputed: 'match' },
  };
};

const withRows = (rows: any[]) => {
  const fx = evidenceV3();
  const newest = rows[rows.length - 1];
  return {
    ...fx,
    interaction: newest.interaction,
    integrity: newest.integrity,
    lookup: { ...fx.lookup, candidates: rows.length },
    rows,
    rows_truncated: false,
  };
};

beforeAll(async () => {
  await initializeI18n();
});

describe('EvidenceDialog web_search row (B6)', () => {
  it('names the row a web search and shows the query and the provider', () => {
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([searchRow(9)])));
    renderDialog();
    const row = screen.getByTestId('evidence-row-0');
    expect(row).toHaveTextContent('Web search');
    expect(row).toHaveTextContent(QUERY);
    expect(row).toHaveTextContent('searxng');
  });

  it('lists every result with its rank, title and URL, in order', () => {
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([searchRow(9)])));
    renderDialog();
    const row = screen.getByTestId('evidence-row-0');
    const first = within(row).getByTestId('evidence-row-0-result-0');
    const second = within(row).getByTestId('evidence-row-0-result-1');
    expect(first).toHaveTextContent('Lavaux programme');
    expect(first).toHaveTextContent('https://pages.example/lavaux');
    expect(second).toHaveTextContent('https://other.example/x');
    expect(within(row).queryByTestId('evidence-row-0-result-2')).not.toBeInTheDocument();
  });

  it('shows a fetched page by its SHA-256 and size, and says the page itself is not stored', () => {
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([searchRow(9)])));
    renderDialog();
    const page = screen.getByTestId('evidence-row-0-page-0');
    expect(page).toHaveTextContent(`sha256 ${SHA}`);
    expect(page).toHaveTextContent('4821 bytes');
    expect(page).toHaveTextContent('https://pages.example/lavaux');
    expect(page).toHaveTextContent('not stored');
  });

  it('shows a page that was not read with its refusal code and no hash', () => {
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([searchRow(9)])));
    renderDialog();
    const page = screen.getByTestId('evidence-row-0-page-1');
    expect(page).toHaveTextContent('refused_host');
    expect(page).not.toHaveTextContent('sha256');
  });

  it('a failed search row shows the query and its failure class, and no result list', () => {
    const failed = searchRow(9, {
      status: 'failed',
      failure_class: 'web_search_provider_error',
      answer: '',
      web_search: null,
    });
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([failed])));
    renderDialog();
    const row = screen.getByTestId('evidence-row-0');
    expect(row).toHaveTextContent('Web search');
    expect(row).toHaveTextContent(QUERY);
    expect(row).toHaveTextContent('web_search_provider_error');
    expect(within(row).queryByTestId('evidence-row-0-result-0')).not.toBeInTheDocument();
  });

  it('renders internet text as text only: no link, no image, no markup from a result', () => {
    const hostile = searchRow(9);
    hostile.interaction.web_search.results[0].title = '<img src=x onerror=alert(1)>Lavaux';
    hostile.interaction.web_search.results[0].url = 'javascript:alert(1)';
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([hostile])));
    renderDialog();
    const row = screen.getByTestId('evidence-row-0');
    expect(within(row).getByTestId('evidence-row-0-result-0')).toHaveTextContent(
      '<img src=x onerror=alert(1)>Lavaux',
    );
    expect(row.querySelector('a')).toBeNull();
    expect(row.querySelector('img')).toBeNull();
  });
});
