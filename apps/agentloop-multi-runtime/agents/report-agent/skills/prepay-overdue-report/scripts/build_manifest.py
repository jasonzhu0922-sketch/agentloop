"""Build a batch manifest from per-company connector JSON files."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_DIR))

from scripts.prepay_letter.json_inputs import build_manifest  # noqa: E402
from scripts.reporting.sandbox_paths import runtime_output_path  # noqa: E402


def main():
    parser = argparse.ArgumentParser(
        description="按公司 RPT01 JSON 汇总生成批量 manifest")
    parser.add_argument("--accounts", required=True,
                        help="RPT02 账套 JSON 短名")
    parser.add_argument("--data", action="append", required=True,
                        help="RPT01 JSON 短名；一家公司可传多个分页文件")
    parser.add_argument("--period", required=True, help="会计期间 YYYYMM")
    parser.add_argument("--output", default="manifest.json",
                        help="manifest 输出短名")
    arguments = parser.parse_args()

    output = runtime_output_path(path=arguments.output)
    build_manifest(arguments.accounts, arguments.data, output, arguments.period)


if __name__ == "__main__":
    main()
