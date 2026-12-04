import React from 'react';
import { render, screen, within } from '@testing-library/react';
import { evidenceV3 } from 'test/evidenceFixtures';
import { initializeI18n } from '~/locales/i18n';
import EvidenceDialog from '../EvidenceDialog';

/**
 * D.2 (IMAGES-AUDITED W-IMG-2): the dialog renders EVERY element of `rows[]`, in order, and says
 * so when `rows_truncated` is true. An agent turn has three rows (chat tool-call, image, chat
 * final). The fixtures are built on the frozen v3 bytes; the image row follows ADDENDUM-1 B.1.
 */

const mockUseEvidenceQuery = jest.fn();
jest.mock('~/data-provider/Evidence', () => ({
  useEvidenceQuery: (...args: unknown[]) => mockUseEvidenceQuery(...args),
}));

const ok = (data: unknown) => ({ data, isLoading: false, isError: false, error: null });

const renderDialog = () =>
  render(<EvidenceDialog open messageId="msg-1" onOpenChange={jest.fn()} />);

const SHA = 'ab'.repeat(32);

const chatRow = (id: number, recomputed = 'match') => {
  const fx = evidenceV3();
  return {
    interaction: { ...fx.interaction, id, model: 'audittrace-chat', event_class: null },
    integrity: { ...fx.integrity, content_hash: `hash-${id}`, recomputed },
  };
};

const imageRow = (id: number, recomputed = 'match') => {
  const fx = evidenceV3();
  return {
    interaction: {
      ...fx.interaction,
      id,
      model: 'flux',
      event_class: 'image_gen',
      question: 'a red cube on a table',
      answer: '',
      input_media: null,
      output_media: {
        images: [{ index: 0, mime: 'image/jpeg', bytes: 63821, sha256: SHA }],
        upstream_host: 'images.example.test',
      },
    },
    integrity: { ...fx.integrity, content_hash: `hash-${id}`, recomputed },
  };
};

const withRows = (rows: any[], extra: Record<string, unknown> = {}) => {
  const fx = evidenceV3();
  const newest = rows[rows.length - 1];
  return {
    ...fx,
    interaction: newest.interaction,
    integrity: newest.integrity,
    lookup: { ...fx.lookup, candidates: rows.length },
    rows,
    rows_truncated: false,
    ...extra,
  };
};

beforeAll(async () => {
  await initializeI18n();
});

describe('EvidenceDialog rows[] (D.2)', () => {
  it('renders no records section when the payload has no rows (pre-042 documents)', () => {
    mockUseEvidenceQuery.mockReturnValue(ok(evidenceV3()));
    renderDialog();
    expect(screen.queryByTestId('evidence-rows')).not.toBeInTheDocument();
  });

  it('1 row: an image row shows prompt, model, upstream host and per-image sha256/mime/bytes', () => {
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([imageRow(7)])));
    renderDialog();
    const row = screen.getByTestId('evidence-row-0');
    expect(row).toHaveTextContent('a red cube on a table');
    expect(row).toHaveTextContent('flux');
    expect(row).toHaveTextContent('images.example.test');
    const image = within(row).getByTestId('evidence-row-0-image-0');
    expect(image).toHaveTextContent('image/jpeg');
    expect(image).toHaveTextContent('63821 bytes');
    expect(image).toHaveTextContent(`sha256 ${SHA}`);
    expect(screen.queryByTestId('evidence-row-1')).not.toBeInTheDocument();
  });

  it('3 rows (agent turn): every element is rendered, in order, each with its own integrity label', () => {
    const rows = [chatRow(5), imageRow(6, 'mismatch'), chatRow(7)];
    mockUseEvidenceQuery.mockReturnValue(ok(withRows(rows)));
    renderDialog();
    const rendered = [0, 1, 2].map((i) => screen.getByTestId(`evidence-row-${i}`));
    expect(screen.queryByTestId('evidence-row-3')).not.toBeInTheDocument();
    // document order == array order
    const position = (el: HTMLElement) =>
      Array.from(document.body.querySelectorAll('[data-testid^="evidence-row-"]')).indexOf(el);
    expect(position(rendered[0])).toBeLessThan(position(rendered[1]));
    expect(position(rendered[1])).toBeLessThan(position(rendered[2]));
    expect(rendered[0]).toHaveTextContent('5');
    expect(rendered[1]).toHaveTextContent('flux');
    expect(rendered[2]).toHaveTextContent('7');
    expect(within(rendered[0]).getByText('Integrity: match')).toBeInTheDocument();
    expect(within(rendered[1]).getByText('Integrity: mismatch')).toBeInTheDocument();
    expect(within(rendered[2]).getByText('Integrity: match')).toBeInTheDocument();
    // chat rows carry no image block
    expect(within(rendered[0]).queryByTestId('evidence-row-0-image-0')).not.toBeInTheDocument();
  });

  it('says so when rows_truncated is true, with the shown and the true count', () => {
    const rows = [chatRow(5), imageRow(6), chatRow(7)];
    mockUseEvidenceQuery.mockReturnValue(
      ok(
        withRows(rows, {
          rows_truncated: true,
          lookup: { ...evidenceV3().lookup, candidates: 51 },
        }),
      ),
    );
    renderDialog();
    expect(screen.getByTestId('evidence-rows-truncated')).toHaveTextContent(
      'Only the newest 3 of 51 records of this turn are shown',
    );
  });

  it('says nothing about truncation when rows_truncated is false or absent', () => {
    const rows = [chatRow(5), imageRow(6)];
    mockUseEvidenceQuery.mockReturnValue(ok(withRows(rows)));
    const { unmount } = renderDialog();
    expect(screen.queryByTestId('evidence-rows-truncated')).not.toBeInTheDocument();
    unmount();
    const absent: any = withRows(rows);
    delete absent.rows_truncated;
    mockUseEvidenceQuery.mockReturnValue(ok(absent));
    renderDialog();
    expect(screen.queryByTestId('evidence-rows-truncated')).not.toBeInTheDocument();
  });

  it('renders no image element and no base64, whatever an image row carries', () => {
    const row: any = imageRow(6);
    row.interaction.output_media.images[0].b64_json = 'QUFBQUFBQUE=ZZZZ';
    row.interaction.output_media.images[0].url = 'https://elsewhere.invalid/x.png';
    mockUseEvidenceQuery.mockReturnValue(ok(withRows([row])));
    renderDialog();
    expect(document.body.querySelector('img')).toBeNull();
    expect(document.body.innerHTML).not.toContain('QUFBQUFBQUE');
    expect(document.body.innerHTML).not.toContain('elsewhere.invalid');
  });
});
