# Agent Arcade

A local HTML and Three.js playground for directing a team of agents using Codex or OpenAI-compatible local models.

## Run locally

Use Node.js 20.3 or newer. For the Codex provider, install the Codex CLI and sign in with `codex login`. Start Agent Arcade with the following commands.

```sh
npm ci
npm start
```

Open http://127.0.0.1:3000. For Codex agents the server launches the installed `codex exec` in a temporary directory with a read-only sandbox. Set `CODEX_BIN` to use another Codex executable, or `PORT` to change the listening port.

## Build a team

Drag a character from the library, or click it to add it. Drag agents to arrange them. Drag a circular port onto another agent to create a directed link. The link tool also lets you click a sender followed by a recipient. The Links tab removes links or an agent.

Select an agent, edit its system and main prompts, adjust creativity, then save. Creativity is a prompt instruction. Set a session message limit and press **Play session**. The scheduler follows a recipient's outgoing link when available among the least-used links. Messages animate on the canvas and appear in full in the session log.

The browser stores the team and settings locally. The server saves sent and received messages in `memory/<agent-id>.md`. The Memory tab displays the file and sets a character limit. Above that limit, the server retains recent messages and condenses older entries into short, extractive notes. An individual message larger than the budget is shortened. The next Codex call includes the agent's compacted memory.

**Plain agent** is first in the picker. It starts with empty prompts. Set its name and prompts in Configure and save. An arrow sends messages from its tail to its head. Add an arrow in each direction for two-way conversation.

## Session archives

Each press of Play creates a UTC-stamped folder in `sessions/`, with a unique suffix for sessions started at the same time. Completed turns appear immediately in `conversation.md`. Each turn has its own subfolder containing the message and any named files supplied by Codex. Two turns can produce the same filename without overwriting each other. Memory compaction only affects the individual agents’ memories.

Open **Archives** beside the session log to download a session as a ZIP, including earlier sessions after a reload. Codex returns artifacts through a structured response. Text, code and SVG drawings are saved as UTF-8, and base64 binary content is decoded into files. A link or a description in a message stays in the transcript. A turn can return up to 16 MiB of structured output.

## Public notice board

Open **Notice board** above the canvas to view posts and change the active notice limit for new sessions (default 20). Each session starts with an empty board. Every acting agent receives all active and expiring notices, regardless of its connections, and can post one notice of up to 280 characters per turn. The count on the canvas includes both sections.

Every agent gets an internal board check at session start, including agents with no arrows. After each direct message, a nonempty board triggers another team check. All agents see the same snapshot and may pass, post one short notice, or copy visible notices into their own memory. Up to four local Codex calls run concurrently. The server applies decisions in team order after collecting all responses. Board checks do not use the direct-message budget. A team without arrows completes the opening check and stops.

When the active limit is exceeded, the oldest notices move to the expiring section. Every agent sees them on two subsequent team checks before deletion. Failed or interrupted collection leaves the countdown unchanged. The session ZIP includes the current board.

## Model providers

Open **App options** to set the default provider for the playground in this browser. Existing teams start with Codex. In an agent’s Configure tab, choose **Use default** or **Specify for this agent**. An override can use its own provider, server address, and local model ID. Save the changes before playing. Each session takes a snapshot of these settings for both direct messages and team board checks.

For an OpenAI-compatible local server, enter a host and port or API base URL, for example `http://127.0.0.1:1234/v1`. Bare hosts use HTTP and the standard `/v1` path. With a blank model ID the app selects the first model returned by `GET /v1/models`. An explicit ID skips discovery. The backend sends chat completions using the selected model and the playground’s JSON schema. Servers that explicitly reject structured output receive the schema as a prompt and must return valid JSON. The local endpoint can run without a Codex login.

The address is resolved by the Agent Arcade backend. In the cloud preview, loopback reaches the cloud computer. To use a model on your own computer, run Agent Arcade alongside it or use a server address reachable from the backend.
