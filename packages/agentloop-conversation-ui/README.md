# Shared conversation presentation

Desktop defines the conversation reading contract. These browser assets let Desktop and Multi Runtime use the same ordered process, collapsed tool details, schema-driven human input, and reading surface.

`process.js` renders public model segments and tool calls at their first event position. Streaming snapshots update a segment; lifecycle events update one tool row. Steer messages keep their chronological position even when the process is collapsed. Events remain owned by the Runtime.

Tool summaries and rows prefer the call's `_agentloopContext.decision.purpose` when present. Public `assistant.committed.toolCalls` can supply a missing purpose by call ID without creating rows or changing status. The purpose survives later stripped/delegated arguments and is shared by live display and history replay. When no purpose is recorded, Multi Runtime supplies a short action label via `fallbackToolLabel`. Desktop keeps its command and parameter labels. Expanded details retain the tool name, domain arguments and results without rendering the internal decision envelope.

Both hosts use the shared light and dark status colors. Completed calls use green, other states and warning counts use amber, and ordinary action titles use the muted text color.

Group summaries keep the latest tool progress visible while collapsed. While a Run is running, they prefer running calls, then queued calls, including parallel work; otherwise they show the latest call's terminal or unconfirmed state. Failed and rejected progress uses an amber color, while expanded details retain the original errors and outputs. Counts continue to distinguish unsuccessful, unconfirmed and cancelled calls. Calls without a terminal event display as unconfirmed after execution stops; cancellation retains the existing cancelled projection. This presentation does not change event evidence or the Run's own completion, failure or pause status.

`human-loop.js` renders and validates select, form, and confirm requests without selecting an answer. The same form DOM must survive updates for the same request ID and revision, including an in-flight response.

The hosts serve the assets at `/packages/agentloop-conversation-ui/`. Desktop packaging copies this directory into its bundled web assets. The modules contain no Router, Assignment, Run admission, credentials, or artifact transport logic. Each application adapts those boundaries itself.

`revealPlan` progressively reveals newly received plan prose in 300–850 ms using the same text nodes and typography. Both hosts call it when replacing a message card, passing the previous card so event updates retain the animation clock. First mounts and history, terminal or collapsed views, and reduced-motion preferences show complete text immediately. Removed cards stop scheduling frames. The effect is presentation only: no model request, event, execution timing or completion state changes. Scroll follows only while the reader remains near the bottom.
