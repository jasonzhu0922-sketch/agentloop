from pathlib import Path
from report_agent_runtime.runner import main
if __name__ == "__main__":
 raise SystemExit(main(Path(__file__).resolve().parents[1]))
