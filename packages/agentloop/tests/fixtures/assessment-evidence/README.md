# Assessment evidence fixtures

Extracted from the two event exports specified in the task. Original Run IDs,
ToolCall IDs, Result IDs, observation order, operation outcomes and failed
reference strings are preserved. Business payloads are replaced with neutral
receipts of the same command/read envelope shape. The original export SHA-256
is recorded in each JSON file.

These files are structural regression fixtures, not captured Provider requests.
In the alias fixture, the tenth committed observation corresponds to the @e10
mapping independently reconstructed using the pre-change working-set reducer.
An actual old assessment input cannot be completely recovered from the supplied
request-summary events alone.
