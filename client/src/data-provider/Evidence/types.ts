/**
 * The `audittrace.evidence.v1` response, as far as the dialog reads it. Every field is optional
 * on purpose: the contract grows by additive keys only, and the dialog must render whatever
 * subset arrives without inventing a value. Nothing here types image bytes, because the contract
 * carries none.
 */
export type TEvidenceInputMediaItem = {
  kind?: string;
  status?: string;
  media_type?: string;
  bytes?: number;
  sha256?: string;
};

export type TEvidenceToolCall = {
  id?: string;
  tool_name?: string;
  granted_scope?: string;
  duration_ms?: number | null;
  error?: string | null;
};

export type TEvidenceSourceItem = {
  source_ref?: string;
  id?: string;
  visibility?: { tier?: string; owner_is_caller?: boolean | null };
};

export type TEvidenceServiceReader = {
  role?: string;
  purpose?: string;
  basis?: string;
};

export type TEvidenceOutputImage = {
  index?: number;
  mime?: string;
  bytes?: number;
  sha256?: string;
};

export type TEvidenceOutputMedia = {
  images?: TEvidenceOutputImage[];
  upstream_host?: string;
};

export type TEvidenceWebSearchResult = {
  rank?: number;
  title?: string;
  url?: string;
  snippet?: string;
};

export type TEvidenceWebSearchPage = {
  rank?: number;
  url?: string;
  final_url?: string | null;
  status?: number | null;
  bytes?: number;
  sha256?: string | null;
  fetch?: string;
};

/** The recorded search of a `web_search` row. Everything in it came from the public internet. */
export type TEvidenceWebSearch = {
  provider?: string;
  results?: TEvidenceWebSearchResult[];
  pages?: TEvidenceWebSearchPage[];
};

export type TEvidenceInteraction = {
  id?: number;
  trace_id?: string;
  model?: string;
  timestamp?: string;
  duration_ms?: number | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  status?: string;
  failure_class?: string | null;
  event_class?: string | null;
  question?: string | null;
  input_media?: { count?: number; items?: TEvidenceInputMediaItem[] } | null;
  output_media?: TEvidenceOutputMedia | null;
  web_search?: TEvidenceWebSearch | null;
};

/** One audit row of the turn: the same two objects the top level carries for the newest row. */
export type TEvidenceRow = {
  interaction?: TEvidenceInteraction;
  integrity?: { content_hash?: string | null; recomputed?: string | null };
};

export type TEvidenceV1 = {
  contract?: string;
  lookup?: { by?: string; value?: string; candidates?: number };
  interaction?: TEvidenceInteraction;
  integrity?: { content_hash?: string | null; recomputed?: string | null };
  /** Every audit row of the turn, id ascending, newest 50 (a turn with a tool call and an image has three). */
  rows?: TEvidenceRow[];
  rows_truncated?: boolean;
  tool_calls?: TEvidenceToolCall[];
  sources?: { status?: string; items?: TEvidenceSourceItem[] };
  visibility?: {
    answer?: {
      api_readers?: string[];
      owner_is_caller?: boolean;
      service_readers?: TEvidenceServiceReader[] | string;
      operator_access?: string;
    };
  };
};
