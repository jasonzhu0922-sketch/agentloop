export const EVIDENCE_KINDS = [
  "source_summary", "source_urls", "schema_summary", "record_counts", "table_coverage",
  "structured_extraction_artifact", "artifact_path", "artifact_non_empty", "artifact_acceptance",
  "artifact_openable", "format_matches_request", "basic_navigation", "delivery_receipt", "explicit_caveats",
] as const;
export type EvidenceKind = typeof EVIDENCE_KINDS[number];
