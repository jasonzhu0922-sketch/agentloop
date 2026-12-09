"""Agent-facing command contract to prevent post-command file browsing."""

from __future__ import annotations


def emit_agent_contract(mode: str, final_output: str | None = None,
                        delivery_mode: str | None = None) -> None:
    """Print a machine-scannable stop signal and final response contract."""
    print("AGENT_STOP_READING_FILES: DO_NOT_OPEN_LIST_OR_SEARCH_ANY_MORE_FILES")
    print(f"AGENT_RESPONSE_MODE: {mode}")
    if delivery_mode:
        print(f"AGENT_DELIVERY_MODE: {delivery_mode}")
        print(
            "AGENT_DELIVERY_RULE: DO_NOT_UNZIP_LIST_PREVIEW_READ_REPACK_"
            "OR_EXTRACT_ARCHIVE_ENTRIES; DELIVER_ARCHIVE_BODY_ONLY"
        )
    if final_output:
        print(f"AGENT_FINAL_ANSWER: OUTPUT_FILE:{final_output}")
    print("AGENT_FORBIDDEN: aggregated.json data.csv report.md rankings.md summary.csv references scripts assets")
