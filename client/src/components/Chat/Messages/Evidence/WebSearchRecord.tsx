import type { TEvidenceInteraction } from '~/data-provider/Evidence';
import { useLocalize } from '~/hooks';

/**
 * A recorded web search, drawn from a fixed set of fields. Everything in it came from the public
 * internet, so every value is rendered as a plain text node: no link, no image, no markup, and
 * nothing else the payload might hold reaches the DOM. The pages are named by their SHA-256; the
 * page itself is not stored.
 */
const asText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

export default function WebSearchRecord({
  interaction,
  index,
}: {
  interaction: TEvidenceInteraction;
  index: number;
}) {
  const localize = useLocalize();
  const search = interaction.web_search;
  const results = Array.isArray(search?.results) ? search.results : [];
  const pages = Array.isArray(search?.pages) ? search.pages : [];

  return (
    <>
      {results.length > 0 && (
        <div>
          <p className="text-sm text-text-secondary">{localize('com_evidence_search_results')}</p>
          <ul className="list-disc pl-5 text-sm text-text-primary">
            {results.map((result, resultIndex) => (
              <li
                key={`result-${resultIndex}`}
                data-testid={`evidence-row-${index}-result-${resultIndex}`}
                className="break-all"
              >
                {localize('com_evidence_search_result_line', {
                  rank: asText(result?.rank),
                  title: asText(result?.title),
                  url: asText(result?.url),
                })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {pages.length > 0 && (
        <div>
          <p className="text-sm text-text-secondary">{localize('com_evidence_search_pages')}</p>
          <ul className="list-disc pl-5 text-sm text-text-primary">
            {pages.map((page, pageIndex) => {
              const hashed = typeof page?.sha256 === 'string' && page.sha256 !== '';
              return (
                <li
                  key={`page-${pageIndex}`}
                  data-testid={`evidence-row-${index}-page-${pageIndex}`}
                  className="break-all"
                >
                  {hashed
                    ? localize('com_evidence_search_page_read', {
                        url: asText(page.url),
                        fetch: asText(page.fetch),
                        size: localize('com_evidence_bytes', { size: page.bytes ?? 0 }),
                        sha256: asText(page.sha256),
                      })
                    : localize('com_evidence_search_page_unread', {
                        url: asText(page?.url),
                        fetch: asText(page?.fetch),
                      })}
                  {hashed && (
                    <>
                      {' '}
                      <span className="text-text-secondary">
                        {localize('com_evidence_search_page_not_stored')}
                      </span>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </>
  );
}
