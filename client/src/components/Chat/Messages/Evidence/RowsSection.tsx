import type { TEvidenceRow, TEvidenceV1 } from '~/data-provider/Evidence';
import { integrityLabelKey } from './evidenceModel';
import WebSearchRecord from './WebSearchRecord';
import { useLocalize } from '~/hooks';

const IMAGE_EVENT_CLASS = 'image_gen';
const WEB_SEARCH_EVENT_CLASS = 'web_search';

const present = (value: unknown): value is string | number =>
  value !== undefined && value !== null && value !== '';

function Field({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="flex flex-col gap-0.5 py-0.5 sm:flex-row sm:gap-3">
      <dt className="w-44 shrink-0 text-sm text-text-secondary">{label}</dt>
      <dd className="break-all text-sm text-text-primary">{value}</dd>
    </div>
  );
}

const rowKindKey = (eventClass: string | null | undefined) => {
  if (eventClass === IMAGE_EVENT_CLASS) {
    return 'com_evidence_row_kind_image' as const;
  }
  if (eventClass === WEB_SEARCH_EVENT_CLASS) {
    return 'com_evidence_row_kind_web_search' as const;
  }
  return 'com_evidence_row_kind_chat' as const;
};

/**
 * One audit row of the turn. Image records are lines drawn from a fixed set of fields (mime, size,
 * sha256): the contract carries no bytes and nothing else the payload might hold reaches the DOM.
 */
function RowItem({ row, index, total }: { row: TEvidenceRow; index: number; total: number }) {
  const localize = useLocalize();
  const interaction = row.interaction ?? {};
  const isImage = interaction.event_class === IMAGE_EVENT_CLASS;
  const isWebSearch = interaction.event_class === WEB_SEARCH_EVENT_CLASS;
  const images = Array.isArray(interaction.output_media?.images)
    ? interaction.output_media.images
    : [];
  const host = interaction.output_media?.upstream_host;

  return (
    <li
      data-testid={`evidence-row-${index}`}
      className="rounded-lg border border-border-light px-3 py-2"
    >
      <p className="text-sm font-medium text-text-primary">
        {localize('com_evidence_row_heading', { position: index + 1, total })}
        {' · '}
        {localize(rowKindKey(interaction.event_class))}
      </p>
      <dl>
        {present(interaction.id) && (
          <Field label={localize('com_evidence_audit_record_id')} value={interaction.id} />
        )}
        {present(interaction.model) && (
          <Field label={localize('com_evidence_model')} value={interaction.model} />
        )}
        {present(interaction.status) && (
          <Field label={localize('com_evidence_status')} value={interaction.status} />
        )}
        {isImage && present(interaction.question) && (
          <Field label={localize('com_evidence_prompt')} value={interaction.question} />
        )}
        {isWebSearch && present(interaction.question) && (
          <Field label={localize('com_evidence_search_query')} value={interaction.question} />
        )}
        {isWebSearch && present(interaction.web_search?.provider) && (
          <Field
            label={localize('com_evidence_search_provider')}
            value={interaction.web_search.provider}
          />
        )}
        {isWebSearch && present(interaction.failure_class) && (
          <Field label={localize('com_evidence_failure_class')} value={interaction.failure_class} />
        )}
        {isImage && present(host) && (
          <Field label={localize('com_evidence_upstream_host')} value={host} />
        )}
      </dl>
      {isImage && images.length > 0 && (
        <div>
          <p className="text-sm text-text-secondary">{localize('com_evidence_output_images')}</p>
          <ul className="list-disc pl-5 text-sm text-text-primary">
            {images.map((image, imageIndex) => (
              <li
                key={`${image.sha256 ?? 'image'}-${imageIndex}`}
                data-testid={`evidence-row-${index}-image-${imageIndex}`}
              >
                <span className="break-all">
                  {localize('com_evidence_image_line', {
                    type: image.mime ?? '',
                    size: localize('com_evidence_bytes', { size: image.bytes ?? 0 }),
                    sha256: image.sha256 ?? '',
                  })}
                </span>{' '}
                <span className="text-text-secondary">
                  {localize('com_evidence_image_not_stored')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {isWebSearch && <WebSearchRecord interaction={interaction} index={index} />}
      <p className="pt-1 text-sm font-medium text-text-primary">
        {localize(integrityLabelKey(row.integrity?.recomputed))}
      </p>
    </li>
  );
}

/**
 * Every element of `rows[]`, in the payload's order (id ascending), and a plain statement when the
 * server bounded the list. Rendered only when the payload carries `rows`.
 */
export default function RowsSection({ data }: { data: TEvidenceV1 }) {
  const localize = useLocalize();
  const rows = data.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    return null;
  }
  const candidates = data.lookup?.candidates;
  const truncated = data.rows_truncated === true;

  return (
    <section data-testid="evidence-rows">
      <h3 className="text-sm font-semibold text-text-primary">{localize('com_evidence_rows')}</h3>
      {truncated && (
        <p data-testid="evidence-rows-truncated" className="text-sm text-text-secondary">
          {typeof candidates === 'number'
            ? localize('com_evidence_rows_truncated', { shown: rows.length, total: candidates })
            : localize('com_evidence_rows_truncated_unknown', { shown: rows.length })}
        </p>
      )}
      <ul className="flex flex-col gap-2 pt-1">
        {rows.map((row, index) => (
          <RowItem key={row.interaction?.id ?? index} row={row} index={index} total={rows.length} />
        ))}
      </ul>
    </section>
  );
}
