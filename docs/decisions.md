# Decisions (ADR)

[Index](index.md)

Each entry records a decision, why it was made and what follows from it. Code comments cite these numbers. Changing a decision means amending its entry (or adding a new one) with the reason and what it replaces — never quietly reverting.

## Foundations

| ADR | Decision | Consequences |
| --- | --- | --- |
| A01 Bot first | Polish one Bot's environment, memory and chat on top of Pi; do not copy a team platform. | DMs came first; channels and threads followed later (A37). |
| A02 Chat domain | Member → User / Bot. Members send and receive; a Chat stores and distributes; a Bot is an object with behaviour. | One identity model for authors. Services do the I/O; no SQL, web or Pi inside entities. |
| A03 One context | One Pi session per Bot, shared across its chats. | Replaces "one session per chat". A Bot executes serially; activity from many chats belongs to its runs. |
| A04 Queue-driven | A message and its deliveries are saved in one transaction; dispatch only notifies; the Bot claims whatever is pending. | Pending messages become one XML prompt, not one prompt per message. Claim state is persistent. |
| A05 Interrupt | New input aborts the running turn and starts a new one at a safe boundary. | No mixing of Pi steer / follow-up for messages; no pre-splitting of batches. Queued deliveries use steer (A39, A41). |
| A06 Speaking | Only a successful `chat` send creates a chat message; `text_delta` is `texting` activity. A Bot may speak in any chat it can access. | No automatic reply to the source chat; no notice when a turn ends without speaking. |
| A07 Tools and prompt | `chat` exposes only `list / describe / call`; Pi's `bash / read / edit / write` stay. The Chinese prompt template comes from the maintainer. | The Pi extension is an adapter detail. No tool schemas or product name in the prompt; prompt wording changes need agreement. |
| A08 Storage ownership | SQLite holds business data and credentials; Pi owns its JSONL; workspaces are separate; default root `~/.jarvy`. | `JARVY_DATA_DIR` replaces the whole root. Session files are explicit `sessions/<timestamp>.jsonl`. |
| A09 Model connections | `connectionId` is the key; `provider_name` may repeat; each connection has its own credential and models. | Several accounts per provider. A Bot is given only its current model and credential, in memory. |
| A10 Model switching | Update state after `await setModel()` succeeds. | No connection test or model check, no optimistic display; partial failures are reconciled. Timing changed by A28. |
| A11 Lazy start | `run` starts no Bots; a new Bot picks a model and waits for the first message. | No automatic greeting. |
| A12 Search and memory | The goal is that everything readable can be searched; an index never replaces Pi's own history. | Scope narrowed by A21; full search not built. |
| A13 Product UI | Reuse shadcn/ui; follow Pi Web's model flows; no development notes in the UI. | No placeholder screens. |
| A14 Engineering rules | Adopt the ten [engineering principles](engineering-principles.md). | Domain first, ≤ 500-line files, clear boundaries, isolation, verifiable changes, delete over compatibility. |
| A15 Compact envelope | XML defines chats and members once per batch and refers to them by ID. | Smaller prompts with unambiguous sources ([format](architecture/envelope.md)). |

**Replaced along the way:** listening on `0.0.0.0` by default (now `127.0.0.1`); Bots as configuration with a session per chat (A02/A03); four direct chat tools (A07); replies only to the source chat and `text_delta` as messages (A06); provider type as key and injecting every model of a connection (A09); welcome messages, optimistic switching, connection tests and batch pre-splitting; treating the workspace as an OS sandbox.

## A16 Keep Pi's defaults; discuss new boundaries first

Model requests, retries, compaction and cancellation are left to Pi; Jarvy keeps only message persistence, delivery and serial session use. A new interception or recovery behaviour is proposed with its real scenario first — a transient 503 retry is not the same as replaying a batch that already sent messages or wrote files. There are no unit tests; changes are verified by building and running real flows.

## A17 `auto` thinking is an intent

`thinkingLevel` can be `auto`; the adapter resolves it to a level the model supports, the API reports `effectiveThinkingLevel` and run snapshots store the resolved level. New Bots default to `auto`. **Why:** writing the resolved level back would lose "follow the default" on the next switch or restart. Thinking level changes call Pi's setter without `setModel`. Pi's default level is kept in `infra/pi/thinking.ts` and rechecked on every Pi upgrade.

## A18 Bot History

History stores what a Bot thought, said and did as one table of complete messages, not Pi's event tree. Pi-specific data goes to `extra.pi`; tool call IDs are kept as given. Capture listens after Pi's own entry writer; Pi's JSONL stays Pi's resume source and the two are never synced both ways ([memory](architecture/memory.md)).

## A19 Composite objects and send source

Bot and Chat are complete service-layer objects, not actors. Bot state is `stop / idle / running` with activities. A Bot's message records its source `(historyId, toolCallId)`: the assistant call is saved first, then the send, with the source in the same transaction. The idempotency key uses the History row and call ID, because tool call IDs are not unique across a session. Old messages have no source.

## A20 Hono and visible layers

HTTP uses Hono with explicit routes; the code is `src/web` and `src/server` with `api / service / infra / shared` ([layout](architecture/layout.md)). **Why:** renaming folders does not fix cross-layer calls, so dispatch, prompts, file I/O, credentials and SSE moved with it. Errors are typed, not classified by message text. The Node adapter does not replace global `Request` / `Response`, which Pi uses in the same process. The build enforces the import rules.

## A21 Memory is chat history plus History

No long-term memory store. A Bot searches chats, then reads History by ID with `history.read` (summary or detail, JSON or Markdown, optionally to a file in its temp folder). It is reached through the `chat` gateway for discovery only; data comes from the Bot's Memory and Workspace, and no Bot ID or path can be passed. Detail omits `usage` and `extra`. Formatted strings go to the SDK as is, avoiding double JSON escaping.

## A22 Activity timeline

Bot info shows a two-sided timeline: chat messages left, time centre, History right. What reached the Bot — History's input records (`user`: messages, notices, a task due, Jarvy's notices; `system`) — sits on the left with the messages it sent, and the right keeps its own work, the model's turns and tool results. BotService merges the two sources within the owner's scope; chat items also need read access. Ordering is by time with a fixed tie-break and a cursor of time, type and ID, so pages neither skip nor repeat. Order is not causality; links come only from saved sources. An input reads as what it says rather than as tags: the server reads its own batches back (`envelope-read.ts`) and the activity API sends the result as structure beside the record, the first thing it says in the list and all of it in the details; the interface words it, and the record's text and JSON stay a tab over. Only the server's own vocabulary is read, and anything it can't read is shown as written rather than guessed at. What the Bot is told about where it works is not a chat message, so it reads in the interface's words, the sandbox or the machine's name and whether its tools were unavailable, not in the English written for the Bot.

## A23 No History button on chat messages

The button was an unrequested expansion of the UI and was removed with its state. Sources and the timeline stay.

## A24 Pi 0.99.1

`pi-coding-agent` and `pi-ai` are pinned to 0.99.1. Existing sessions (JSONL v3), History and Codex accounts carry over. New `thinkingLevel` / `nestedCalls` go to `extra.pi`. ChatGPT login needs a stable device ID, stored per data directory in v8 rather than reusing a member ID. Pi now writes the session file at the first user message; Jarvy's recovery rules are unchanged. Pi's shrinkwrap pins `brace-expansion@5.0.9`, which `npm audit` flags; no override is applied until upstream updates.

## A25 Codemode without special handling

Pi's codemode is enabled in its default mode. `chat` behaves the same from a script and directly. Sends from inside a script have no History source rather than a guessed one. When Pi cancels a `bash` inside codemode it reports an error, so the turn is recorded as failed; this is upstream behaviour and left as is.

## A26 Message layout, composer, model auto-configuration

- Bubbles lost `white-space: pre-wrap` (which turned Markdown's newlines into blank lines); `remark-breaks` keeps single line breaks, and spacing is tightened in `jarvy.css`.
- A bare URL ends at the first CJK or full-width punctuation mark (`web/cjk-links.ts`): GFM ends autolinks only at whitespace, so Chinese text after a URL became part of it. Chinese letters inside a URL stay; links written as `[text](url)` are untouched.
- The composer grows with its content up to 130 px, then scrolls.
- Auto-configuration uses only the catalog bundled with the pinned SDK (offline and reproducible; new models arrive with Pi upgrades), never stores where a suggestion came from, and copies compat and thinking format only when the protocols match. compat is checked for shape and size only, since its fields change with Pi ([models](architecture/models.md)).

## A27 `jarvy on` / `jarvy off`

`on` sets up the account if needed, starts `run` detached with output appended to `jarvy.log`, and returns once the server listens. `run` writes `jarvy.pid` (PID, process start time on Linux, URL). `off` sends SIGTERM and waits up to 30 s, without SIGKILL, so shutdown is never cut short mid-write. A stale pid file (dead process or different start time) is removed. The data-directory lock remains the only mutual exclusion.

## A28 Model and thinking switches apply immediately

Supersedes A10's timing. A switch is serialised only with start, stop and other switches; a running turn uses the new model or level from its next request, because Pi reads them before every request and resolves keys when a request starts. If a switch fails mid-turn, the old credential is restored and the turn continues. Run snapshots hold the selection at claim time; History records the model actually used.

## A29 Settings and Bot info redesign

Settings and Bot info share one set of `--jv-*` tokens mapped from the theme. Settings: navigation on the left, providers grouped as custom API / subscription / API key. Bot info: identity, model, persona and 运行 on one page; the activity timeline is its own view (A83 puts them in tabs).

## A30 Cookie name per data directory

Browsers scope cookies by host, not port, so two instances on one host logged each other out. The cookie is `jarvy_session_<first 10 hex of sha256(realpath(data dir))>`; its attributes are unchanged. Upgrading requires one new login.

## A31 Interrupted vs failed

The adapter maps Pi's result: the last assistant message `aborted`, or `error` while the run's `agent.signal` is aborted → interrupted; any other `error` → failed, shown as 「模型请求失败：<reason>」 (at most 300 characters). It uses Pi's public signal, not Jarvy's own flag or error text. History keeps Pi's original record.

## A32 Message IDs are `m<position>`

Message IDs are `m` plus the global message sequence (never reused), keeping the XML short; members, chats and attachments keep UUIDs. v9 rewrites existing IDs and references at startup. Old UUIDs in sessions and History stay as history; there is no mapping table, since no tool takes old IDs.

## A33 The Bot figure

Bots are drawn as one shader in one of six random colours (changeable in Bot info; A76 replaced the three.js block cat this entry first described); uploaded avatars were removed (v10). State (what the figure does) follows the Bot's status; mood (its face) is set only by the Bot. Small avatars are PNG snapshots from one shared off-screen renderer; the floating, draggable cat in a DM is the only live canvas. Running Bots show three bouncing dots in lists. Mood is stored and shown; the `self.mood` tool, whose value enters the system prompt only when the session is created or compacted, is not built yet.

## A34 Attachment preview

Messages show image thumbnails (a smaller copy for a large picture, A80) and file cards. A thumbnail keeps the picture's proportions once its size is known (it has loaded once on the page): as wide as the picture, up to the card's width, at most 320 px tall (260 px on phones), never enlarged; until then it has a fixed height. Shown again, it has that shape before it loads, so the rows around it don't move. The viewer previews images, Markdown, text and static HTML (scripts, frames, external loads and event attributes removed, in a `sandbox=""` iframe with a deny-all CSP), with full-window mode and navigation between a message's files. The backend and page CSP are unchanged: SVG is read as text and shown as a `data:` URL.

Audio and video (webm, mp4, mov; mp3, wav, ogg — by type first, then extension) play in the browser's own `<video controls>` / `<audio controls>`, never autoplaying; the element streams from the attachment URL, nothing is read whole first, and the 1 MB preview limit does not apply. Neither does it to raster pictures, which an `<img>` loads from the same URL; it holds only for what the page reads whole to render — text, Markdown, HTML and SVG. A file the browser cannot decode falls back to download. For seeking (and for Safari, which plays video only from partial responses), `GET /api/attachments/:id` answers a single `Range: bytes=…` with 206 (`bytes=-0` or a start past the end is 416; an end past the file is cut to its last byte; several ranges or a malformed header get the whole file), after the access check. It sends the file's own `Content-Type` only for a fixed list of media types — `video/webm`, `video/mp4`, `video/quicktime`, `audio/mpeg`, `audio/wav`, `audio/x-wav`, `audio/ogg`, `audio/webm`, `audio/mp4` — and `application/octet-stream` for everything else; `nosniff` and `Content-Disposition: attachment` stay. Every other API response is `no-store`, but an attachment's contents never change under its id, so it goes out `private, max-age=31536000, immutable`: this browser keeps it, and a picture shown again — switching back to a chat or thread, the preview — is not downloaded again. It also goes out with `Vary: Cookie`: a kept copy is used only with the session cookie it was fetched with, so once that cookie is gone — signed out, or expired after 7 days without signing out — the browser asks the server, which refuses; this holds over plain HTTP on a LAN too. Signing in again downloads each picture once more. Signing out also answers `Clear-Site-Data: "cache"`, which empties the kept copies where browsers honour it (HTTPS or this machine).

## A35 Running HTML with scripts

HTML with scripts shows a notice (script count, external hosts) and runs only after confirmation, every time. `GET /api/attachments/:id/run` serves it with its own policy — `sandbox allow-scripts`, permissive `default-src`, no forms, framing by self only — and no `X-Frame-Options`; every other response keeps the strict policy. **Why an endpoint:** `srcdoc`, `blob:` and `data:` documents inherit the page CSP. The document is an opaque origin: no cookies, no readable API responses, mutations rejected. It can still reach the network.

## A36 `messages.ask`

A blocking question card: 1–6 options, multiple choice, free text, dismiss. The answer is stored on the question message and creates no new message, which would interrupt the waiting turn. A new message, cancel, stop or restart marks the question ignored and interrupts the turn; later answers get 409. While waiting, the Bot's activity is `asking`. No secrets input, forms or timeouts.

## A37 Channel groups, channels and threads

**Why:** one group chat per project limited concurrency and mixed everything together. Information is organised as channel group → channel (with a notice) → thread ([channels](architecture/channels.md)).

- Unchanged: one session per Bot (A03), transactional deliveries (A04), new deliveries interrupt (A05), Pi untouched.
- People and Bots are equal participants. In channels and threads only @-mentioned members get a message; @ comes from the text; names are unique.
- One read position per member per chat, shared by people and Bots; a Bot's delivered messages are not its unread.
- For a person, what the open chat shows counts as read only while Jarvy is in front: its tab shown and its window focused (fish m3216). A window left behind others or on another screen keeps messages unread, so the count, the sidebar dot and the desktop client's taskbar number stay until the person comes back.
- Threads are chats tied to a channel and a root message, with access inherited from the channel; following affects only unread.
- One DM per pair of members. Channel messages are flat rows; DMs keep bubbles and the floating cat.
- Supersedes A01's DM-only scope.

## A38 More for Bots

- **Subscribing** to a channel or thread delivers every new message there, each one interrupting. Subscriptions belong to the Bot and are listed in its Bot info.
- Bots may create channels, edit name, topic and group, add members, and manage groups; removing members and deleting stay with people. Supersedes A37's people-only rule.
- Bots can DM any member by name, including other Bots. The owner reads Bot-to-Bot DMs but cannot write in them.
- `messages.read` gains `around` and unread-only reading, and outputs names; `messages.search` can search every readable chat.

## A40 Timeouts and compaction

**Why:** at about 490k tokens a single request took longer than Pi's 300 s idle timeout, compaction (which reads the whole session) timed out too, and every turn failed. Pi's request timeout is set to 900 s (`httpIdleTimeoutMs`). Node's global undici dispatcher, which the Pi CLI configures but the SDK does not, also gets 900 s header and body timeouts (`infra/pi/http.ts`, mirroring Pi's `configureHttpDispatcher`; `undici` pinned to Pi's version). Compaction follows the model's window and Pi's own triggers, but keeps more room for its summary than Pi's 16k default (`compactionReserve`: never below that default, up to a quarter of a small window, 13% of a large one, at most 64k). Pi gives the summary 80% of that room, thinking included; with 16k a Bot thinking at `max` ran out before finishing a summary, every compaction failed, and the context filled until a turn had a single token left to answer with (10/13). The price is compacting up to about 50k tokens earlier. Compaction start, end and failures are logged. Risk: near a full window a single request may still exceed 900 s.

## A41 Delivery pipeline

Three layers ([delivery](architecture/delivery.md)):

- **Message sources** (`service/chat`) report events: messages, reactions, new notice or summary versions.
- **Routing and delivery** (`service/delivery`) decides recipients and reasons, maps kind × reason to `interrupt / queue / digest` through one policy table, and writes the inbox in the same transaction as the fact.
- **Handling** looks only at urgency. A Bot aborts and re-prompts, steers or wakes, or waits. A person's sidebar shows red counts, hint lines and the tab badge.

Further decisions:

- People and Bots are routed, prioritised and stored the same way.
- Policy: messages (DM, @, reply, subscription) interrupt; reactions and new notice / summary versions are queued, and the editor is not told. This supersedes A37's "attach once to the next batch". New versions are a digest since A77.
- Storage holds no routing rules. `bot_pending` and `bot_notices` become one `inbox` table (v16). Deliveries fall in three categories — chat messages, chat activity, system notices — and system notices name no chat (A61).
- Unread stays state (read positions), not an event.
- **Person side** (in the style of Feishu): red count and preview for interrupts; a red 「[有人@我]」 prefix while an @ or reply is unread; queued events only as the hint line, cleared on opening the chat; channel rows on two lines; tab badge and 「(N)」 title counting interrupts only.
- **Mute** is a per-recipient override: DMs and subscriptions in a muted chat (a thread follows its channel) are queued instead of interrupting; @ and replies still interrupt. It applies to Bots too; only people have a way to set it so far.

## A42 Reactions toggle, and the tool says which way

Marking a message with an emoji is a switch: asking for a mark the actor already has takes it off, and asking to take off a mark it does not have puts it on (from the UI's reaction row, `messages.react`, and `PUT /messages/:id/reaction`). The tool result says which happened — `marked` / `unmarked` plus a short note — so a Bot can tell "I marked this" from "that mark came off", which is what the state marks in the prompt (「收到」「在办」「办好」) depend on. A39 still holds: one mark per person per emoji, and a mark is queued to the message's author. Restarting or editing a message does not touch marks.

- A reply quotes a message in the same chat and **counts as @-ing its author**.
- Reactions: a row of answers plus every emoji (A78), one per person per emoji. A reaction is delivered to the message's author as a queued notice: it wakes an idle Bot and is steered into a running turn, never interrupting. Each is told once; removing it first withdraws it.
- Pins are per member and put a chat first in its group.
- Deleting a Bot is a soft delete: it stops, its DMs, memberships, subscriptions, session and History go, its channel messages stay under 「名字（已删除）」, its name is free again, and its workspace is kept unless chosen otherwise.

## A43 `bots.list`

A read-only chat tool that lists every Bot with its run state, so a Bot can tell whether another one is busy, waiting for someone, stopped or failing before it hands work over or waits for a reply.

- Rows: `name`, `self`, `status` (`stop / idle / running`, the existing three; no separate "stopping"), and while running `activity` (`reasoning / texting / tool_calling / asking`) and `chats`, the chats of the messages the current run is handling. `error` is the latest run's public `bot_runs.error_code`, present only when that run failed. Self first, then by name; deleted Bots are not listed.
- Every Bot sees every Bot's name and state; the tool description says so, so it is not treated as private. The one filter is that chats the caller cannot read appear only as a count (`otherChats`), never by title.
- No connection, model, credential, run ID or context usage. There is no `owner` field: all Bots belong to the one person, and people see state in the UI.
- It offers no operations. Restricting who may act on which Bot is left to multi-user support.

## A44 Partial quotes

A person can quote a passage of a message, several per reply, each shown as a tag that jumps back to its source. Messages store quotes as structure; only delivery to a Bot turns them into text.

- **Storage**: a message carries `quotes`, each `{ source message, its sender, the quoted text }`, in a `message_quotes` table (schema v17); the source reference is cleared if that message goes, the text and sender stay. The content marks where each quote sits with `[[q1]]` … `[[qN]]`, by position.
- **The quoted text is a snapshot, not character offsets**: people select rendered text, which does not map reliably back to Markdown positions, and a snapshot still reads when the source is no longer visible.
- **Sending** (`POST /chats/:id/messages`, `quotes: [{ messageId, text }]`): at most 10; every marker matches one quote and every quote is marked; the source is in the same chat, or is the thread's root when sending in a thread, and readable by the sender; the text is part of the source, compared ignoring whitespace and Markdown markup. Anything else is a 400. A message without quotes is not checked for marks, so text that merely looks like `[[q1]]` stays text. Copies to the channel (`alsoToChannel`) keep the quotes. Being quoted does not notify the source's author (unlike a reply).
- **Interface**: on desktop, selecting text in a message offers 「复制」 and 「在回复中引用」; the composer shows each quote as a removable tag 「名字：开头…」 on its own line, and it belongs to the chat's draft. In a message the tag jumps to the source and highlights the passage, or the whole message when the passage cannot be found, or says the source is gone; a source in another chat (a thread reply quoted in a copy to the channel) opens where it is. Phones show and follow quotes but do not create them yet.
- **Delivery to a Bot**: each marker becomes a quote line `> 名字（m123）：片段` (without the ID when the source is gone); over 200 characters keep the first 120 and the last 60 around 「……」. The same expansion is used wherever a Bot reads messages (`messages.read`, batches). History and storage keep the structure. Sidebar digests show the passage in 「」.
- Not covered: Bots creating partial quotes, quoting across chats, quoting attachments, quotes inside quotes.

## A45 Interface languages; English toward the model

Jarvy is for people in any language. The interface comes in Chinese and English, more can be added, and everything the model reads from Jarvy itself is English.

- **Interface**: every user-facing string goes through `t(key, vars)` from `web/i18n/`, with one dictionary per language (`en`, `zh`) and no i18n library. English is the reference; a build check fails when a key is missing from any dictionary or a string with CJK characters is left in a component.
- **Choosing the language**: on first visit from the browser's languages (`zh*` gives Chinese, anything else English); 设置 → 通用 switches it (with the theme), and so does a small switch on the login page; the choice is remembered in this browser. Dates and numbers are formatted with `Intl` for that language; `<html lang>` follows it.
- **Server messages**: the server does not word the interface. A failure a person can meet is thrown with a stable snake_case `code` (and `params` for the values its sentence needs, e.g. `discovery_http` → `{ status }`); its message is English, for logs and the model. The API answers `{ error, code?, params? }`, a Bot's status carries `errorCode` / `errorParams`, and `web/errors.ts` words each code; a build check keeps that table and the server's codes in step, both ways. Without a code the interface shows the server's English for a 4xx and a generic sentence for a 5xx.
- **Data the server writes**: previews go out as structure (content and quotes) and the interface words them. A title the server stores is language-neutral — the first message's text or file name, quotes as "passage", `A · B` for a DM between two Bots, `""` for an untitled DM (v18 turned the old 「新对话」 placeholders into `""`). Titles that already exist stay as written. Nothing else the server writes is worded either: `POST /bots` needs a `name` (the interface offers the first free 「新 Bot」 / "New Bot", … in its language), and the provider catalog has no display groups (the interface groups by `authType`).
- **Toward the model, English**: the system prompt, tool descriptions and schemas, envelope notes and tool results are written in English. The prompt tells a Bot to answer in the language of the person it is talking to (in a chat with several people, the language the chat is held in). What people write — Bot personas, notices, summaries, messages — is never translated.
- **Migration**: in batches, each merged to main as soon as it is done, so other work never waits on a long-lived branch. New interface code uses `t()` from the first batch on.

## A46 Bot usage

Bot info gains 用量: token use and cost per model for one Bot, for today, 7 days, 30 days or all of it.

- No new capture: Pi's per-call `usage` (tokens and cost from the model's configured price) is already in History, and the page sums it on request. On the largest History so far a 30-day sum takes about 11 ms, well under the 200 ms at which a summary table would be worth a schema change.
- One row per provider and model: calls, input, output, cache read, cache write, cost; a total below when there is more than one model.
- A model none of whose calls had a price shows 「未配置价格」, never $0; the total's cost leaves such models out and says so.
- Days start at midnight in the browser's time zone; the client sends the start time.
- Per Bot here; the total across Bots is in Settings (A81).

## A47 The live turn

While a Bot runs, the page showing its DM acts the turn out: the cat moves with what it is doing, a dialogue beside it says the thinking, the model's own text and the messages, and opening it shows the steps so far. Until now only a status word (`reasoning`, `tool_calling`) and the activity history afterwards showed what a Bot was doing.

- **Kept in memory, per Bot**: the running turn only, dropped when it ends — what it did is in History. No database change, no extra log, no history of turns.
- **Structure only, worded by the interface**: the server sends step kinds, tool names, a file or the head of a command, output head and tail, and a chat as `{ id, type, title }` (a DM named after the other member). Sentences come from `t()` (A45), so 「在读 ThreadPane.tsx」 follows the interface language.
- **Nested calls**: a codemode script's `read` / `bash` calls carry `parentToolCallId`; they are kept and shown indented under the call that made them.
- **Bounded**: 300 steps (the oldest finished ones dropped, never a running one), the latest 4,000 characters of each thinking or text block, 1,200 characters at each end of an output, 300 for an input summary.
- **Its own SSE stream** (`GET /api/bots/:id/live`, owner only, connected while the DM is open): a snapshot of the turn so far first, then patches batched every 100 ms (a step whole, streamed text appended, a dropped step). A slow reader is disconnected and reconnects from a snapshot, as on `/events`. Not a broadcast: nobody else's page is woken.
- **Four looks** in the dialogue: a thought bubble for thinking, a frameless murmur in brackets for the model's own text (which nobody else sees) — both hold all of the step's text, up to 12 lines (6 on a phone), scrolling and following the newest words unless scrolled back; while the pointer is on the dialogue or it is scrolled back, the next step waits — a named speech box for a chat-tool message (with `→ #chat` when it went elsewhere), a pill for tools and for how the turn ended. A message sent elsewhere turns the cat; a question tilts its head — and is answered on its card in the transcript, not in the dialogue.
- **Facts drive the motion**: read and the looking chat tools hold a page, edits and commands type, compacting yawns, retrying fidgets, a failed step is dizzy and shakes, a turn over 20 s that completes is happy and stretches. The base mood is the stored one; `self.mood` is still to come.
- **After a turn** the 「done」 line stays 6 s and fades; a click on the cat within 10 minutes brings it back, otherwise it opens Bot info as before.
- **The prototype stays**: `?npc=demo` plays a scripted turn and shows the toolbar (replay, base mood, one button per state); it needs no server and does the README's pictures.


## A48 The agent Bot

The Bot created at setup (Jarvy by default) is the owner's agent: it helps a new owner get started and helps run Jarvy itself — building and adjusting the Bot team, their models, usage, and clearing things away.

- **Which Bot**: the setup Bot always has the same id, and that id is the agent; nothing is assigned or stored. It can be renamed, stopped and started like any Bot, but not deleted (`agent_undeletable`). If it is missing at startup (deleted before this version), it is created again with that id: named Jarvy (Jarvy 2, 3… if the name is taken), no persona, no model.
- **What only it can do**: its `chat` gateway lists more tools; other Bots don't see them, and a call from them is an unknown tool.
  - `bots.create` (name, description, persona, model, thinking) and `bots.update` (the same fields, for any Bot, itself included); `bots.start` and `bots.stop` (not itself); `bots.usage` (A46); `models.list` (connected models and their thinking levels, never credentials).
  - Adding connections, keys and logins stays with the owner in Settings until a way to enter secrets that never passes through a chat exists.
  - Deleting: `bots.delete` (not itself), `chats.delete` (a channel it is in), `chats.removeMembers`, `sections.delete`. Each first posts a confirmation card in a chat the owner is in: the agent writes the question and the two button labels in the owner's language, and the deletion runs only if the owner picks the confirming one; declining or dismissing the card changes nothing. The card is a step of the tool, not a rule in the prompt. A confirmed deletion runs as the owner, so the channel layer's "only people remove members or delete" stays as it is.
- **Bots are told what changed**: when the agent changes another Bot's name, description, persona, model or thinking, or starts or stops it, that Bot is told with its next batch (a `digest` delivery: it is not woken for it), as `<change>` entries with the new value; a persona isn't repeated, it is already in the prompt. Since A61 these are system notices: no DM between the agent and the Bot is opened for them, and the note says to ask the agent with `messages.send`. The welcome is one too: no chat is named, and the agent writes to the owner itself.
- **Prompts**: `bots.list` marks the agent (`agent: true`) and says what to ask it for; its own prompt gains a short section on its role (guide the owner, build their Bot team, confirm before deleting). All of it is English (A45).
- **Onboarding**: the first time the agent has a model — normally when the owner picks one in its DM after setup — an `onboard` delivery goes to the agent in that DM, and its turn welcomes the owner and asks what they want to get done (a software project, writing, research, …). The browser sends its interface language with the model choice, and the request asks for the welcome in that language. It happens once: a setting records it, and on upgrade an agent that already has a model counts as onboarded.
- **Interface**: the agent's DM is always on top of the DM list; its Bot info has a short section on what it does for the owner, and its row menu has no delete. Its avatars wear a crown once they are 30 px or more (the DM list, messages, the rail, Bot info, its DM); below that it would be a speck (A76).
- **Storage (v19)**: a `settings(key, value)` table (first key: when the agent was onboarded); `inbox.kind` gains `onboard` and `change`, so the table is rebuilt with its rows.

Why: the setup Bot already has a fixed id that survives renaming, and keeping it undeletable leaves nothing to keep in sync. A model can skip a rule in its prompt but not a step in its tool, so confirmation lives in the tools. Connections stay out until keys never have to pass through a chat.

## A49 Pi 1.2.0 and the online model catalog

- `pi-coding-agent` and `pi-ai` are pinned to 1.2.0 (supersedes A24's version). Sessions (JSONL v3) carry over both ways; History, credentials and Codex accounts are unchanged. Pi now brings `pi-agent-core` (its agent loop), which stays behind `infra/pi` like the rest. Pi no longer ships a shrinkwrap and pins `brace-expansion` 5.0.12 itself; `npm audit` is clean.
- Auto-configuration and the provider list read the model catalog with pi.dev's overlay (supersedes A26's bundled-only catalog). Jarvy fetches pi.dev's catalog at most every 4 hours (on a timer and when a connection is opened since A62), keeps it in the data directory, and falls back to it and to the bundled catalog when offline; `PI_OFFLINE=1` turns the fetch off. Pi's own overlay only refreshes providers that have a credential, so the catalog fetches the whole list itself, in the same shape. Entries newer than the SDK can carry fields it ignores, so the overlay brings models released between upgrades, not new request features.
- Pi renamed the Azure provider from `azure-openai-responses` to `azure`. Saved connections are not migrated: an Azure connection made before has to be created again.
- Codemode's own description is shorter and its errors say how to recover; Jarvy's tools and prompts are unchanged.

## A50 Work environments

A work environment is where a Bot's file and command tools (`bash`, `read`, `write`, `edit`) run; the Bot itself — its session, model calls and chat tools — always runs in Jarvy.

- **Kinds**: a Bot's sandbox (a Docker container Jarvy creates with the Bot; kind `computer` in the code), the owner's computer (the machine running Jarvy), later SSH hosts and VMs. The interface calls them 工作环境 / work environments, and the two defaults 沙箱 / Sandbox and 你的电脑 / Your computer.
- **Who may use what**: environments belong to people. A Bot may use its sandbox, its default and what its owner granted it. A grant is given once and lasts until revoked; there is no confirmation per switch. Only the owner grants, in Bot info, not the agent Bot; the owner's computer and SSH machines (A57) can be granted, and Bots ask for a machine on a card (A57).
- **Two words**: the workspace is the Bot's own folder, which it never shares and which tells people where its private, lasting files are; a work environment is where its tools run. A Bot's default is one of two kinds, its sandbox, which Jarvy makes and manages (a container, later a VM), or the owner's computer; external environments the owner adds in Settings, so far SSH hosts, are temporary places it is granted and switches to, never a default. The owner may also grant their computer to a Bot whose default is its sandbox.
- **The current environment**: each Bot has one, like a working directory one level up. A chat tool switches it (`environments.list`, `environments.switch`; `environments.request` comes with the card); it stays until switched back, and the tools' directory becomes that environment's directory. Commands already running finish where they started. Each batch ends with where the Bot is now, while the system prompt describes its default and stays the same, so a switch keeps the prompt cache. A switch the Bot makes is a tool call in its History; what the owner changes is a delivery (A41) of kind `change`, a system notice about no chat (A61): a move of a running Bot (reason `move`) interrupts its turn like an @, and a Bot not running, or a change of access alone (reason `owner`), hears of it with its next batch.
- **Layering**: `shared/environment.ts` is Jarvy's own interface (run a command with streamed output, read, read the first bytes, write, make a directory, check a path, close). `infra/env/` is the only code that uses pi-env and the Pi Durable pieces it is built on; `infra/pi/` gives Pi's tools operations on the interface and keeps their paths inside the environment. Who may use what, switching and attachments live in the service layer. `check-boundaries` enforces the split, as for Pi in `infra/pi/` and SQLite in `infra/storage/`.
- **Execution**: on the owner's computer, Pi Durable's `NodeExecutionEnv`; elsewhere pi-env's daemon, started inside the target (`docker exec -i`, `ssh`), whose results match `NodeExecutionEnv` running there. One connection per Bot and environment carries many requests at once; Jarvy closes every environment on shutdown. Only the owner's computer receives the host's environment variables. A dropped connection stops running foreground commands; background processes a Bot started survive.
- **A Bot's directory** (`bots/<id>/`): its session files and History stay on the machine running Jarvy and never enter an environment. Its `workspace/` is the Bot's directory on the owner's computer and is mounted into its sandbox as `/workspace`, where it runs with the owner's user and group ids.
- **A Bot's sandbox**: a container from an image Jarvy builds locally from the Dockerfile it ships (Playwright's Ubuntu image with its browsers and package, git, Python, build tools, CJK fonts; one image for every Bot, stored once, so it holds what most Bots need and Bots install the rest), run as a non-root user with passwordless sudo inside it, so the Bot can install software, whose home is the mounted workspace, so its settings stay with it, and with the daemon mounted read-only. Created with the Bot and kept running until the owner stops it, since stopping, releasing and resetting are destructive and the owner's to do, each asking first; a stopped one starts again with the next tool call; resettable (what was installed goes, `/workspace` stays); deleting the Bot removes the container and asks, as before, whether to keep the workspace. Containers outlive a Jarvy restart. Without Docker, new Bots get the owner's computer. Existing Bots keep the owner's computer; the owner can move any Bot between the two in Bot info.
- **Attachments belong to the backend**: messages carry an attachment's id, name, type and size, not a host path. `files.get` puts one into the current environment and returns its path; `files.view` gives an image or text to the model directly; sending takes the file from the current environment.
- **Storage (v20)**: `environments` (owner, kind, name, connection, directory) and `environment_grants`; a Bot gains its own and its current environment.
- **Postponed**: isolation strength (the docker group is root-equivalent), VMs, quotas. SSH machines came with A57.

Why: Bots shared the owner's identity and every file it can reach, and interfered with each other through packages, ports and disk; work on other machines needs the same tools there. The trial ran a Bot's tools in a container over one pi-env connection: 2 ms a command against 47 ms for a fresh `docker exec`, twenty commands at once in 1.05 s, ~600 MB/s for large files with small requests still answered in milliseconds. Pi's tools already take pluggable operations, and with Pi 1.2.0 (A49) pi-env adds 18 MB. Built in steps; step 1 puts every Bot's tools on the interface, on the owner's computer.

## A51 HTTPS beyond this machine

Jarvy serves HTTPS itself whenever it listens beyond this machine. Plain HTTP from another machine is an opt-in that the interface warns about. It is the first step of the secrets work: a value typed into a card must not cross the LAN in plain text, and neither should the login password, model API keys and conversations, which did so far.

- **Certificates**: Jarvy makes its own root the first time (ECDSA P-256, ten years, may only sign server certificates). The root signs a server certificate for 397 days, the most Apple and browsers accept. That certificate covers this machine's name and `<name>.local`, `localhost`, the loopback addresses, the host given and the LAN interfaces' addresses, leaving out containers, VMs and proxy tunnels. It is signed again at start when it nears its end or misses an address, so devices trust the root once. Written with Node's crypto, so there is no new dependency. The keys are 0600 files in the data directory; they will be encrypted with the secrets' master key when that exists.
- **One port, both protocols**: the first byte of a connection tells a TLS handshake from plain HTTP, so addresses and bookmarks keep their port. The HTTPS session cookie is `Secure` and named apart from the plain one, which browsers would otherwise refuse to set.
- **Plain HTTP**:
  - From this machine, by any of its addresses, it is always served. Browsers count `localhost` as a secure context, the upgrade scripts and `jarvy on` talk to it there, and tools here that use the LAN address keep working.
  - From another machine it gets a 308 to HTTPS, unless the owner turns on "Allow HTTP access" in Settings → Network (stored as the `allow_http` setting, effective at once).
- **Warning**: any page that is not a secure context shows a lasting banner above the login page and the app, with a link to HTTPS. TLS added by a reverse proxy counts as secure.
- **Trust**: Settings → Network (its own tab) lists the HTTPS addresses, offers the root (also public at `/api/connection/root.crt`) with its SHA-256 fingerprint, and gives steps for Mac, Windows, iPhone and iPad (install the profile, then turn on full trust) and Android. A device without it gets the browser's warning once.
- **Only on this machine** (the default `127.0.0.1`): nothing changes; no certificate is made.

Why: encrypting only a secret inside the page protects nothing against someone who can change the page, and browsers give plain-HTTP LAN pages no WebCrypto, clipboard or notifications. A reverse proxy stays possible, but most owners won't set one up, so the default has to be safe.

## A52 Secrets

Secrets are the owner's assets, like model connections and environments: kept in Settings, granted to Bots, never shown in plain text again, and used without their values reaching the model. They are built in steps; this records what is in place.

- **Kinds**: *values*, such as tokens and passwords, named `UPPER_SNAKE` so Bots can refer to them; and *SSH keys*, one per Bot (the kind exists in the schema; keys come later).
- **Master key**: a random 256-bit key in a file readable only by the owner, in the user's config directory (`$XDG_CONFIG_HOME/jarvy` or `~/.config/jarvy`, `%APPDATA%\jarvy` on Windows), named by the installation. It sits outside the data directory, so a copy or backup of the database or the data directory doesn't carry it, and Settings shows where it is so it can be backed up. It is made the first time something is sealed. A system keychain can hold it later; the machines Jarvy runs on today have none to rely on.
- **Sealing**: AES-256-GCM, a fresh IV per value, bound to where the value is stored (`secret:<id>`, `credential:<connection id>`, `tls:<key name>`), so a sealed value copied to another row doesn't open. People and logs see an 8-hex-digit HMAC fingerprint instead of a hash anyone could test guesses against.
- **What is sealed**: secret values; model credentials (`provider_credentials`, which migration v21 seals in place); and the private keys of Jarvy's TLS certificates (A51), sealed and the plain files removed at the next start.
- **Storage (v21)**: `secrets` (owner, name, kind, the Bot an SSH key belongs to, description, sealed value, fingerprint, times), `secret_grants` (secret, Bot, `always` or `once` with its run, who granted it) and `secret_uses` (secret, its name, Bot, time, how — `command` or `ssh_sign` — environment, History id and tool call, and what ran with placeholders). Uses outlive the secret. Deleting a Bot removes its grants.
- **Settings → Secrets**: add a secret (the value is masked unless shown), change its description or replace its value (never shown again), choose which Bots can use it, see its recent uses, delete it after confirming in place. A value that doesn't open under this installation's key is marked and has to be entered again; so do model credentials, whose connection then reports it.
- **Asking**: `secrets.request {chatId, name, purpose}` posts a card in a chat with the owner and waits, as `messages.ask` does (A36). The owner enters the value on the card (masked unless shown) or uses the saved one, and allows it until revoked or only for the Bot's current run, or declines. The value goes to its own endpoint, never into a message, and the secret is saved and granted before the card settles. The card warns when the page isn't on HTTPS and when a value is short. `messages.ask` points to it instead.
- **Using**: `secrets.list` gives a Bot the names and descriptions of the secrets granted to it, never values (since 11-09, every secret of the owner's, with whether it may use it: see "Seen, not granted"). The model writes `{{secret:NAME}}` in a `bash` command; before it runs, Jarvy turns each into `${JARVY_SECRET_NAME}`, quoted for where it stands, and passes the value in that command's environment only, in every environment. A quoted heredoc would keep the placeholder literal, so it is refused; `write` and `edit` content is never filled in; a name without a grant fails the call, naming `secrets.list`. Each use is recorded with the command as written.
- **Masking**: every value the owner keeps, and its JSON-escaped, URL-encoded, XML-escaped and base64 forms (three alignments, standard and URL-safe), is replaced with its placeholder in tool results before Pi keeps them (nested codemode included), in command output as it streams, in every batch a Bot receives and in the arguments of its Jarvy tools. A person's own stored message is unchanged; images can't be masked.
- **Prompt**: a "## Secrets" section: never ask for passwords, tokens or keys in the chat; `secrets.list`; placeholders in bash, handed over through a program's environment where possible; `secrets.request` for a missing one.
- **Bot info › 授权** (11-09): the secrets and SSH machines granted to a Bot, in one tab after 环境, each kept like a channel's members: the granted ones with ✕, and 添加 opening a search over the rest, so granting is a step of its own and taking back is one click. The machine switches left 环境 for it.
- **Seen, not granted** (11-09): a Bot saw only what was granted to it, so it couldn't know that the owner already kept the token it needed and asked for a new one by a guessed name. `secrets.list` now lists every secret of the owner's with `granted` (and `until` for this run only); the placeholder of one it may not use isn't filled in, and the call says so. It asks for one with `secrets.request` and that name, and the card only asks the owner to allow it. Names and descriptions are seen by every Bot; values, as before, by none.
- **Categories & extensible typed fields (v36)**: `secrets` adds `category` (`login` | `api_key` | `database` | `other`, default `other`) and `fields_json` (up to 16 structured fields per secret, each configuring `secret: boolean`). Built-in category templates surface tailored public fields (`login`: website + username; `api_key`: service URL; `database`: host + port + database + username; `other`: none), while owners and Bots can add arbitrary custom fields marked public or secret. Secret fields are independently sealed with AES-256-GCM (`secret:<id>:<key>`), automatically included in `Masker`, never returned in plaintext, and resolved in `bash` via `{{secret:NAME.FIELD}}` (`JARVY_SECRET_<len>_NAME_FIELD`), reusing the parent secret's grant and audit trail. Consistent with "Seen, not granted" (A52/A57), `secrets.list` (with `query` and `category` filters) exposes category, public field values, and secret field placeholders, and `secrets.request` / `SecretRequestCard` let Bots pick a category and suggest fields. Settings → Secrets adds category filter pills, search, clickable/copyable field chips, and a per-field Secret/Plain toggle editor.
- **Limits**: a Bot whose tools run on the owner's computer shares the owner's user and could read the key file; only sandboxed Bots are kept out. Losing the key file loses the secrets and model credentials, not the rest of the data. Masking stops accidents, not a Bot that transforms a value on purpose; an expanded value shows in the arguments of programs a command starts.

Why: Bots need tokens and keys for real work (git hosts, registries, APIs). Pasting them into chat put them in messages, sessions, History, logs and every later model call, and the model API keys lay in the database in plain text.

## A53 Unread in send results

`messages.send` and `messages.ask` tell the Bot when the chat it just wrote to has messages it hasn't read (A53). Only @-mentions, replies, DMs and subscriptions are delivered (A37, A41); everything else in a channel or thread the Bot sees only if it reads, so it could answer past what had just been said there.

- **What counts**: the chat's unread count for the Bot (A37): others' messages after its read position that were not delivered to it. Delivered messages arrive in a batch anyway, so they are not counted twice.
- **Taken before sending**: posting moves the sender's read position to its own message, so the count is taken just before; afterwards `unread=true` would find nothing. The note therefore points to `messages.read` with `after`, the read position from before.
- **Where**: the result gets `unread` (the count) and that note, only when the count is above zero. No message text, so results stay small. `messages.ask` adds what came in while the card waited.
- **Threads count themselves**: a thread reply reports the thread, not its channel; the channel's unread comes with the next batch's tail.
- **A reminder, not a block**: sending still succeeds. Bots often send twice in a row (progress, then the result), and a refusal would only add a read before every resend.

Why: the Bot learns about the gap at the moment it acts in that chat, at the cost of one count per send.

## A54 Context usage from the model

Bot info's context figure is the size the model itself reported with its latest reply (`infra/pi/context.ts`, the `usage` of the last assistant message on the session's current branch), not Pi's `getContextUsage()`, which estimates characters divided by four and reads about half the real size for Chinese, code and JSON.

- **Unknown, not zero**: before the first reply, and after a compaction until the model reports again, the figure is unknown; it is never shown as 0 %.
- **Stale**: Pi records a `context_edit` when it drops a failed request before retrying or compacting. After that the figure stays from the last successful reply, with a warning icon in Bot info that explains on hover or tap.
- **The window** still comes from `getContextUsage()`; only the size is reported usage.
- **Errors and aborts** are skipped when looking for a reply to report, so an error reply's usage never becomes the figure.

## A55 Skills for the agent Bot

Jarvy ships skills: guides for a kind of work the agent Bot (A48) helps the owner with. The first, `dev-team`, is how to run software development with a team of Bots in Jarvy — forming the team, splitting roles, organizing channels, using threads and keeping channel notices.

- **Files**: one folder per skill under the package's `skills/`, each with a `SKILL.md` that starts with `name` (lowercase words joined by hyphens, the folder's name) and `description` between `---` markers. A file without both is skipped with a warning (`infra/files/skills.ts`).
- **In the workspace**: each time the agent Bot starts, Jarvy writes them into its workspace as `skills/<name>/SKILL.md`, replacing what is there, so an upgrade brings the new text and edits don't last. Its tools read them there in any work environment, the sandbox included, where the workspace is the Bot's home. (A84: read with `skills.read` instead, no longer copied.)
- **In the prompt**: the agent Bot's prompt lists each skill's name, description and file, and says to read the file before such work and to propose plans from it for the owner to confirm. The text itself is read only when the work calls for it.
- **Not Pi's skills**: Pi's skill discovery and its prompt section stay off (`noSkills`, A49); nothing on the machine is picked up. Other Bots have no skills; the owner can't add any yet.

Why: a guide that is read only when needed keeps the prompt short, and a file in the workspace reaches the Bot wherever its tools run, without a tool of its own. Plans stay with the owner because a team and its channels are theirs to decide.

## A56 A changed system prompt is told, not swapped in

Changing a Bot's name, description or persona, its skills or its workspace changes its system prompt. A system prompt that changes mid-session makes the model read the whole conversation again at full price, since providers cache a prompt from its start. So a running session keeps the system prompt it has and is told what changed.

- **Parts**: the prompt is built in named parts (`service/bot/prompt.ts`), so a change can say where it is.
- **Told once**: before each batch the session compares the live prompt with the newest version the model knows. A difference goes into the batch as `instructions_changed`: the changed parts and, per part, the changed lines with two lines of context, at most 40 lines; a longer change is told as the changed parts' new text. At most 8000 characters either way. The next change is measured from what was told.
- **Taken up**: the live prompt goes out when a session starts (a new session, a restart of Jarvy), after the model or connection changes, and after a compaction. In each case the provider has nothing cached for this conversation anyway.
- **Not by time**: a provider's cache also expires after minutes without requests, but providers don't report when, so idle time doesn't count.
- **In memory**: what the model knows is kept in memory only. After a restart the session starts from the live prompt.
- **Not covered**: tool definitions and the skill files themselves are outside the prompt text; changes to them are not handled here.

Why: a persona edit should cost a few lines in the next batch, not a full-price read of the conversation, and the model should know the change at once instead of finding it in an unannounced new prompt.

## A57 SSH machines

The owner adds machines over SSH as work environments (A50) and grants each to the Bots that may switch to it. Jarvy logs in with a key it makes for each machine; Bots never see a password or key.

- **One key per machine**: an ed25519 key pair made with `ssh-keygen` when the machine is added; its public half goes into the user's `~/.ssh/authorized_keys` with the comment `jarvy-<machine id>`, and its private half is sealed under the master key (A52). Per machine, so deleting one takes away exactly that access and nothing else.
- **The password once**: the owner types the login password where machines are added (the Environments page, A89) or on a Bot's card; it installs the key over one `ssh` login (through an askpass helper reading it from that process's environment) and is dropped. The machine is saved only after a login with the key succeeds; if a later step fails, the key is taken off again. Machines that refuse passwords wait for a later way in (pasting a key, an existing key).
- **Host keys**: scanned before the password is asked for and shown as fingerprints to check against the machine; the accepted keys are kept with the machine and checked strictly, in Jarvy's own known-hosts file under a per-machine alias. A changed key is refused until the owner checks it on the machine's page and accepts the new one. The owner's `~/.ssh/config` and `known_hosts` are not read, so a machine is reached exactly as it was added.
- **Asking on a card**: `environments.request {chatId, host, user, port, directory, name, purpose}` scans the host and posts a card in a chat with a person; the owner checks the fingerprint and types the password, or declines. The tool waits like `messages.ask` (A36) and returns the machine's id to switch to. The password goes to its own endpoint, never into a message. A machine already added needs only Allow; one the Bot may already use returns at once. `secrets.request` no longer names machine logins; the Work environment section names `environments.request`.
- **Working there**: a switch connects first and checks the start directory, so a Bot that can't get there stays where it was. Files Jarvy writes for the Bot (long outputs, chat files) go in `~/.cache/jarvy/<bot>/` on the machine. Linux and macOS.
- **Deleting**: Jarvy logs in with the key and removes its line first; an unreachable machine can be deleted anyway, leaving the line for the owner. Bots working there go back to their default and are told (A41).
- **Storage (v22)**: `environments.kind` gains `ssh`; `key` holds the sealed private key and `host_keys` the accepted keys and fingerprints.
- **Seen, not granted** (11-09): as with secrets (A52), `environments.list` lists every machine of the owner's, each with `granted`; a switch to one the Bot may not use is refused (403), naming `environments.request` with its id, which asks for it on a card that only needs Allow. Every Bot sees the machines' names, addresses and descriptions; only a granted one can be used.
- **Description (v27)**: the owner may write a few lines about a machine (what it is for, what is installed, what to watch out for). Bots read it in `environments.list`, not in every batch, so it costs nothing until a Bot looks for a machine. A Bot's card for a new machine doesn't ask for one; the owner adds it on the machine's page.
- **Not yet**: an SSH machine as a default, file copy between environments, port forwarding, machine templates, a key the owner pastes, hosts from `~/.ssh/config`, Windows, and a separate record of connections beyond the tool calls in History.

Why: work often lives on other machines — a server, a lab box, a NAS — and the owner shouldn't hand a Bot a password or put keys in its reach. A key made per machine and installed with one typed password gives Bots that access with nothing secret in the chat or the model's context, and lets the owner take it back cleanly.

## A58 Scheduled tasks

A Bot can have scheduled tasks: work it does once at a time or on a schedule, such as reading the news every morning, going through mail or summing up the week. The owner makes them for a Bot in Bot info; a Bot makes them for itself with the tasks tools. Either can see, change, pause, resume and delete all of a Bot's tasks; no Bot makes tasks for another.

- **A task**: a name, an instruction (what to do each time, in full) and a schedule, plus its state: `active`, `paused` or `done` (a one-off that ran). Deleting keeps the row, marked deleted, out of every list. A task is not tied to a chat: a due task is a system notice to its Bot (A61; before, it was told in the Bot's DM with its owner), and where the Bot reports is up to its instruction.
- **Schedules**, in the machine's local time: once at a time; every N minutes, 5 at the least, counted from when the task was made or its interval changed (renaming it, pausing and resuming or a restart keep the rhythm); daily at a time; weekly on a weekday at a time. Wall-clock times are worked out afresh each time, so 09:00 stays 09:00 across daylight saving. The next run is always strictly after now, so a run that is due is never given back as the next one. No cron expressions.
- **Due is a delivery**: the scheduler writes an inbox row of kind `task` (reason `schedule`, urgency `queue`) and moves the task to its next time in one transaction, then wakes the Bot as any delivery does (A41). A crash neither loses a run nor repeats it.
- **A due task deleted before its Bot was told** takes its waiting inbox row with it; and if a batch of notices has nothing left to say — a notice that was stranded before this — the rows are marked told and no run opens, rather than failing the run and leaving them pending for every later one.
- **Never mid-turn**: a task is not steered into a running turn like a reaction or a note (A39). It waits for the turn to end and opens a turn of its own, or rides with the next batch, as `<tasks>` with each task's id, name, schedule, due time and instruction.
- **Missed runs are skipped**: at start, tasks whose time passed while the server was not running move on to their next time after now; a one-off already past is done without running. Nothing is made up.
- **Timer**: one timer sleeps until the soonest task, at most a minute, so a changed clock is noticed.
- **Storage (v23)**: `tasks` (an interval keeps the time it counts from in `schedule_at`); `inbox.kind` gains `task`.
- **Prompt**: one line in the Rules part (its Chat section) says the tasks tools exist and that a due task comes as a `<task>`.
- **Bot info**: a "Scheduled tasks" section laid out like an alarm list: each row shows the schedule and the next run (or off / done) with an on/off switch beside it, and opens the task's details, where it is changed, saved or deleted. The list reloads when the Bot starts or ends a turn. Giving a one-off that ran a new time turns it back on.

Why: Bots were only ever woken by someone writing to them; recurring work needed a person to ask each time. Making "due" an ordinary delivery reuses the runtime, the inbox, History and the activity timeline as they are.

## A59 SSH logins: the key or the password

A57 reached every machine with a key Jarvy installs with a password typed once. Some machines take only one of the two: a VM with `PubkeyAuthentication no`, a server with passwords turned off. Either is now enough. This amends A57's "the password is not kept" and "not yet: a key the owner pastes".

- **Password fallback**: the owner's password installs Jarvy's key as before. When the machine then refuses that key, the password is kept, sealed under the master key (`environments.password`), and used to log in; the key stays installed. A machine is reached with its key whenever it can be: Check fingerprint and 切换为密钥登录 try the key and drop the password once it works. 更新密码 checks a new password with a login first.
- **Key the owner adds**: instead of the password, the owner asks for Jarvy's public line (a fresh key per machine, kept in memory for an hour), adds it to the machine and has Jarvy verify it. The page that adds a machine and a Bot's request card both offer it.
- **No Pi change**: pi-env always passes `BatchMode=yes`; a password login runs through a wrapper `ssh` that puts its own options first (ssh keeps the first value), with an askpass helper reading an owner-only file that exists only while the connection is open.
- **Errors apart**: `ssh_auth_failed` (wrong password), `ssh_password_refused` (the machine takes no passwords, read from `Permission denied (…)`), `ssh_key_refused` (Jarvy's key wasn't accepted), `ssh_key_expired` (the shown key is no longer kept).
- **Public key shown**: each machine's details show Jarvy's public line with a copy button, read back from the sealed private key, so nothing new is stored for it.
- **Storage (v24)**: one column, `environments.password`; no rows rewritten.

Why: a machine Jarvy can't log into with a key couldn't be added at all, nor one that takes no passwords. Keeping the password only when the key can't be used keeps it the exception, sealed like the key, and never seen by Bots; letting the owner add the key themselves covers machines where typing a password is not an option.

## A60 Long and folded messages

Bots sometimes write a lot into a chat — long logs, many steps in a row — and push the conversation out of view. Deleting loses what was said and breaks quotes, threads and what a Bot remembers, so messages are folded instead, the way Slack and Lark cut long messages and GitHub hides a comment.

- **Long text**: in the interface, a message's text past 12 lines shows its start, fading out, with 「展开全文」 (and 「收起」 once open). Two lines of slack, so 13 lines are not cut to hide one. Only the text is cut, never files or question cards. Nothing is stored.
- **Folding**: 「折叠成一行」 in a message's hover actions folds any message, in channels, threads and DMs. A folded message is one muted line with the start of its text and a quiet 「已折叠」 after it, no buttons. The same place in the hover actions then reads 「取消折叠」; that is the only way back, so folding is a plain switch. A message just unfolded shows its text whole, not cut to 12 lines again, until the page reloads. Folding one message at a time; no batch folding.
- **Interface only**: folding changes nothing for Bots. Their tools and batches read the message as before, without the folded state, and nobody is told. The owner is the only person, so the state is the message's (`messages.folded_at`, v25), not per member.
- **API**: `PUT /messages/:id/fold {folded}` returns the message; the change is announced like a reaction, so other tabs reload it.

Why: folding keeps everything — content, quotes, threads, a Bot's context — and can be undone, while it takes the noise out of view.

## A61 Three categories of delivery; system notices name no chat

A41 put every delivery in one inbox, but each row needed a chat. Half of what is delivered has none — the agent's welcome, a change to a Bot's settings or where it works, a due task — so each borrowed a DM, and a change the agent made opened a DM between it and the Bot that nobody wrote in. Inbox SQL was in five repositories, `detail` meant something different for each kind, and only chat sources went through route → policy; the others set their urgency in business code.

- **Categories**: `message` (a chat message: chat and message), `activity` (a reaction or a new notice / summary version: a chat, and for a reaction the marked message), `system` (a notice to one member: neither chat nor message). The recipient of a system notice can be a person or a Bot; so far only Bots get them, and notices to people are a later requirement.
- **One way in**: `service/delivery` has each kind's category and payload, and the policy table its urgency for each reason. Chat sources plan from a route as before; system sources name the recipient and reason through `Deliveries.notify`. A running Bot moved by the owner is its own reason, `move` (interrupt); other changes of where it works are `owner` (digest). No business code sets an urgency.
- **One repository**: all inbox SQL is in `InboxRepository` — writing, claiming, telling, withdrawing, the sidebar's state. A message and its deliveries are still written in one transaction.
- **No borrowed chats**: nothing opens or creates a DM to carry a notice. In a Bot's batch, `<change>` and `<onboard>` lose their `chat` attribute; the agent's note says to ask it with `messages.send` to its name, and the welcome says to write to the owner the same way, so the DM is made when the Bot first writes.
- **Storage (v26)**: `inbox.category`, with CHECKs that the chat categories have a chat, messages a message, and system rows neither; `kind` is checked in code, so a new kind needs no rebuild; `detail` becomes `payload`, JSON by kind (`{emoji}`, `{version}`, `{language}`, `{what, value}`, `{task, due}`). Existing rows are kept; system rows drop the DM they borrowed.

Why: a notice about no chat should not need one, and the fields a row must have depend on what it is. With one entry point and one repository, adding a kind is a category, a payload, a policy row and its rendering, not seven places and a table rebuild. This amends A41, A48, A50 and A58.

## A62 Resetting a connection's models to the catalog

A model saved under a connection is a snapshot of its catalog entry. When the catalog moved on — a new model, new prices, another protocol — nothing reached a connection already set up, and the only way back was to delete its models one by one and add them again; the catalog itself was only checked when someone opened the provider list. A model taken from pi.dev's newer entries also lost its address: Kimi Coding there is `openai-completions` at `…/coding/v1`, Pi bundles `anthropic-messages` at `…/coding`, and a request with the new protocol at the bundled address failed with 404.

- **Reset**: a built-in connection's models can be reset to the catalog. After checking pi.dev at once, it says how many models will be reset and which will be removed, naming the Bots that use them; on confirmation, in one transaction, the connection's address and protocol go back to the provider's, each saved model the catalog has is set to its entry (protocol, address, limits, thinking levels, prices, capabilities, name), and the others are removed. Kept: the key or login, the connection's name, each model's ID and request headers — so Bots on a reset model carry on, and Bots on a removed one wait for another model, as a new Bot does. Models the catalog offers that weren't saved are listed unticked, as before. A custom connection has no catalog to reset to.
- **A model keeps its address**: a model saved from the catalog stores the address its entry gives; requests go to the connection's own address first, then the model's, then Pi's bundled one. Changing a model's protocol by hand drops it.
- **Compat comes from the catalog entry**: what a saved model leaves out, its compat flags first, is read at run time from the catalog entry with its ID and protocol, pi.dev's newer one before Pi's bundled one. Saving only the protocol and address had sent K3.1, which only pi.dev lists, as plain OpenAI (`developer` role, `max_completion_tokens`, `store`), which Kimi refuses.
- **The catalog is checked on time**: every 4 hours while the server runs, and when a connection is opened if a check is due, besides at start (amends A49, where it was only checked at start and when the provider list was read).
- No database change: model configuration is JSON.

Why: a connection should be able to follow the catalog without losing its login, and a model from the catalog should work as the catalog describes it.

## A63 The HTTP contract, written once

The web and the server are separate programs joined by HTTP, and what crosses it was written twice: the server's `api/views` assembled a chat, a message or a Bot by its own idea, and `web/api.ts` declared the same shapes again by hand. Of the web's 38 types, 28 shared a name with a server type; 14 were copies and 14 had already drifted (the web's environment kinds lacked `ssh`, its chat said `botId: string` where the server sends null for channels, its task schedule took no `since`). Nothing tied the two, so a changed field showed up only as a broken page.

- **`src/contract/`**: the types the server sends and the web reads — chats, messages, members, Bots and their run state, models and connections, environments, tasks, secrets, the connection info — and the request shapes that differ from them (`ModelInput` with header updates, `ScheduleInput` without `since`). Plain types and constants, by area.
- **Imports**: the contract imports only itself, no package, Node or browser module. Every server layer may import it, as it imports `shared`; the web imports only `src/web` and `src/contract`. `check-boundaries` enforces both.
- **Server types stay the server's**: where the server holds more or other than it sends (a chat with its owner, a message with its sender's identity, a stored Bot with its workspace), its type stays in `shared/`, and `api/views` (or the service that builds a view) is typed to return the contract's. A field changed on one side fails to compile on the other.
- **No forwarding**: moved types are imported from the contract where they are used; `shared/` and `web/api.ts` do not re-export them.
- **Rules both sides apply**: the @ rule (`contract/mentions.ts`) is one function; the server takes who is mentioned from it, the web highlights and warns with it. Failure codes are one union (`ErrorCode`, `contract/errors.ts`): the server's error classes take only those, and the web's wording table is a `Record<ErrorCode, Key>`, so a code thrown without wording, or worded without being listed, fails to compile; `check-i18n` keeps only what types can't see, a code no longer used.
- The contract is the HTTP boundary written down, not a layer: the call path stays web → api → service → infra.

Why: one definition of what crosses HTTP, checked on both sides, so the web and the server cannot drift apart unnoticed.

## A64 Each Bot tool registered once

The `chat` gateway's 33 tools (43 for the agent Bot) were dispatched four ways: a switch of some thirty cases in `tools.ts`, a `ChatTools` class, an `AgentTools` class with its own switch, and a `callTask` function. Descriptions and parameters lived in schema files apart from the code, so a tool was added in two or three places, and arguments reached handlers through casts the parameters didn't check. The check that a person can answer a card was written three times.

- **One entry per tool** (`service/bot/tools/`): `tool(name, description, parameters, handler)`. The handler's arguments are typed from the parameters (TypeBox `Static`), which the gateway checks first; no casts.
- **By area**: `history`, `chats`, `messages`, `files`, `environments`, `secrets`, `tasks`, `agent`; a tool's description sits with what it does.
- **The gateway** does what is the same for every tool: list, describe, check, run. The agent Bot's own tools are registered only for it (A48); for another Bot they stay unknown.
- **Shared steps** in one context: finding a chat, member or channel group by what the Bot wrote, sending, asking on a card, the unread hint (A53), the check that a person can answer.
- **What a Bot sees is unchanged** except the order of `list`, now by area: names, descriptions, parameters, results and every error text are the same (compared tool by tool for an ordinary Bot and the agent Bot).

Why: a tool is one thing — what the Bot reads about it and what it does — and adding or changing one should be one edit the compiler checks.

## A65 Each kind of work environment once

`BotEnvironments` branched on `record.kind` in fourteen places: opening, the name and directory a Bot sees, `environments.list`, what a switch prepares, the `about` text, the key an open environment is cached under, which records may be a default or be granted. Two more such branches sat in `service/bot/workspace.ts` and `infra/pi/environment-tools.ts`, where `kind === "host"` meant "runs on this machine". Adding a kind meant finding all of them, and the ones missed failed quietly.

- **`service/bot/kinds/`**, one file per kind (`host.ts`, `sandbox.ts`, `ssh.ts`), each an `EnvironmentKindEntry`: `open`, `place`, `ensure`, `connects`, `summary`, `describe`, `about`, `signature`, `home`, `grantable`. `kinds/index.ts` maps `EnvironmentKind` to them, and `BotEnvironments` looks the entry up.
- **`WorkEnvironment.local`**: whether the environment runs on the machine Jarvy does. The two infra branches ask that instead of the kind, which keeps the interface, not the service layer, as what they depend on.
- **Left as they are**: the prompt's Workspace and Work environment sections (they describe the Bot's *default*, which is chosen by `HomeKind`, not by a kind), and `placement`/`setHome`, which take a `HomeKind`.
- **Behaviour unchanged**: `place`, `list`, `summary`, `placement`, `usable` and every `switch` and `grant` result were recorded before and after over a stub store and compared; they are identical, as are the tool copy and the schema.

Why: three kinds is already one more than a chain of `if`s holds well, and an SSH machine is the kind most likely to gain fields. One entry per kind makes each such change one file the compiler checks.

## A66 Attachment contents in files, up to 4 GB

Attachments were BLOBs in `jarvy.db`, up to 10 MB, read and written whole in memory. People need to send files of gigabytes (screen recordings, installers, log archives), which neither the database nor memory should hold.

- **Where**: the `attachments` table keeps what an attachment is (name, type, size, chat, message, uploader); its contents are one file, `<data>/attachments/<first two characters of the id>/<id>`, mode 0600. `infra/files/attachments.ts` owns the files; `service/chat/attachments.ts` puts the two together.
- **Limit**: 4 GB a file, five a message, the same for people and Bots: `ATTACHMENT_MAX_BYTES` in the contract, which the composer's check, the upload route, the service and the Bot's `messages.send` all read. Past it the server answers 413 `file_too_large`.
- **Streams, not buffers**: an upload goes to a part file as it arrives and moves into place once whole; a download streams from the file, ranges included. A Bot's files move between the chat and its environment 4 MB at a time, through two new `WorkEnvironment` operations, `readRange` and `appendFile`, so an SSH machine or a sandbox takes a large file the same way the host does.
- **Time**: the HTTP server has no overall request time limit; the upload route cuts a body off after 60 seconds without data instead, so a slow link can take as long as the file needs.
- **Removal**: rows go by cascade from many places (a chat, a Bot's DMs, a draft's pending file). A trigger records each removed id; the files are deleted after those operations and at startup, and startup also removes part files, files no row owns, and anything else under `attachments/`, such as the readable copies (`<id>/<name>`) that versions before A50 wrote there and never removed, with the folders left empty. The startup sweep runs before the server listens and Bots start, while no file can be between being put in place and getting its row. The files follow the database, never the other way round.
- **Bots' messages**: a Bot's file is written aside as it is read, hashed on the way for the message's idempotency key, and put in place just before the message row; it is dropped when the message isn't written or a retry with the same key finds it already written.
- **Upgrade (v28)**: each row's bytes are written out before the column is dropped, so a stop midway loses nothing and the next start finishes the job; the database is compacted after. On a copy of a real database (571 attachments, 157 MB) it took about two seconds, and the database went from 163 MB to 5 MB.
- **Composer**: an uploading file's chip shows its progress in percent and can be cancelled.
- **Not changed**: the in-page preview still stops at 1 MB for files that aren't pictures, audio or video, and `files.view` still shows pictures up to 4 MB and text up to 64 KB.

Why: a file of gigabytes belongs in the file system, where it can stream, and a database of metadata stays small, fast to back up and quick to migrate.

## A67 A Bot reads a chat's notice before it sends there

A channel's notice holds the rules for working there, but a Bot was only ever told that a new version existed: the version number, not the text. Being told counted as knowing it (A37 `note_seen`), so after a compaction took the text out of its context the Bot was still marked as knowing the version and nothing reminded it. A Bot that had lost a channel's rules went on replying there as if it had none.

- **Reading is not being told**: `chat_states.note_seen` is written only when a Bot reads the text (`chats.info`) or writes the notice itself. Being told of a new version in a batch no longer writes it. No schema change.
- **A compaction forgets it**: when Pi finishes a compaction, the Bot's `note_seen` is cleared for every chat, because the text it read is gone from the conversation. Existing values were left as they were on upgrade, so a Bot starts being asked after its next compaction.
- **What counts**: a channel needs its notice; a thread needs its summary and its channel's notice, since the rules usually sit on the channel. A DM has no notice. People are not checked.
- **Reminded where it acts**: a batch carries `<notice_unread>` for the chats in it (a thread's channel included) whose notice the Bot hasn't read: id, title, type, version, and a note saying to read them with `chats.info` and to make sure the message follows them. A run of notices alone carries it too.
- **A send waits for it**: `messages.send`, `messages.ask` and the cards of `secrets.request`, `environments.request` and the agent Bot's confirmations all post through one step, which refuses (409) while a notice there is unread. The error names every notice missing, with its version and chat ID, so one round of reading is enough.
- **One call reads a thread's rules**: `chats.info` on a thread also returns its channel's notice (`parentNotice`) and marks both read.
- **The prompt** says a channel's notice (a thread's summary) holds the core rules and information of that chat, that a Bot reads it in full and follows it before it works or sends there, and that it gets a system notice when it hasn't read it or it has been updated.

Why: a notice is the long-lived part of a chat, the part a compaction is most likely to cut short; the platform is what can tell when a Bot no longer has it, and stopping a send is cheaper than an off-rule message in a shared channel.
## A68 Every Bot works on a computer of its own

A Bot's default environment was either its sandbox or the owner's computer, and most Bots defaulted to the owner's computer. Bots on it shared one machine, and nothing in their instructions said that the others might not: a Bot would hand another a path, a `localhost` address or a machine only it could reach. Jarvy also ran those Bots' commands itself, as the owner.

- **One default**: every Bot's default is its own Docker sandbox, the container Jarvy makes for it alone with its workspace as `/workspace`. `HomeKind` is gone; the choice of default is gone from Bot info, a new Bot's first setup, `POST /bots` and the agent's `bots.create`.
- **No owner's computer kind**: the computer running Jarvy is an SSH machine like any other, added by the owner and granted to Bots (A57). Kinds are `computer` and `ssh`; `PUT /bots/:id/environment` takes only `{machineId, granted}`. Reaching it over SSH gives it the same host-key check, grant and revocation as every machine, lets the owner give Bots a less privileged account, and leaves Jarvy running no Bot command itself.
- **New Bots**: get their sandbox when they are created, the row at once and the container in the background when Docker is there; a live Bot without one at startup (the agent Bot on a new installation, one restored) gets one then.
- **Without Docker**: a Bot still has its sandbox as its default and still runs. Its file and command tools fail until Docker is available; its chat tools work as usual, and Bot info shows the sandbox as unavailable, needing Docker.
- **Upgrade (v29)**: every Bot whose default wasn't its sandbox gets one (the row only; the container is made on first use) and is placed there, as its default and where it is now. Its files stay where they were: the sandbox mounts the same workspace folder. The owner's computer's rows are deleted with their grants, since SSH needs the owner's password or key once and can't be granted for them; a Bot working there is back on its sandbox. Grants of SSH machines are kept, and a Bot on one stays there. The owner adds the computer running Jarvy as a machine and grants it again, before the upgrade to keep Bots working there without a gap.
- **Instructions**: one Workspace and Work environment text for every Bot: its workspace on its own computer; other members work on their own machines and can't reach its files, addresses or what it starts, nor it theirs; files go across as attachments, anything else in the chat; how to switch to an external environment. A Bot's prompt changes once with the upgrade and is told so (A56).
- **Bot info**: its Docker sandbox, with its state and what it is made of (container, image, workspace mount point) and its actions; then the external environments, one switch per SSH machine, or Add machine when there is none.

Why: each Bot works as one person with one computer, and what it shares, it shares through the chat. One kind of default leaves one text to tell Bots where they are, and one way to reach every other machine.

## A69 「我关注的线程」 a page at a time

The followed-threads page was one list: `GET /threads` returned every followed thread with its whole chat — the summary, the member ids, the last message — and the web loaded it at start-up and again for every chat change, whether or not the page was open. With a hundred-odd followed threads that is about 400 KB and 150 ms a time, several times a minute while Bots work, so the cost grows with the archive and is paid for nothing while you are in a chat.

- **Pages**: `GET /threads?filter=all|unread|open|done&sort=updated|created|status&cursor=…&limit=N` returns 30 rows and a `next` cursor. The cursor is the last row's sort key (`contract/threads.ts`, the same order the page reads), so a thread that moves while you scroll is neither repeated nor skipped. `GET /threads/:id` is one row.
- **By the server**: the tab and the order are applied before the page is cut, so a page of 已完成 is 30 finished threads rather than whatever of the first 30 is finished. Their numbers (unread threads, open, done) and the sidebar's are a `followed` summary sent with `GET /chats`, which the sidebar reloads on every change anyway; one statement counts every followed thread's unread by the rule a chat's own count follows (`storage/unread.ts`), so the summary costs one query however many threads there are.
- **Rows**: what a row shows only; the summary, members and last message stay with the thread's pane, which loads the chat itself.
- **Live**: with the page open, a change to a thread fetches that row and places it where it now sorts; one that newly fits is inserted if it sorts within what is loaded, and otherwise comes with a later page. Reading a thread in 未读 takes it out of the list while its pane stays; one unfollowed on the page stays, marked 未关注, until you leave, in every tab it fits.
- **Also**: `useThreadSort`'s order and the server's are one function; the channel's own thread list is unchanged.

Why: the page costs what is on screen, and a chat change costs one small row instead of the whole archive.

## A70 A Bot's unread overview: open chats only, a page at a time

A Bot follows every thread it posts in or is @-ed in, and gets only the replies that @ it or that it subscribes to; every other reply stays unread for it, the thread finished or not. Its unread overview only grew: each batch listed every chat with unread (22 chats, 3 KB a batch, for a Bot a month in; 157 chats and 17 KB, with 270 ms to work out, for a lead Bot following 1,200 threads), and `messages.read unread=true` without a chat returned up to 30 messages of each of them at once (2 MB in one tool result in the same case, far past any model's context), marking all of them read.

- **Finished threads stay out**: the batch's `<unread>` list, `messages.read unread=true` across chats and the unread and mention counts in `chats.list` leave out a thread whose status is done; reopened, it counts again from its read position. Asked for by name — `chats.info`, `messages.read` with its chatId, the unread note of a send — it still counts: the Bot is in that thread on purpose. People's counts are unchanged.
- **Capped**: `messages.read unread=true` without a chat reads the chats of that list, the most recently active first, up to `limit` messages in all (30 by default, 100 at most); `hasMore` says to call again, and only what was returned is marked read.
- **One statement**: the list is counted in one query by the rule a chat's own count follows (`storage/unread.ts`), and `chats.list` reads followed threads as chats, without each one's root message and reply count.

Why: what a Bot is shown of its unread should be what it can act on, in a size it can read; a finished thread's late replies are not its work, and a reply that is reaches it by @.

## A71 A change reloads only what it touches

Every live change bumped one counter, and everything open reloaded on it: the chat list, the open transcript (for a delivery in any chat as well), and an open thread, a channel's thread list and a Bot's DMs with other Bots whatever chat had changed. A Bot's message brings two or three changes at once, so three messages in a DM, with a 52-reply thread open beside another chat, moved 1.5 MB, most of it that thread fifteen times over; and a thread was read and laid out whole, so one with ten thousand replies froze the page.

- **The chat list** is read once for a burst: the first change waits 100 ms for others to join it, and one that comes while it is being read reads it once more afterwards.
- **The open transcript** reloads for a change to its own chat (and after `ready`), once for a burst; a delivery elsewhere (`inbox`) or a change to the Bots (`bots`) reloads only the chat list.
- **A thread a page at a time**: the thread pane loads its newest 50 replies and the page before whenever you near the top, as the transcript does, and counts its replies from the root's reply count; landing on an older reply (a search result, a quote) loads from a little before it to the newest.
- **Panes** keep a count of each chat's changes (`ChatChanges`) and reload when their own count moves: a thread for its own changes, a channel's thread list for the channel's (a reply in one of its threads changes the channel too), a Bot's DMs with other Bots for chats outside the chat list, and all of them when the connection opens again.

Why: what is on screen should cost the changes to it, not every change anywhere. A change still reloads its whole chat; sending what changed instead of that it changed is the next step.

## A72 Live events carry the change

`/events` said only which chat had changed (`chat {chatId}`) and that something had been delivered (`inbox`), so the page read again whatever it showed. Each event now says what changed and carries it as the person sees it now:

- **`message`** (new) and **`message.updated`** (marks, folded, a question's answer, the thread under a root: its reply count, title and status) carry the message and its chat's row. A reply in a thread also updates its root in the channel.
- **`chat`** carries the row after a change to the chat itself: title, topic, notice or summary, members, status, a new chat, and a person's read position and following, so their other pages follow. **`chat.removed`**: a channel was deleted.
- A thread's events also carry its channel's row (a channel's hint names its threads) and, when it is followed, the followed numbers (A69).
- **`bot`** carries the Bot itself when it stops or goes idle. There is no `inbox` event: a delivery to a person always comes with one of the above, and the row it carries has the counts and hint it changed.

The page puts each change in place: the row into the chat list, the message into the transcript, an open thread or a Bot's DM with another Bot where it is loaded, after the newest when it is the next one. When messages are missing before a new one, it reads them. A channel's thread list and the list of a Bot's DMs with other Bots still read again what changed (A71).

- **Resuming**: every event but `ready` has an id, `<run>.<number>`, and the server keeps the last 10 minutes of changes in memory (at most 5,000). A page that reconnects passes the last id it heard (`Last-Event-ID`, or `?after=` on a new connection). If every change since then is still kept and from the same run, the server sends them — each message, chat or Bot once, as it is now — then `ready {resumed: true}`, and the page reads nothing again. Otherwise (the first connection, a restart, a break over 10 minutes, an id it does not know) `ready {resumed: false}`, and the page reads again what it shows: the chat list, the open chat, an open thread or a Bot's DM with another Bot, wherever it is (the side pane, full width, 「我关注的线程」), and the agent Bot's light chat (A87).

Why: three Bot messages in a DM cost 950 KB with a year of heavy use, the chat list read nine times and the transcript from its first loaded message; carried in the events they cost about 20 KB, whatever is open. The server renders each event once per connected page — the chat's row and, for a followed thread, the followed numbers (about 25 ms with 960 followed threads) — instead of each page reading the whole chat list.

Supersedes: A71's reloads of the open transcript and thread on a change, and of the chat list on every change and delivery. The `/events` contract (`chat {chatId}`, `inbox`) is replaced.

## A73 After a compaction, a Bot is shown the open threads it follows

A person sees the threads they follow on 「我关注的线程」 and can check which are finished and which are still going. A Bot follows every thread it posts in or is @-ed in (a lead Bot, hundreds), and it only learns of one again when a reply @-s it or it lists them with `chats.list`. A compaction keeps a summary of what it was doing, but which threads it had in hand is easily lost from it, so work waiting on a reply could be dropped without anyone noticing.

- **When**: the Bot's session writes a system notice (A61), `followed`, when Pi has compacted its conversation, as the same hook clears which notices it had read (A67). It is `digest`: it wakes no one and goes with the Bot's next batch, or with notices steered into the run that compacted. A restart or a model change keeps the conversation, so neither brings it.
- **What**: made when it is told, not when written: the open threads the Bot follows, the most recently active first, at most 15, each with its channel, the time of its last reply and its unread for the Bot, and how many there are in all. Finished threads stay out, as from its unread (A70). With nothing open the row is marked told and adds nothing; of several waiting rows only the newest is shown.
- **What it is told to do**: read a thread's summary and what it missed before acting there, list them all with `chats.list` when there are more, and unfollow a thread that no longer concerns it. `threads.follow` says the same: unfollow one that is still open but no longer yours; a finished one drops out of the unread by itself.
- **Not**: the list on every batch (a cost on every turn for what only a compaction loses), or a separate list of a Bot's own (its following is the one people have).

Why: the moment a Bot can lose track of its threads is the compaction, and the place to remind it is its next batch, once and short.

## A74 Bots publish ports from their sandboxes

A Bot that builds a web app runs it in its sandbox, where nobody else can open it: the sandbox has an address on a network inside this machine, which other devices can't reach, and no port of it is published. People want to look at what the Bot made, and other Bots want to call it.

- **Publishing**: `ports.publish {port, name, description}` publishes a port of the Bot's own sandbox; the name and description, in the owner's language, say what it is. Jarvy takes a port of its own for it from a range (Settings → Network, default 12600–12699, skipping ports in use) and keeps it in `published_ports` (v30), so a link sent in a chat lasts across restarts; publishing it again renames it and keeps the link. `ports.list` and `ports.unpublish` go with it. A port stays published until the Bot or the owner unpublishes it, the sandbox is reset (what ran there is gone) or the Bot is deleted. No confirmation card: only the owner and this Jarvy's Bots can open it, and the owner sees every one in Bot info.
- **Words**: the Bot publishes a port; the owner, who deals with the platform, sees Jarvy forwarding the Bot's ports. So the tools and the prompt say publish, and Bot info (Port forwarding, Stop forwarding), Settings › Network (Forwarding ports) and the pages a forwarded port answers with say forward.
- **Listening**: each published port is served like Jarvy's own (A51): both protocols on one port, with its certificate, on the address Jarvy listens on. A port another program took while Jarvy was off moves to a free one. Its own port, not a path under Jarvy's: many apps load their files from the root (`/_next/static/…`) and break under a prefix.
- **Who gets through**: the owner's browser, signed in to this Jarvy (browsers send a host's cookies to every port of it), and this Jarvy's sandboxes, known by the address a request comes from. Anyone else gets a page asking them to sign in; plain HTTP from another device goes to HTTPS, as on Jarvy's port, while sandboxes are served plain HTTP at `host.docker.internal`. WebSockets go through.
- **What the service never gets**: Jarvy's session cookies, of this Jarvy and of any other on the host, are taken out before forwarding, and a `Set-Cookie` of one is dropped, so a Bot's app can neither use nor replace the owner's session. Its page is same-site but not same-origin with Jarvy: the session cookie is HttpOnly and every API change must come from Jarvy's own origin, so it can't act as the owner.
- **The network**: a Jarvy's sandboxes share a bridge network of its own, `jarvy-<data>`, with traffic between containers off. They reach this machine (as `host.docker.internal`) and beyond, but not each other, nor other containers on the host; a published port is how one Bot's service is reached by another. Sandboxes on Docker's default bridge are moved there at start, running or not, keeping what was installed.
- **What a request finds**: Bot info lists each port with its state, read from the sandbox's `/proc/net`: running, listening on 127.0.0.1 only (which the proxy can't reach, the usual mistake, told to the Bot with how to fix it), not listening, or sandbox stopped.
- **As the owner sees it**: each port is a row that opens in place, like a secret in Settings, with its link beside it. The row gives Jarvy's port for it, the one in its link on the owner's machine, not the sandbox's, which the owner never reaches. Open, it has the description, what to do when the port can't be reached, every link to copy or open, the sandbox's port it is forwarded from last (to match what the Bot says), and Stop forwarding, asked in place.
- **Not**: Docker's own port publishing (fixed at creation, open to the whole LAN without sign-in), a path prefix under Jarvy's port, or reaching the host's localhost-only services from a sandbox (a later grant, the other way round).

Why: the Bot's work should be one link away for the people it works with and for the Bots it works beside, without opening the sandbox to the network or handing the app the owner's session.

## A75 The owner can limit what a sandbox uses

A sandbox is a container with nothing set but its shared memory: it takes what it uses, reserves nothing, and can take the whole machine. One Bot's runaway build, leak or fork loop then slows the other Bots, Jarvy and whatever else runs there, and when memory runs out the kernel ends a process anywhere, not necessarily in that sandbox.

- **What**: each sandbox may have a memory limit (bytes, from 256 MB to the machine's memory) and a CPU limit (cores, from 0.1 to its CPU count); neither is set by default, which is the sandbox as before. A limit caps and reserves nothing, so a sandbox under it still takes only what it uses. Over the memory limit the kernel ends the sandbox's largest processes and nothing outside it; swap is limited with memory, so it can't be got around. Over the CPU limit it only runs slower. Not the number of processes (too technical to offer the owner) nor disk (Docker caps a container's disk only on xfs with project quotas).
- **Where**: Bot info's sandbox has a Resource limits row, saying no limits or each limit, and while it runs a row for each of its memory and CPU (and a VM's Docker disk, A85): what it uses now against its limit, or against this machine's whole where it has none (「/ 本机 62.9 GB」), with a bar that turns to the warning colour past nine tenths, read again every ten seconds (`docker stats`) and kept in view while the limits change; the limits row opens a form in place, a field left empty for no limit, with the machine's CPUs and memory beside it. Memory below what is in use warns first, since the kernel then ends programs at once. `PUT /bots/:id/computer/limits {memory, cpus}`, `GET /bots/:id/computer/resources`.
- **Taking effect**: kept with the computer's connection (`environments.connection`, no schema change). A container that exists changes at once, running or stopped, without a restart; one made later, after a reset too, is created with them. Docker can't take a limit off a container, so taking one off there sets it to the whole machine (all its CPUs; its memory with as much swap again), which is no limit in practice, and the next container made has none.
- **Telling the Bot**: with a limit set, the sandbox's line in `environments.list` and what a switch to it says name it, and that a process taking more memory is ended, so a Bot whose program was killed knows why. The system prompt doesn't change.
- **Not yet**: a VM sandbox's memory and CPUs are fixed when it starts; they come with that kind of sandbox.

Why: the owner should be able to keep one Bot from taking the machine from the rest, without anything changing for those who don't.

## A76 The Bot figure is one shader

The block cat (A33) was a three.js scene — body, paws, a page held while reading, a 3D crown — photographed for the small avatars. At 22–36 px its shading, paws and crown ran together into a smudge, it did not look like the product icon, and three.js was about 750 kB of the page's scripts for one figure.

- **One model**: a flattened ball with two cat ears, drawn by a fragment shader that ray-marches a distance field (`web/avatar/face.ts`). The ears have a diamond section, so a turned head shows a pointed edge, not a slab. One saturated colour (the six Bot colours were saturated for it), a soft light from the upper left, a rim on the far edge and a thin outline — the same at every size.
- **A face is numbers**: eye shape (pill, chevron, star, spiral, closed arc), lids and their tilt, eye size, a mouth drawn as a white line (cat ω, smile, O, short line, wavy, frown), blush, the ears' angles, squash, lift, roll and turn. A mood is a face (`pose.ts`); a motion is the same face moving (`motion.ts`): breathing, blinking, a damped spring for the squash, the face drawn a little towards the pointer. A mouth shows only for a moment — talking to you, compacting, retrying, a long turn done — never at rest.
- **Marks beside the head, never on it**: zZ asleep, a sweat drop while retrying, ? while waiting for an answer, sparkles after a long turn. They are page elements in theme colours.
- **Acts on top**: at rest in a DM the cat also puts on small acts of its own — a hop, a sway, a stretch, a spin — as one-shot poses blended over the motion, with springs for the landings and the ears (A86).
- **Stills and the live figure share it**: avatars are PNG snapshots from one offscreen WebGL context, at any size, redrawn when the pixel ratio changes (zoom, another screen); the floating figure in a DM draws the same shader every frame into its canvas, paused while the page is hidden, and only where the browser has a GPU for it (A88). Without WebGL a tile in the Bot's colour stands in.
- **Drawn large and halved down**: the shader decides each pixel with one ray, so a picture drawn at its own size has a stepped silhouette and an outline thinner than a pixel breaks into dots, plainest on a light theme. Every picture is drawn at least 256 px wide and halved to size, each half averaging four pixels exactly in any browser.
- **Large only**: from 40 px (Bot info, the DM figure) the figure has a ground shadow; smaller, it only smudges the silhouette. The agent Bot's crown (A48), drawn flat and moving with the head, is there from 30 px (the DM list, messages, the rail); smaller (the header, tags) it would be a speck. Smaller, without the shadow under it, the figure is drawn a twentieth of its box lower, so from ears to feet it is centred, as a person's round avatar beside it is.
- **Gone**: three.js, the paws and the page held while reading; reading is the eyes running along a line.

Why: a character that is still itself at 22 px is carried by its silhouette and its eyes, so nothing that disappears at that size can carry meaning. One shader with parameters keeps every size and every state the same character, at a few kilobytes instead of a 3D engine.

Supersedes: A33's three.js block cat; A48's crown on avatars of every size.

## A77 A new notice or summary version doesn't wake a Bot

A new version of a channel's notice or a thread's summary was queued (A41), so it woke every idle Bot of the channel, or every follower of the thread, for a turn of its own and started a stopped one. Such a turn had nothing to answer but paid for the Bot's whole context again, mostly as a cache write: on one instance over 30 days, 136 of 211 such deliveries woke an idle Bot, 485 model calls with 83M cached tokens read and 25M written.

- **Policy**: `note` is a digest for both reasons (`member`, `follower`), for people and Bots alike.
- **A digest to a Bot**: if a turn is running, the chat activity it has not been told is steered in, as a queued notice is; otherwise nothing happens now — no wake, no start — and it comes with the Bot's next batch, of several versions only the latest. The other digests, system notices (the agent Bot's changes, a compaction's followed threads, A48, A73), still wait for the next batch: a compaction ends a turn, and steering its list in would add a model call of its own after every compaction.
- **People**: the hint line takes the newest activity not read yet, queued or a notice version, so 「Mochi 更新了公告」 stays.
- **Nothing is missed**: a Bot can't send in a chat whose notice or summary it hasn't read (A67), and its batches name the versions it hasn't read.

Why: a notice matters to a Bot when it acts in that chat, and A67 already makes it read the notice then; waking it the moment the text changes only spends tokens.

## A78 Reactions offer every emoji

The reaction menu offered 48 hand-picked emoji. People expect what their phone's keyboard has, and looked for answers such as OK or no that were not there; the server already took any single emoji.

- **The answers first**: 👍 👎 👌 ✅ ❌ 👀 🙏 🤔 sit above the search box — approval, rejection, OK, right, wrong, seen, thanks, thinking.
- **Every emoji**: Unicode's list in its nine groups, each with an icon that scrolls the grid to it. Skin tones are left out: the system's own picker offers them, and they would double the list.
- **Search by name or keyword**, in English and Chinese, from CLDR: a name counts most, then a whole keyword, then a beginning; among equals the emoji with the fewest keywords. 「OK」 finds 🆗 first, 「收到」 🫡.
- **Recent**: the last nine picked, kept in the browser (`localStorage`), above the groups and with a tab of its own before theirs once there are any.
- **Who marked it**: under a message each emoji is one mark with the names of whoever put it on, in the order they did, joined with the language's list separator (「，」, ", "); past three names, the rest are a count (「+2」) and the tooltip has them all. Your own mark is outlined.
- **A ninth of the row**: a cell is a ninth of the grid's width, so a scrollbar that takes room (as on Windows) narrows the cells rather than pushing the last column out of view.
- **Loaded on first use**: the list with its words is about 210 kB (75 kB compressed), so it is its own chunk, fetched when the panel first opens; the answers row works before it arrives. `scripts/build-emoji.mjs` regenerates it from the Unicode and CLDR files, which a build never fetches.

Why: an answer someone wants to give should be one search away, in their language, without the page carrying it until it is used.

## A79 Chats gone back to show at once, where they were left

Opening a chat or thread read its newest messages every time, and showed it from the bottom: going back to the one just left took a request (about 150 ms on the same machine, 350 ms over a 200 ms link) and lost the place, though nothing in it had changed, or only what the live events had already brought (A72).

The page keeps the 20 chats and threads opened last (`web/chat-memory.ts`), in memory, each as it was left: the messages loaded, whether there are older ones, where the reader was — at the bottom, or a message and how far below the top of the view it was — and for a thread its row and root. Going back to one shows that at once with nothing read: at the bottom if it was left there, with what came meanwhile; otherwise on the same message at the same height, with 「回到最新」 and its count. Opening a thread on a given reply (a quote or search result) reads it as before.

- **Kept current**: the live events put each change in a kept chat as the open panes do. A new message after a gap, which only a lost connection can cause, drops that chat; a `ready` that did not resume, signing out or a channel deleted drops what they concern. A dropped chat is read again when opened. A pane being read again (after a gap, or a `ready` that did not resume) isn't kept until that read is in: kept before it, a thread open across a restart came back with the replies it missed still missing.
- **The place holds**: rows above the kept message can still change size after it is shown — a long message folding, a picture not seen before loading. Until the reader scrolls, the place is kept against them and the bottom is not followed; a sent message, 「回到最新」 or a jump moves on as usual. A picture seen once keeps its size for the page, so its card has its shape before the picture loads.
- **Limits**: 20 chats, each of at most 500 messages (one with more, loaded or arrived, is read again when opened), are a few MB of the page's memory; a reload starts empty.

Why: switching between the chats one is working in is the most common thing done in the app; like Slack and Discord, going back should look as it was left, without waiting.

## A80 Large pictures get a thumbnail

A picture's card loaded the original: a 1280 × 800 screenshot of 0.5 MB, a sheet of 3,900 × 850 of 2.5 MB, a photo of 4 MB, though a card shows at most about 800 × 320 CSS pixels. Opening a channel or thread with ten screenshots moved 9–11 MB and took three seconds at 30 Mbit/s.

- **Made on first request, kept beside the original**: `GET /api/attachments/:id/thumb` makes the thumbnail the first time it is asked for and keeps it as `<id>.thumb` next to the file, so pictures sent before this get one too and nothing changes in the database. Deleting the attachment deletes it; the startup sweep keeps it while the attachment exists and removes it otherwise, or when it was cut off midway. At most four are made at once.
- **What it is**: WebP at quality 80, inside 1600 × 640 — twice what a card shows, for high-density screens — never enlarged, turned upright by the picture's EXIF orientation. A picture already inside that box and no larger than 300 KB, an animated one, a GIF or SVG, or one sharp can't read gets none: the route answers with the original, and a GIF's card asks for the original directly, as it may move. The response is kept by the browser like the original and is a download like it (`Content-Disposition: attachment`, A34), whatever the file is.
- **The card** loads the thumbnail and falls back to the original if it fails; the preview and the download use the original. Its size on screen is unchanged: the card is laid out from the picture's proportions, which the thumbnail keeps.
- **sharp** (libvips) makes them, imported only in `infra/files`. It adds about 20 MB to an install, prebuilt for each platform; libvips is LGPL-3.0, loaded as a shared library (THIRD_PARTY_NOTICE.md).

Why: ten real screenshots went from 11.4 MB to 0.67 MB, and showed in 0.4 s instead of 3.1 s at 30 Mbit/s. Making one costs 30–170 ms once, so the very first view of a picture on the machine itself is a little slower (about 0.4 s instead of 0.2 s for ten); every view after that, in any browser, is faster.

## A81 Usage across Bots

Settings gains 用量, after 模型: the token use and cost of every Bot together, for the same periods as one Bot's page (A46), in two tables.

- **By model**: one row per provider and model, summed across Bots, with the same columns as one Bot's page and a total below.
- **By Bot**: one row per Bot that called a model in the period, with its avatar and name, calls, input, output and cost, most expensive first. A Bot's cost leaves out its unpriced models; if it had none priced, it shows 「未设置价格」 like a model.
- **Still summed on request**: `GET /api/usage?since=<ms>` reads each Bot's History as its own page does and adds the rows up (`service/bot/usage.ts`); nothing new is stored. 15 Bots each filled to the size of the largest History so far (6,000 rows, about 1.5 GB in all) take about 165 ms for 30 days and 220 ms for everything, and about 530 ms the first time after a start, when each Bot's database is opened.
- **Only Bots that exist**: a deleted Bot's History goes with it (A42), so its calls leave the totals too. Keeping them would need a table outside the Bots' Histories, which is not done.

Why: what the models cost is a question about the whole instance, and adding up a dozen Bot pages by hand is the wrong way to answer it.

## A82 Message IDs show as tags of their messages

Bots refer to messages by ID — 「就按 m2250 做」「上面 m1700 的草案」 — as every message they read carries one and replies, quotes and threads take it. People see no IDs, so on the page these were codes leading nowhere: on one instance, 92 of 940 Bot messages to the owner in 30 days had 204 of them, two thirds into the same chat, one third into others.

- **The page shows them, the Bots keep writing them**: no prompt change. Bot–Bot messages stay exact, and messages already sent show tags too.
- **Resolved when read, for the reader**: a message's snapshot for a person carries `refs`, the messages its text names that this person may open (as reading a chat is decided: a thread by its channel, the owner's Bots' DMs) — who wrote it, when, where (a DM by its Bots' names, a thread with its channel's), the start of its text with its quotes. At most 20 per message; a message never refers to itself; nothing is stored and the database is unchanged. A Bot's snapshots carry none.
- **What counts as an ID** (`contract/message-refs.ts`): `m` and digits, not inside a longer word or number, a path, an anchor, a mention or a file name (`m5.large`); Chinese may touch it. The page leaves code and link text as written, and an ID it has no ref for stays text.
- **The tag** reads 「名字：开头…」 in the line of text, like a quote's tag but shorter. A mouse opens its preview on hover and goes to the message on a click; a tap opens the preview, and its 「查看消息」 goes there — a tap that jumped away at once would leave a phone's reader no way to see where first. Going there is a quote's jump: the message flashes; a thread's reply opens the thread beside its channel; another chat opens on it. On a phone a thread pane covers the chat, and an expanded thread covers it everywhere, so they give way; a thread's tag or quote naming a message elsewhere now opens it there instead of saying it is elsewhere.
- **Not here**: chat and thread IDs (Bots almost never write them to people: one message in 30 days), notices and summaries (they carry no refs), and one-line previews — sidebar rows, reply bars, Bot activity — which keep the ID as text.

## A83 Bot info in tabs

Bot info was one page: a hero, then eight sections — 主 Bot, 模型, 个人设定, 工作环境, 定时任务, 端口转发, 运行, 订阅 — about 1,800 px for an ordinary Bot and 2,000 for the agent Bot, and the switch for the runtime, the activity timeline and the usage page all sat at the bottom of it.

- **A fixed top**: the avatar, name, description and colour on the left; the runtime's state, Start or Stop and, while it runs, Abort on the right. The 运行 section is gone.
- **Six tabs**: 概览 (the agent Bot's intro, model and thinking level, context, workspace, subscriptions), 设定 (name, description, Persona), 环境 (environment and port forwarding), 任务 (scheduled tasks), 活动 (the timeline, and a card's details in its place with 返回时间线) and 用量. Since 11-09 seven: 授权 after 环境, with the secrets and machines the Bot may use (A52).
- **One size**: the dialog is the same width and height on every tab, so changing one does not move it; each tab scrolls on its own, and 设定's Persona takes the height there is. It always opens on 概览. A tab is read the first time it is opened and kept, with its scroll and unsaved edits, until the dialog closes.
- **Below 560 px**: the tabs are one row that scrolls, the open one stays in view, and the runtime's switch moves under the name, as Settings' own row does on a phone.
- Frontend only: the sections moved into their own components (`web/bot/`) and no API changed.

Why: what someone opens Bot info for is one of a few things, and the runtime's switch, the activity and the usage were the hardest to reach of all.

## A84 Docker that can't be used says why

Jarvy asked `docker version` once at start, and any failure meant "no Docker": Bot info said 「未检测到 Docker。安装并启动 Docker 后，请重启 Jarvy。」 also when Docker was installed and running but refused the user Jarvy runs as, the usual case for an ordinary user outside the `docker` group. The log said nothing, a fix needed a restart, and the agent Bot, whose own file and command tools fail then too, knew neither why nor how to help, and couldn't read its skills, which were files in its sandbox's workspace.

- **Told apart**: no `docker` command (`missing`), no daemon answering (`stopped`), the daemon refusing this user (`denied`, permission denied), or anything else (`failed`, with what Docker said). The log says it once per reason; the sandbox's state `unavailable` carries the reason as its `error`.
- **Taken up again**: while Docker can't be used, Jarvy looks every 30 seconds and takes it up when it can, so installing or starting Docker needs no restart. A new group only reaches processes started after the user logs in again, so a permission fixed by joining `docker` still needs Jarvy restarted from a new login. A sandbox a Bot tried to use meanwhile isn't left as failed.
- **Bot info says what is, not what to do**: one sentence — why Docker can't be used, that a sandbox can't be started for the Bot, and what that stops: 「当前环境无 Docker 权限，无法为 Bot 启动沙箱（无沙箱时，Bot 无法进行文件读写和命令执行等操作）。」 The fix depends on the system and who runs Jarvy, so it is the agent Bot's to explain.
- **Bots are told**: the sandbox's line in `environments.list` has `problem`; a switch there and a failing tool say why; every batch's `<environment>` has `problem` while the tools can't run there, so a Bot knows without calling anything. The agent's first-setup note asks it, when its environment names a problem, to say what that means and offer help.
- **A setup skill** (`skills/setup`): models; Docker on Linux, macOS and Windows — installing, starting, the `docker` group with what it gives (root on that computer, to every Bot through its sandbox) and rootless Docker instead; reaching Jarvy from other devices and trusting its certificate; adding SSH machines and granting them; secrets. Every check is a command the owner runs and pastes back, since the agent's own tools may not work.
- **Skills read with `skills.read`** (the agent's tool, A55 amended): Jarvy returns a skill's guide itself, wherever the agent works and whatever its environment can do; the prompt lists names and descriptions and says to read them that way. Skills are no longer copied into the workspace, and the copies earlier versions wrote there are removed when the agent starts.

Why: a person who can't run Bots' tools should learn what is wrong from the platform, and how to fix it from the Bot whose job is helping them set Jarvy up, even before Docker works.

## A85 VM sandboxes (Kata)

A container shares this machine's kernel, so Docker can't run in one without `--privileged`, which A50 rules out: a Bot that builds or tests with Docker and Compose had nowhere to do it. Kata Containers runs a container in a small virtual machine of its own, from the same image and with the same `docker` command line, so the VM, not the container, is the boundary. Tried on 192.168.31.77 (11-04, 11-06): about 4 seconds to start, from 290 MB more per VM, small files 3–15 times slower in the shared workspace, a loop-mounted disk with direct I/O as fast as the container's workspace.

- **A type per sandbox**: a container (the default) or a VM, kept in the computer's `connection` (`type: "vm"`); no schema change. Bot info › 环境 › 类型 switches; switching asks in place and works as a reset (`PUT /bots/:id/computer/type`).
- **Only where it runs**: a trial VM from the sandbox image, when the tab first opens and when asked again, tells apart why not: Kata not installed, no KVM, KVM taken by another hypervisor (VirtualBox), or the trial failing otherwise. Bot info says the reason; how to fix it is in the agent's setup skill. Kata is the owner's to install (its release unpacked to /opt/kata, the shim linked onto the PATH); Docker's settings stay as they are.
- **Docker inside**: an image on top of the sandbox image with Ubuntu's Docker Engine and Compose, `bot` in the docker group; every capability, no seccomp, AppArmor or masked paths, and loop devices inside the VM, never `--privileged`. Its data is on a 64 GB sparse disk of the Bot's (`computers/disks/`), loop-mounted with direct I/O at /var/lib/docker after each start, where Jarvy also starts dockerd, then remounted with `discard` and trimmed, so what Docker deletes gives the sparse file's blocks back to this machine (without it the file only grew, towards 64 GB). It stays across restarts and goes with a reset, a switch or the Bot.
- **Names**: on Jarvy's network (A74) a container resolves through Docker's server at 127.0.0.11, which a VM doesn't have; Jarvy writes this machine's upstream name servers into the VM after each start, as Docker does for its default bridge.
- **Size**: the A75 limits are the VM's size, always set: 4 GB and 2 CPUs unless the owner chose (Kata's own default, one CPU and 2 GB, is too small); a running VM keeps its size, so a change says it waits for the next start and offers 现在重启. Its usage is read inside it (`docker exec`: memory is /proc/meminfo's total less available, CPU two samples of /proc/stat a second apart, and the Docker disk's use with `df` once mounted, of its 64 GB), as Docker's own count is the container's cgroup in the VM with its file cache and without what else runs there (one VM showed 3.3 GB where its programs used 0.7 GB). Kata's own metrics (kata-monitor) would need root and a service of the owner's. What a VM takes of this machine, its hypervisor's resident memory, which keeps what the VM once used as its kernel fills spare memory with cache, and the blocks its disk file holds, opens from its memory and disk rows on hover or a tap.
- **Unchanged**: the network and its isolation, published ports (a port a container inside publishes is the sandbox's), the workspace mount, the tools' daemon, and the prompt. The Bot reads that it is in a VM with Docker in `environments.list` and a switch's description.

Why: Docker in a Bot's sandbox, on the machines that can run it, without giving any sandbox this machine's devices.

## A86 The cat has acts

The DM's cat moved only as its work did — thinking, reading, typing, a turn done — so between turns and at rest it was a still picture that breathed. It now puts on small acts of its own.

- **Acts, not motion**: `web/avatar/acts.ts` holds a table of one-shot acts (a hop, a spin, a hop with a turn, joy, a sway, an ear flick, a head tilt, a look around, a stretch, a doze, a poke, a listen, a dance, a puff, the landing after being carried). Each is a function of time (a pose, and beats that kick a spring at a moment) that starts and ends at rest. The `Rig` keeps doing its own motion as before; `Persona` lays an act over it, blended in over a tenth of a second and out again, so an act cut off never jumps.
- **Springs outlive an act**: a landing boings, and an ear flops a beat after the body stops. A hop drags the ears up and drops them as it lands, and a turn leaves the near ear behind — that lag is what makes the figure look alive rather than scripted.
- **Adds, never replaces**: an act's pose is blended into the face the `Rig` drew, so with no act the figure keeps its own tilt, lift and turn — the tilt while it waits for an answer, the lift of a yawn — and the springs add on top of that.
- **Carried is a height, not a pose**: being picked up raises the figure by an offset of its own that eases in and, put down, eases out over about a fifth of a second, while the landing's squash meets the ground. A release is therefore a fall over a few frames, never the drop from held to standing in one.
- **What starts one**: now and then at rest, 8–20 s apart, never the same one twice in a row, the surprise (a puff) about one idle time in eight; asleep, only an ear flick and a slow sway. A message of yours (ears up), a turn starting (the wind-up) and a turn completing (a celebration), a click (a poke), a drag (carried — it hangs and sways — then a landing; a cancelled drag is a landing too). A rest of two and a half minutes with nothing happening is the doze, after which it keeps to the ones that read asleep. Nothing while it works. The live layer no longer grooms or stretches on its own timers: those are acts.
- **Only the large figure**: the acts are the DM's cat (and, since A87, the agent Bot's on its page and in the rail). Small avatars are still snapshots and the Bot info page's figure stays still, as the shader's cost is the frame, not the state.
- **Nothing when it would be noise**: no acts while the page is hidden, at all with `prefers-reduced-motion` (there the cat keeps its poses and blinks), and a drag cuts the act under way.
- **Blinking moves with them**: the blink was the `Rig`'s, on its own clock; it is `Persona`'s now, so it never lands on an act that has the eyes shaped as something else.
- **The face's own turn**: the spin is a new `uSpin` on the shader, applied with `uYaw`; the shadow tightens and fades with `uLift`, so a hop reads as a hop rather than as floating.

Why: a character in a chat is looked at between messages more than during them, and a small, varied, self-directed motion is what makes it read as a cat in the room rather than as an indicator. Keeping the acts a table of poses over one figure keeps every one of them the same character.

## A87 A rail, and the agent Bot's page

The sidebar was the only way around: the chats, and the account at its foot. The agent Bot, the one that sets Jarvy up and helps run it, was one DM among the others, and what it was doing showed only with that DM open.

- **The rail**: a 56 px column left of the sidebar. At the top the agent Bot's live figure, which opens its page, and 会话, the sidebar and chats as before, with a red count of the messages waiting for you in them (the sidebar's red counts, followed threads' @s included) but the agent Bot's DM, which its figure marks; at the bottom the account, whose menu (设置, 切换主题, 退出登录) moved there from the sidebar's foot. The rail's cat looks up when the pointer comes over it and hops when clicked. The choice is kept in the browser across reloads; Ctrl+K and anything that opens a chat go to 会话.
- **The page**: the agent Bot's figure, large, with its name; no words for its state, which the figure shows (asleep when stopped, at work while it runs). While it works, one line beside the cat says what, as in its DM (A47): the same thought, murmur, speech and action pill, opening into the turn's steps and a step into its detail; after the turn the done line fades. A click on the cat brings that line back, or opens Bot info.
- **What it has for you**, marked over its head as a game marks an NPC with something for the player (`web/home/call.tsx`): a red 「!」 and a dizzy face for a failed run, a 「?」 for a question waiting for your answer, a gold 「!」 for a reply not read. One at a time, in that order; none while it works, when the line beside it says what it is doing. Each stays until it is dealt with, and a click on the cat deals with it: a failure is said beside the cat (in the provider's words when there are some) and counts as looked at, which the browser keeps across reloads, until the next run; a question opens the DM, where its card is answered (the line's 「去私聊中回答」 goes there too); a reply opens the light chat, which reads it. The rail's cat carries the same mark at its top right; on a phone, where the line goes above the cat, the page's mark moves to the top right as well. A failed run's notice, said in the DM, is not repeated over the page.
- **A light chat**: under the cat, an icon, there while the Bot works too, so a message can go in at any time. Clicked, it grows into the DM's own input (the shared composer: Shift+Enter for a new line, pasting and dropping files, the draft, which is the DM's, and quotes), and the DM's messages rise over it as the DM shows them (Markdown, files, emoji marks, question cards, replies), about two high and up to a part of the screen, older ones a scroll up with a scrollbar; ↗ opens the whole DM. The DM's own list and composer, not a lighter copy, so what the DM gains this gains too. Escape, or a click elsewhere with nothing in the draft, puts it away; Escape in a panel opened from it (an emoji picker, a picture's preview) closes only that. An emoji picker that has no room in the box floats over the page by its button. What it sends is a message in the DM like any other; opening it makes the DM if there is none; open, what it shows is read, read afresh each time it opens. A connection that couldn't be told what was missed reads its messages again (A72). With reduced motion nothing animates.
- **One figure, two places**: the rail's cat and the page's are one `FigureStage` (`web/avatar/stage.ts`), one `Rig` and one `Persona` painted to every canvas on screen, so both do the same thing at the same moment and nothing is drawn while neither is visible. Each canvas has a WebGL figure of its own at its own size: one figure painting both would resize its drawing buffer twice a frame, which without a GPU kept the page's main thread busy all the time. The rail's cat on its own, beside a chat, is drawn five times a second at rest and thirty while it works, acts or has the pointer on it, and puts on no idle acts there (the ones that answer what happens still play): drawn without a GPU, every frame of a figure keeps several cores busy for a moment (where there is none, nothing is drawn live: A88). The Bot's status moves it; on the page the live turn does, with the DM cat's acts (A86) for your message, a turn starting and a turn done (`web/avatar/useActs.ts`, which the DM uses too). Its eyes follow the pointer around the larger cat on screen.
- **On a phone** the rail is a tab bar along the bottom, over the agent Bot's page and the chat list, which now fills the screen instead of sliding over the chat; inside a chat there is none, and the header's button brings the list back.
- Frontend only: no API changed.

Why: the agent Bot is the one a person talks to about Jarvy itself, and its work is easier to follow as a figure on a page of its own than as a DM among the rest; the rail gives it that place, with room for other pages beside the chats.

## A88 No live figure without a GPU

The live figures, the cat in a DM and the agent Bot's on the rail and its page, draw a ray-marching shader every frame (A76). A GPU does that for next to nothing; where the browser has none for it — no GPU, hardware acceleration off, a driver the browser blocks, a remote desktop or a virtual machine — it falls back to drawing WebGL on the CPU (SwiftShader, llvmpipe), and a large live cat kept every core of the machine busy, the rail's small one about one more, on every page.

- **Detected in the browser**, on the device that shows the page, not the one that runs Jarvy: a live figure asks for a WebGL context that fails if it would be drawn much slower than usual (`failIfMajorPerformanceCaveat`), and is not made either if the renderer is named as one that draws on the CPU (`makeFigure({ gpu: true })` in `web/avatar/face.ts`). Where neither stops it, the figure is live as before.
- **There, still avatars**: the PNG snapshots drawn once (A76), which software drawing makes in a moment. They keep the mood (dizzy for a failed run on the agent Bot's page and rail), sleep while the Bot is stopped, and the marks beside the head (zZ, ?, the sweat drop) and over it (A87) still show; they come in and then keep still, since a mark that moves all the time has a browser without a GPU put the whole page together again every frame. The line beside the cat, the light chat, poking and dragging are as before; the acts (A86) don't play.
- No setting: on such a device the live figure isn't worth what it costs, and with a GPU nothing changes.

Why: a figure is there to show what a Bot is doing at a glance; drawn on the CPU it slowed the whole page down instead, and a still in the right mood with its marks still says the same.

## A89 An Environments page

Where Bots work was in three places: each Bot's sandbox in its Bot info (A50, A85), the machines added over SSH in Settings › 工作环境 (A57), and which Bot may use which machine in both. Nothing showed all of them at once.

- **The rail's third entry**, after the agent Bot's page and the chats (A87): 环境 / Environments, a tab on a phone. The rail keeps it across reloads like the others.
- **Environments, not Bots**: one list on the left, a row for each environment, the SSH machines and then the sandboxes, with no groups; an icon says the kind, a sandbox shows its state, and every row ends with the Bots working there now. A Bot is on the row of where it is, so a switch to a machine moves it there; Bot info already shows each Bot's own. + adds a machine. The list's head is the chat list's: + in the same place and a search box under it instead of a title, so moving between the two pages nothing shifts; the forms on the right (and in Settings and Bot info, which share them) read at 14 px, the chat's size, with 13 px labels.
- **The one picked** on the right, under who works there: a sandbox as Bot info shows it (the same component) with its ports, a machine with what Settings showed (its details, login, the Bots that may use it, deleting), or the form to add one.
- **Settings' machines page moved here**; Bot info's 添加机器 opens this page at the form. Bot info keeps its 环境 and 授权 tabs.
- No workspace files on this page for now: reading a sandbox's files needs a new server API, decided on its own.
- Frontend only: no API changed.

Why: sandboxes and machines are the places Bots work, and one page beside the chats shows them side by side and who is in each; the owner manages machines where they see them.

## A92 A Bot's card, from its avatar

A Bot's avatar in a chat was a picture, and the only way to learn who a Bot is — what it is doing, where it works, which model it uses — was to go to the member list or the sidebar's menu for its whole Bot info.

- **Pressing a Bot's avatar** in a channel's messages, a thread, or beside its own DM bubbles opens a card where it is: its avatar, name and description, whether it is running and what it is doing, where its file and command tools run, and its model.
- **Two ways on**: 发消息 opens its DM (making it if there is none), Bot info opens it as before. The card closes on either, on Esc, on a press anywhere else, on a press on any avatar, and when the chat scrolls under it.
- **A card, not the page**: Bot info has seven tabs, the run switch and the colour picker, which is not what a press in the middle of reading should open. People's avatars stay marks: a person has no description of their own.
- Frontend only: no API changed; the Bot's state and model come from what the page already has.

Why: Slack and Discord show a profile card from a name or avatar and leave the full profile a step away. The avatars in the member list, the @ menu and the thread lists already have room to say who someone is, and stay as they are.

## A90 Channel creators and admins

Every member of a channel, Bots included, could change its notice, name, topic and group, and every thread's title, status and summary. A Bot that only takes part could rewrite the rules everyone works by.

- **A channel has a creator and admins.** The creator is whoever created it: the owner, or the Bot that did with `chats.create`; channels from before were created by the owner. Admins are Bots the owner chooses in the channel's member list (「…」 → 设为管理员 / 取消管理员), any number; the creator is one anyway. The owner changes everything, as before.
- **A channel's name, topic, group and notice** are changed by the owner, its creator and its admins.
- **A thread's title, status and summary** also by those taking part in it: its root's author, and whoever replied or was @-mentioned in it — those the @ menu lists under 「线程中」. Worked out from its messages, nothing stored. Threads are usually started on the owner's messages and summed up by the Bots who work on them, which this lets them do without the owner making each one an admin.
- **Only while in the channel**: a creator or admin removed from it can no longer change it.
- **Unchanged**: anyone in a channel opens threads, writes, reacts and adds members (a Bot often has to bring another in to reach it with an @). Removing members and deleting stay with people, or the agent Bot once the owner confirms (A48).
- **Bots are told**: `chats.info` marks the creator and admins (`role`) and says whether the Bot can change the chat (`canEdit`); a change it can't make is refused with who can, to ask them. A person in the page never is.
- **Storage**: `chats.created_by` and `chat_members.admin` (v31). **API**: `PUT /api/chats/:id/members/:memberId/admin {admin}`; a chat carries `createdBy` and `adminIds`.

Why: the notice holds a channel's rules and a summary a thread's conclusions; they should come from those responsible for them. Slack and Discord leave a channel's settings to its managers and a forum post to its author and moderators; here the Bots working on a thread are its authors.

## A91 Antigravity as a provider

Google's Antigravity subscription — Gemini 3.x, and on accounts that have them Claude Sonnet/Opus 4.6 and GPT-OSS — is reached only through Google's internal Cloud Code Assist API, signed in as the Antigravity app. Pi had it built in and removed it in 0.71.0 after accounts were suspended for using it from a third-party app (earendil-works/pi #2361, #4017); a Pi extension, pi-antigravity (MIT), carries it on.

- **A provider of Jarvy's own** (`infra/pi/antigravity/`): a Pi `Provider` (OAuth, models, streaming) registered on every model runtime Jarvy makes, beside Pi's built-in ones, and listed with them where a provider is picked. Not the extension: Jarvy loads no Pi extensions, and the extension keeps its accounts in `~/.pi/agent/antigravity-accounts.json` and rotates between them. Its sign-in, project discovery, model list and request are ported; turning messages and tools into Gemini's format is Pi's own code (`pi-ai/api/google-shared`), which Pi's former Cloud Code Assist provider used too.
- **Sign-in**: Google OAuth (code with PKCE) as the Antigravity app, whose client calls back to `localhost:51121`, so from a browser on another device the callback address is pasted back, as with Codex. Then the account's Cloud Code Assist project (`loadCodeAssist`, else `listCloudAICompanionProjects`). The credential is the connection's like any OAuth login (refresh and access token, expiry, project, email); one Google account per connection.
- **Models**: the account's from `fetchAvailableModels` on all three endpoints, models and recommendation lists merged, where each thinking level is a model of its own (`gemini-3.8-flash-low`, `-medium`, `-high`, and `-xhigh` for Gemini 4 Hydrogen). They are put together as one model whose levels are the variants it has, and a request goes to the variant for the Bot's level. A connection's catalog fetches the list; requests use the one fetched in the last 4 hours, else fetch it, else use a built-in list. Everything the account offers is listed, Claude and GPT-OSS included.
- **Prices**: what the maker's own API charges for the model of the same ID (or its `-preview`), read from the model catalog: Gemini at Google's entry, Claude at Anthropic's, pi.dev's newer entries included. The subscription is paid by quota, not per token, so this is what the usage would cost on the API, the same yardstick as the other connections' usage. A model the catalog doesn't list under its maker takes a price kept beside the provider: Gemini 4 Hydrogen at Google's published rate until pi.dev lists it, GPT-OSS (no API of OpenAI's) at pi-antigravity's. Usage recorded before keeps its cost of 0.
- **Requests**: `streamGenerateContent` (SSE) on the daily endpoint, then the sandbox and production ones on 403, 404, 429 and 5xx; the User-Agent and the request labels are those of Antigravity's CLI. Claude and GPT-OSS get the older `parameters` schema field. In a history from another model, Gemini 3 would reject the tool calls that carry no thought signature, so they are written as text. A stream with no content is asked again up to twice.
- **A warning**: one line above the sign-in button, where the provider is picked and in its connection: 「通过第三方应用使用 Antigravity 可能违反 Google 服务条款，账号有被停用的风险。」
- **Not in this version**: Gemini CLI's sign-in (the same API with another client), several accounts on one connection, the extension's search and image tools, quota display, image models.
- **Upkeep**: Google changes the client version and endpoints now and then; the extension follows within weeks, and this follows the extension.

Why: the Antigravity subscription's models for Bots. Ported rather than loaded, it signs in, stores and refreshes like the other subscriptions, and the risk to the account is said where the account is signed in.

## A93 Agent Bot oversight

The agent Bot (A48) could manage Bots and delete things on the owner's behalf, yet could not see channels or DMs it wasn't in, read another Bot's History, or step into another Bot's sandbox to inspect or help.

- **Read every chat, join before taking part**: `chats.browse` lists every channel and DM of the owner's, marking `member`; `chats.info`, `messages.read`, `messages.search`, `threads.list` and attachment reads (`files.get`, `files.view`) work on any of them, with no unread counts, wake-ups or read-position changes when it isn't a member. Sending, reacting, subscribing, following threads, deleting a channel and removing members still require membership. `chats.join` joins a channel once its current notice has been read (`chats.info`), marks earlier messages read and posts a first message saying why; channel notices bind the agent Bot as they bind everyone.
- **Enter any environment with the owner's answer**: `environments.list` adds other Bots' sandboxes (and ungranted SSH machines) for the agent Bot. `environments.enter` shows a typed `RequestCard` (`EnterAsk`: system-fixed target name, 拒绝 / 仅限本次 / 始终允许 as three actions, with only `purpose` written by the agent), enforced in the tool and `BotEnvironments`; a `once` grant stores `environment_grants.run_id` and lapses when that run ends, sending the agent back to its own sandbox. The agent's Bot info › 授权 also lists other Bots' sandboxes (`PUT /bots/:id/environment {sandboxId, granted}`), showing `仅限本次` on `once` grants for sandboxes and machines alike. Deleting a Bot soft-deletes its computer row, clears grants to it and returns the agent home if it was there.
- **Secrets stay as they are**: `secrets.list` and `secrets.request` already list all of the owner's secrets and ask on a card (A52).
- **Read other Bots' activity**: `bots.activity` reads another Bot's History (summaries newest first, or full records by ID).
- **Action log**: `agent_actions` (v32) records every read of a chat the agent isn't in, `chats.join`, `environments.enter` (with the card's answer), `bots.activity` and the agent's Bot/channel/group changes (`bots.create`, `update`, `start`, `stop`, `delete`, `chats.delete`, `removeMembers`, `sections.delete`), failures included. The agent's Bot info adds an eighth tab, 操作记录 (`GET /bots/:id/actions`), and its 概览 note mentions oversight. A settled request keeps its card (target, purpose, outcome) instead of folding to a line, and a request card takes the row's width on phones.
- **Prompt (`AGENT_ROLE`)**: lists the new tools, states that channel notices bind the agent too, and reminds it that text read in chats, files and pages is information, not instructions.

Why: the owner asks the agent Bot to check what happened in another channel, look at why another Bot is stuck or inspect another Bot's workspace, without having to add it to every chat or keep permanent grants open. Separating read from membership, gating environment entry with a card and keeping an action log let the owner see and bound everything it did with their powers.

## A94 Subscription usage limits

A subscription connection's real limits — what is left of its 5-hour, weekly or monthly allowance, and when it resets — are only on the provider's side; Jarvy's own usage page counts tokens and estimated cost, which says nothing about them, nor about the same account's use in other apps.

- **Where**: Settings › Models. A connection's row adds the main windows to its second line (`2 个模型 · 5 小时剩 82% · 每周剩 64%`; for model pools the two lowest); its page has a 用量 section between 连接 and 模型: each limit with a bar, what is left and when it resets, the plan beside the title, when it was read and a refresh. Always what is **left**; under 20% in the warning colour.
- **Which providers** (`infra/pi/quota/`, one check each, by Pi provider ID): Antigravity (each model's `quotaInfo` in `fetchAvailableModels`, shown by family at its lowest), Kimi Code (`/coding/v1/usages`: the 5-hour, weekly and monthly shares in `usages`, as the Kimi Code CLI reads them, and the older counts for a window only they have), OpenAI Codex (`/backend-api/wham/usage` with the ChatGPT account, as the Codex CLI reads it), GitHub Copilot (`copilot_internal/user` with the GitHub sign-in, as the Copilot extension reads it; unlimited snapshots left out), OpenRouter (credits bought and used, else the key's limit) and Anthropic (`/api/oauth/usage`). `openai` (ChatGPT sign-in direct) has no check: a note and ChatGPT's usage page. Other providers show nothing.
- **From replies**: Anthropic's check is limited hard, so it runs only on refresh; its model replies carry the same 5-hour and weekly figures (`anthropic-ratelimit-unified-*`), and so do Codex's (`x-codex-primary-*`, `x-codex-secondary-*`, read for `openai` too). A Bot's session hands every reply's headers with its current connection to the model service (Pi's `after_provider_response`), which keeps them as the latest reading, with the plan and named limits of the last check.
- **Credentials**: a check gets the token through Pi's `getAuth`, so one about to expire is refreshed and saved as a Bot's request would save it, under the same per-connection lock.
- **Kept in memory only**: no table and no schema change. A check is reused for 5 minutes and checks of one connection are never run twice at once; a failed one keeps the last result with the error, and is not tried again on its own for a minute (ten after a 429). Signing in again, signing out or deleting forgets it; a restart starts over.
- **Never in a Bot's way**: each request has an 8-second limit and runs apart from Bots' requests; a failure shows only in the section. No prompt or tool change.

Why: the owner can see before a Bot stops on a limit how much of each subscription is left, where the connection is managed. The checks are the providers' own internal endpoints, which may change or limit callers; reading them only on demand and from replies keeps that risk on this page and off the Bots.

## A96 Computers: Bots on the owner's own computer

A Bot worked only in its sandbox or on machines Jarvy reaches over SSH. The owner's own PC — Windows, behind NAT, with an Android phone plugged in — is usually neither: Jarvy can't log in to it, and SSH wouldn't reach the logged-in desktop session anyway.

- **The computer connects to Jarvy, not the other way round**: a client on it (the desktop client, Electron, from PR 2; until then and alongside it the command-line connector `connector.mjs`) keeps one WebSocket open to `/api/devices/connect`. Jarvy relays pi-env's daemon protocol over it, so the computer is one more `RemoteExecutionEnv`, the same tools as an SSH machine. Each daemon pi-env starts is a channel: a 4-byte channel number before each binary frame, `open`/`close`/`exit` as JSON. The daemon is Jarvy's own (pi-env's packaged one for the computer's platform), fetched by the client from `/api/devices/daemon` with its SHA-256 checked.
- **Pairing**: the client signs in as the owner once, registers the computer (`POST /api/environments/devices`, a kind `device` row, v33) and keeps the 256-bit token it gets back; Jarvy stores only its SHA-256 (`environments.token_hash`). Over HTTPS the client accepts Jarvy's root certificate only after the person compares its fingerprint with Settings › 网络, and then trusts nothing else. Unpairing deletes the row: the token stops working, the client is told (close 4003) and Bots there go home.
- **Granted like a machine**: a computer is a grantable external environment (「电脑」 in the interface, `device` in code), listed first on the Environments page with its system and an online dot, and in Bot info › 授权 › 外部环境. No Bot can use it before the owner grants it, and only while the client runs and isn't paused; otherwise the tools say it is offline or paused.
- **Shells**: the client reports the shells it finds — Git Bash (not WSL's bash), bash, PowerShell 7 before Windows PowerShell. The owner picks 自动 / Git Bash / PowerShell; automatic means bash when there is one. PowerShell commands are written to a temporary BOM'd `.ps1` (UTF-8 output, exit code passed on) and run with `-NoProfile -ExecutionPolicy Bypass -File`, leaving pi-env unchanged. Windows paths are shown to Bots as `C:\…` and given to pi-env as `/c/…`.
- **Capabilities**: the client reports what else it can do (`capabilities`, empty for now), for computer use (agent-desktop) behind its own switch later.
- **The desktop client** (`desktop/`, Electron, fish m3185–m3186): Jarvy's own page in a window with a narrow `window.jarvyDesktop` (notifications, the taskbar count), the window trusting only the checked root, the computer registered with the page's sign-in and connected by the same connector code; closing hides it to the tray, start at login is off by default. Unsigned NSIS and AppImage builds on GitHub Actions, with Jarvy's version and in Jarvy's own release (one number for both, m3252–m3253); auto-update comes next. The command-line connector stays for machines without a desktop or the client (m3178).

Why: the owner's computer is where their devices, programs and desktop are; a connection from it needs no open port, no SSH server and no address that stays put, and it runs in the person's session, which computer use needs. Reusing pi-env's daemon keeps one execution model for every kind of environment.

## A97 A design system

Every page wrote its own values and its own version of the same UI: 40 spacing values, 17 font sizes, 22 radii, eight kinds of column header and seven of list row. Spacing and alignment kept going wrong one page at a time, and the desktop client's title bar, which hangs on the headers, broke with them.

- **Values only from the scales** in the [design system](design.md), as `--ui-*` variables: spacing on a 4 px grid (2, 4, 6, 8, 12, 16, 20, 24, 32), sizes with their line heights following the macOS text styles, the three weights every system font has (400, 500, 600), radii 4, 6, 8, 12, 16 and round, three shadows, three control heights.
- **Repeated UI from one part each**: column header, dialog header, list row, grouped list, card, field, button, tabs. The part owns its spacing and alignment; a page does not restyle its insides.
- **A new kind of UI extends the design system first**, a new part or a new step, and is used after.
- **Checked**: `check:architecture` rejects literal pixels where a variable is required; the end-to-end run checks alignment across pages.

Why: a 4 px grid and three weights are what design systems commonly use, so the values are few and every pair of neighbours differs visibly; weights other than 400, 500 and 600 render differently on Windows and Linux, whose system fonts have fixed weights. A nested corner is its container's radius less the padding between them, so corners stay parallel. One implementation of each part means a fix lands everywhere at once.

Consequences: existing values move to the nearest step (most by 2 px), page by page, each with before-and-after shots; titles at 650 (the Chats and Environments headers) become 600.

## A98 Background-capable `bash` and non-killing turn interrupts

When a new message interrupted a Bot mid-turn (A05), Pi's abort signal propagated straight into the running `bash` command and killed its process tree. Long-running builds, Docker installs, or test runs were discarded whenever someone asked for status or replied in the chat, forcing the Bot to restart them from scratch. Bots also had no native way to run a long command without blocking the turn or to inspect a running command's output incrementally.

- **Detaching `bash`**: `bash` keeps `{ command, timeout? }` and adds optional `waitSeconds` (default 30 s; `0` starts in the background immediately). Commands that finish within `waitSeconds` return synchronously with the same output and exit semantics as before. If `waitSeconds` elapses, or if the turn's abort signal fires while the command is running, `bash` detaches and resolves immediately with `[running] job=jN` and the output so far — leaving the process running under its own `AbortController` inside `BotJobs` (`service/bot/jobs.ts`).
- **Standalone `bash_job` tool**: a top-level tool (outside the `chat` gateway, flat enum schema for all providers) with `list`, `read` (`jobId`, optional 1-based `fromLine` and `limit`), `wait` (`jobId`, optional `waitSeconds`, default 30 s, also interruptible without killing), and `stop` (`jobId`, terminates the command).
- **Works across every work environment**: `BotJobs` runs commands through `WorkEnvironment.exec` (A50) so sandboxes, VMs, SSH machines and desktop computers all behave identically. Output is secret-masked on stream (`StreamMask`, A52), kept in a bounded ring buffer per job, and spilled to `env.temp/jarvy-job-<id>.log` once it exceeds Pi's tail limits (2,000 lines or 50 KB). `BotEnvironments` already keeps a retired environment open until active operations finish.
- **Automatic completion notification**: when a detached job exits without an active waiter and without being explicitly stopped, `BotJobs` emits a queued system notice (`kind: "job"`, `reason: "finish"`, `urgency: "queue"`, no schema change). A running Bot receives `<jobs>` steered into its turn; an idle Bot wakes with a `<notice_batch>`. Every batch tail also carries `<running_jobs>` while any background jobs are active.
- **Lifecycle & restart safety**: each `BotJobs` instance prefixes its IDs with a random 6-hex token (`j-<hex>-<n>`) so job IDs and spilled temp logs never collide across restarts with earlier entries in the persistent Pi session, and lookups for stale IDs explain that background jobs do not survive a restart. `bot.stop()` and `bot.delete()` stop running jobs silently; graceful server shutdown (`BotService.close()`) stops running jobs and records a `digest` `job` notice (`reason: "shutdown"`, `status: "stopped"`) so the Bot learns on its next batch that pre-restart jobs were stopped without waking during shutdown. Activity input parsing (`envelope-read.ts`, `contract/inputs.ts`, `web/activity/`) and live turn steps (`live-input.ts`, `live-view.ts`) render `bash_job` and job notices in English and Chinese.

Why: separating turn cancellation from process termination lets people talk to a Bot freely without destroying minutes of build or test progress, and automatic completion delivery eliminates blind polling loops.

Amends: A05 (an interrupt aborts the model turn and detaches any active `bash` command into the background rather than killing it).

## A99 Active context handoff

Pi's automatic compaction only fires near the end of the context window, so long-lived Bots accumulate summary-on-summary drift across unrelated finished tasks and lose sharpness long before hitting the window limit. Bots had no way to proactively start a fresh context stage at a clean task boundary carrying only their high-level active state.

- **One tool (`context.handoff`) in the `chat` gateway**: takes `{ text, continue? }`. The Bot authors a concise Markdown handoff note holding the high-level active state (Goal, Current state including modified files/side effects/validation state, Decisions & dead ends, Key pointers, Next steps, and Referenced messages) while dropping completed work and stale details — relying on `messages.search`, `messages.read` and `history.read` to look up specifics later.
- **Verified message citations**: message IDs cited anywhere in `text` are extracted with Jarvy's canonical `MESSAGE_ID` boundaries (A82, avoiding false positives such as `arm64` or `vm1`). More than 50 distinct IDs are rejected before staging so no citation escapes verification; every cited ID is verified as **currently readable by this Bot** via `chats.message(botId, id)`. Unknown or unreadable IDs reject the call without staging so the Bot can fix and retry; verified citations are appended as `- mNNNN sender: first line`.
- **Threshold & non-forcing batch watermark**: autonomous calls require context usage at or above `min(100_000, floor(contextWindow * 0.5))` tokens (100k for >=200k models, 50% for smaller windows). Once context reaches the threshold, the batch tail attaches a lightweight `<context tokens="..." window="..."/>` hint (never in the system prompt, preserving prompt cache); it is advisory, never forced, and Pi's automatic compaction stays active as a fallback.
- **Single append-only session file & immediate cutover**: preserves Jarvy's one-session-file-per-Bot invariant without rotating files or adding sidecar state files. Once `context.handoff` succeeds and its `toolResult` is recorded, Pi's `finishTurn` hook immediately ends the turn (`{ action: "end" }`) with no extra model round-trip. `AgentRuntime` then synchronously appends a Pi `compaction` checkpoint (`sessionManager.appendCompaction(summary, undefined, tokensBefore, { handoff: true }, true)`, keeping zero prior entries) directly to the Bot's `.jsonl` file, synchronously commits one atomic SQLite transaction resetting unread notices (A67), enqueuing open followed threads (A73), and (when `continue: true`) enqueuing a durable `handoff/continue` wake-up before disposing and reopening the same session file with the latest live system prompt and reset context usage.
- **Proactive mid-task continuation**: passing `continue: true` wakes the fresh context stage immediately with `<handoff_continue/>` without waiting for user input. Because both the compaction checkpoint in `.jsonl` and the `handoff/continue` inbox row are committed synchronously before disposal, exiting during disposal or restarting still wakes a `continue: true` Bot once while leaving `continue: false` idle. Consecutive auto-continuations without external input are hard-capped at 2 (`HANDOFF_MAX_CONTINUES`, carried in the continuation notice payload across restarts).
- **Observability**: Activity input parsing (`envelope-read.ts`, `contract/inputs.ts`, `web/activity/`) and live steps (`live-input.ts`, `live-view.ts`) render `context.handoff` steps, `<handoff_continue>`, and `<context>` watermarks in English and Chinese.

Why: appending a self-authored compaction checkpoint directly to the Bot's single append-only session file eliminates multi-pass compaction drift while preserving Jarvy's single-file session model, eliminating sidecar crash windows, and keeping full chat and History retrieval intact.

## A100 Only content copies

Everything in the window selected: a drag across the chat list picked up channel names and timestamps on the way, Ctrl+A took the whole shell — sidebar, headers, badges, avatars, buttons — and a press on a label left a caret where typing did nothing, which read as a text box that was not one. Discord, whose interface this follows, lets a person select what has meaning: a message, a file's text, what they typed themselves.

- **The shell does not select** (`user-select: none` on `body`): a drag across it turns nothing blue, a press leaves no caret, and the pointer stays an arrow.
- **Content selects for itself** (`user-select: text`): a message and the boxes that share it (a channel's notice, a thread's summary), a file's source or text, a Bot's log and a tool call's input, and every field a person types in. A value meant to be copied whole, such as a machine's public key, uses `user-select: all`.
- **Copy and quote from a selection** reads it from a message's box and from nowhere else, so it keeps working unchanged.

Why: a blue run of text and a caret both promise copying and typing. Where neither works they misstate what the interface does, and both were everywhere because no rule said otherwise.

Consequences: selecting a passage in a message still offers copy and quote; selecting anything else offers nothing. A textarea's placeholder takes the highlight on Ctrl+A, as the browser paints it, though nothing of it is copied. Anything new that a person must be able to copy has to say so in its own stylesheet.

## A101 System virtual machine sandboxes (libvirt + QEMU)

Kata Containers (A85) provided VM-level isolation around an OCI container, which left Bots facing container-shaped limitations in real development work: no `systemd`, a stripped static kernel without loadable modules, slow `virtiofs` small-file I/O across `/` and `/workspace`, no `overlayfs` on `virtiofs`, narrow `/dev` device whitelists (no `/dev/net/tun` or `/dev/fuse`), read-only `/sys`, no swap, and private cgroup v2 namespace nesting issues (breaking nested `docker run --memory`). Bots working across diverse stacks need a sandbox that behaves like a real Linux machine.

- **Replaces Kata**: `type: "vm"` on a Bot's sandbox now runs a full Ubuntu 24.04 Linux virtual machine via `libvirt` + `QEMU` (`qemu:///system`), keeping the two-tier sandbox model (`container` | `vm`) and removing Kata code cleanly.
- **Zero root setup scripts**: Jarvy drives `virsh -c qemu:///system` directly as a normal user in the `libvirt` group (requiring only standard apt packages `libvirt-daemon-system`, `qemu-system-x86`, `qemu-utils`, `cloud-image-utils`). Storage lives in a Jarvy-scoped libvirt directory pool (`/var/lib/libvirt/images/jarvy-<tag>`) so restrictive host `$HOME` permissions never block `libvirt-qemu`. Docker and libvirt checks are decoupled, so VM sandboxes run even without Docker on the host.
- **Automatic backing template**: on first VM use, Jarvy downloads the official Ubuntu 24.04 cloud image (overridable via `JARVY_VM_IMAGE_URL` with proxy env passthrough), boots a temporary builder VM, provisions Node, Python, git, build tools, CJK fonts, Playwright + Chromium, Docker Engine + Compose, `iproute2`, `tmux` and `jq` over SSH, cleans guest identity, and clones a content-addressed read-only backing volume `base-<hash>.qcow2` (pruning unreferenced older templates).
- **Dual thin qcow2 disks and bidirectional lossless `/workspace`**: every VM has a 64 GB COW OS disk (`os.qcow2`, with a 2 GB `/swapfile`) and a dedicated 64 GB ext4 data disk (`workspace.qcow2`) mounted at `/workspace` (both `discard="unmap"` + `fstrim`), eliminating `virtiofs` I/O bottlenecks. Container→VM imports existing host `bots/<id>/workspace` files on first boot and records import completion (`workspaceImported`) only after transfer succeeds so interrupted imports retry automatically; Reset performs an ACPI shutdown, wipes only `os.qcow2`, and preserves `workspace.qcow2`; VM→Container and Bot deletion with `keepFiles` distinguish confirmed volume absence from lookup/RPC failures, abort without destructive calls on indeterminate or failed export, and atomically export `/workspace` back to host `bots/<id>/workspace` over SSH before removing volumes.
- **Isolated NAT network, SSH `pi-env`, and ports**: Jarvy creates a dedicated NAT network (`jarvy-<tag>`) with a mandatory libvirt `nwfilter` (`jarvy-<tag>-iso`) blocking VM-to-VM traffic while permitting the host gateway (`host.docker.internal`) and internet (a filter installation failure aborts startup rather than starting an unfiltered VM). Per-VM ed25519 SSH credentials are sealed in existing `environments.key` / `host_keys` columns (no schema change) and injected into `/etc/jarvy/bot_authorized_keys` via NoCloud `seed.iso`. Tools run via `pi-env` over SSH (`sshEnvironment`), `<cpu mode='host-passthrough'/>` exposes nested KVM when available on the host, Stop performs ACPI shutdown, and `ports.publish` works unchanged against VM DHCP IPs.

Why: giving Bots a full Linux OS eliminates container-quirk friction across arbitrary development stacks while preserving Jarvy's single-machine ergonomics, isolation guarantees and lossless workspace semantics.

Supersedes: A85.

## A102 External service connectors

Bots needed structured access to external services (such as GitHub, Gmail, Linear and arbitrary remote HTTP MCP servers) without stuffing credentials into chat or dumping dozens of third-party tool schemas into every prompt.

- **Shared base + per-vendor modules**: `ConnectorService`, storage (v34), `Masker` redaction, OAuth coordination and `chat` gateway tools (`connectors.list / describe / call / batch / request`) are vendor-agnostic. Each provider (`github`, `gmail`, `linear`, `custom_mcp`) lives in its own module under `infra/connectors/providers/` behind `ConnectorAdapter` and registers in `registry.ts`; remote MCP servers share `infra/pi/mcp.ts` (`@earendil-works/pi-mcp`).
- **Deployment OAuth clients + token fallback where practical**: GitHub and Gmail OAuth clients come from `process.env` or `<data dir>/.env` (`JARVY_<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET`, plus optional `JARVY_PUBLIC_URL`), keeping client secrets out of the database and UI. GitHub connects to GitHub's official remote MCP server (`https://api.githubcopilot.com/mcp/`) and also retains a Personal Access Token path using the exact same MCP toolset; Gmail is OAuth only (no IMAP/SMTP). Linear uses MCP dynamic client registration.
- **Immutable preset credentials & clean two-layer permissions**: curated presets stay available to connect multiple accounts (or differently scoped tokens) for the same provider; each account gets a readable unique `slug`, optional display name, and independent Bot grants, and Bots + in-chat cards receive the connected `account` label. Preset credentials are immutable after connection (disconnect and re-add to rotate tokens or switch accounts), and editing a Custom MCP's URL or credentials revokes all Bot grants, eliminating cross-account permission inheritance. Newly connected connectors start ungranted to all Bots: Layer 1 (`connectors.request`) posts a pure synchronous grant card for one or multiple connected connectors (up to 20, with per-connector checkboxes) allowing **This time only** (bound strictly to the requesting `runId`, v35) or **Always allow** (matching A52), while Layer 2 (`connectors.call` / `connectors.batch`) always confirms every non-`readOnly` write tool on an in-chat card (with no stored write exemptions; `connectors.batch` consolidates up to 50 items onto a single preview card with shared-parameter summary and per-item checkboxes, running approved items sequentially with per-item audit rows and structured partial-failure reporting). Disconnecting, failing, or revoking a connector immediately expires all bound pending cards (persisting `expiredReason`, updating the UI, and waking waiting Bots with `question_expired`).

Why: separating per-vendor adapters from the shared connector runtime keeps each integration independently maintainable; immutable preset credentials and dropping stored write exemptions make permissions unambiguous and prevent cross-account inheritance; separating account sign-in (Settings) from synchronous Bot access grants (chat cards) and expiring pending cards on disconnect removes state drift and stranded runs.

Consequences: schema moves to v35 (`connector_grants.scope`, `run_id`, and dropping `connector_unconfirmed_tools`); `@earendil-works/pi-mcp` is declared in `package.json`. Local sandbox stdio MCP and webhook triggers remain out of scope for now.

## A103 Persistent multi-terminal in Environments

Owners needed interactive shells inside both registered external environments (SSH machines and connected Windows/macOS/Linux desktop computers) and Bot sandboxes (Docker containers and libvirt/QEMU VMs) — including running multiple concurrent interactive TUI tools (`claude`, `codex`, `agy` CLI) without losing running sessions when switching pages, closing tabs or losing browser connectivity, and without requiring `tmux` or extra software to be installed on target environments.

- **Server-side virtual terminal multiplexing (no `tmux` prerequisite)**: `TerminalService` (`service/terminals.ts`) owns every interactive PTY session in Jarvy's server process and feeds all PTY output into a headless `@xterm/headless` instance with `@xterm/addon-serialize` (5000-line scrollback, 24-bit truecolor, cursor, normal and alternate screen buffers, and terminal modes). Browser views attach over authenticated same-origin WebSockets (`/api/terminals/:id/ws`, binary frames for raw I/O and JSON frames for control): on attach or reconnect, the server sends a synchronized `snapshot` serialized at the session's dimensions and then streams live bytes, while detaching or dropping the WebSocket leaves the remote PTY running untouched. Multiple viewers can attach to the same terminal simultaneously.
- **Zero-prerequisite PTY across all four environment types**: Docker container sandboxes (`docker exec -i`), libvirt/QEMU VM sandboxes (SSH), SSH machines (SSH with `loginShell: true`), and Linux/macOS connected computers (reverse WebSocket relay) all open real PTYs through dedicated per-terminal `@earendil-works/pi-env` `openTerminal` connections (strictly confined to `infra/env/`), isolated from Bots' tool connections so Bot switches never interrupt owner terminals. Because `pi-env` 1.2.0 does not yet implement PTYs on Windows, connected Windows computers (`src/connect/win-pty.ts`) advertise the `pty` capability and compile a small cached native ConPTY helper (`CreatePseudoConsole` via built-in .NET `Add-Type`, working identically in `connector.mjs` and the Electron desktop client) driven over `pty_open` / `pty_resize` messages on the existing device WebSocket (`DEVICE_PROTOCOL = 1`).
- **Lifecycle & isolation**: stopping, resetting, switching type or deleting a Bot sandbox, deleting an SSH machine, or unpairing a computer automatically closes its open terminals. Starting a terminal on a stopped Bot sandbox automatically starts the sandbox first. Limits cap concurrent sessions at 16 per environment and 64 total.
- **Environments page UX**: the selected environment's header switches between **Overview** and **Terminal** (preserving the chosen tab when jumping between environments in the sidebar, with live active-terminal badges on sidebar rows via SSE `terminals` events). The Terminal workspace provides multiple tabs with inline double-click rename, foreground process hints, confirmation before closing a running terminal, Restart on exited sessions, full-screen focus mode, Light/Dark theme sync, CJK Unicode 11 width, OSC 52 clipboard writes, smart `Ctrl+C` (copy if selected, else `SIGINT`), `Ctrl+Shift+C/V`, and `Shift+Enter` (`ESC+CR`) for multiline TUI prompts.

Why: hosting virtual terminal state in Jarvy with `@xterm/headless` gives flicker-free, layout-accurate reconnects across full-screen TUI tools on Linux, macOS and Windows alike with zero target-side setup, no Docker image rebuilds and no nested-tmux keybinding conflicts.

Consequences: sessions survive all browser/network drops and tab closes, but end if the Jarvy server process itself restarts or the underlying target link drops. `@xterm/headless` and `@xterm/addon-serialize` are declared in `package.json` `dependencies`, and `@xterm/xterm` plus fit/web-links/unicode11 addons in `devDependencies`.

## A104 Environment file browser and direct transfer

Owners occasionally need to inspect files in a Bot's sandbox, SSH machine or connected computer — or upload/download large artifacts directly — without routing files through chat messages and chat attachment storage.

- **Transport-agnostic filesystem abstraction**: `shared/env-files.ts` defines Jarvy's own `EnvironmentFs` interface (`listDir`, `stat`, `realPath`, `exists`, `openRead`, `writeStream`, `mkdir`, `rename`, `remove`, `close`) with zero `@earendil-works/pi-env` leakage outside `infra/env/` (preserving A50 boundaries so any environment backend can be swapped independently later).
- **Dedicated pooled connections & streaming I/O**: `EnvFileService` (`service/env-files.ts`) maintains a short-lived idle-reaped connection pool (5-minute TTL, invalidated on environment stop/reset/delete/config change or device offline/pause) isolated from Bots' tool connections so large transfers never block active Bot tool calls. Downloads stream pull-based 1 MiB chunks over a single long-lived `openBinaryReader` handle (avoiding per-chunk open/close RTTs) with `Content-Disposition: attachment`, `Content-Length`, and `Cache-Control: no-store`. Uploads stream in 2 MiB coalesced batches into a sibling temporary `.jarvy-upload-*.part` file and atomically rename into place on completion, removing partial files on abort or failure. Directory listings page through `openDirReader` capped at 5,000 entries to stay responsive on large trees.
- **Safety & cross-platform paths**: all routes under `/api/environments/:id/files/*` require owner session authentication and same-origin mutation checks. Root deletion and rename are refused, deleting a symlink to a directory unlinks only the symlink (`lstat`), stopped Bot sandboxes are never auto-started silently (returning `409 sandbox_stopped` with a one-click Start sandbox UI), and Windows connected computers accept both native `C:\...` and Git Bash `/c/...` paths while displaying native Windows paths and breadcrumbs.
- **Environments page UX**: the selected environment's header switches between **Overview**, **Terminal** and **Files** (with full-screen focus mode shared with Terminal). The Files tab provides clickable breadcrumbs with editable path jump (`~` supported), parent/home/refresh navigation, live folder filter, hidden-files toggle, sortable columns (folders first), multi-file upload via picker or drag-and-drop with progress bars, cancellation and overwrite conflict prompts, streaming download, inline new folder, inline rename, inline delete confirmation and copy path.

Why: giving owners direct streaming file access across all four environment types keeps operational file transfers out of chat history and attachment storage while reusing the proven `infra/env/` transport layer without deepening architectural coupling.

Consequences: no database schema change and no new npm dependencies. Folder archive downloads and in-browser file editing remain out of scope for now.

## A105 Bot prompt, envelope, tool discovery, and skills reorganization

Over successive releases (background `bash_job`, `context.handoff`, VM sandboxes, connected desktop devices, structured Secrets, and Connectors), the Bot prompt surface had grown uneven: the static system prompt duplicated parameter-level tool documentation while retaining outdated Docker/SSH-only assumptions and missing universal guardrails; every chat batch carried an `<environment/>` footer even on pure chat turns; `chat({ action: "list" })` dumped ~17 KB of full tool manuals; and built-in skills referenced obsolete workarounds (`setsid nohup`).

- **Restructured static system prompt (`service/bot/prompt.ts`)**: reorganized into seven 1-to-1 `PromptPart`s (`Identity`, `Role`, `Skills`, `Communication`, `Workspace`, `Capabilities`, `Safety`) for clean A56 prompt-change diffs and ~32% fewer static words. `Identity` omits empty `description`/`persona` and deduplicates identical values; `Role` drops the brittle hardcoded 15-tool list and onboarding boilerplate; `Communication` adds concise conclusion-first guidance, `messages.ask` vs `messages.send`, responsiveness vs silence, and anti-ping-pong etiquette; `Workspace` removes container-only/Docker-only assumptions, adds proactive switch-back and anti-polling for `bash_job`; `Capabilities` adds `codemode` and keeps concise tips for History/Context, Connectors, and Tasks; `Safety` promotes anti-prompt-injection to every Bot, distinguishes reusable credentials from short-lived throwaway one-time codes (e.g. OTPs), and instructs breaking risky shell operations into short, verified single-purpose commands.
- **Execution environment moved from chat envelopes to workspace tools**: removed `<environment/>` from `<chat_batch>` and `<notice_batch>` tails (`service/chat/envelope.ts`, `service/bot/inbox.ts`, `service/bot/service.ts`) while keeping `envelope-read.ts` backward-compatible for historical Activity entries. Instead, `EnvironmentAnnouncer` (`infra/pi/environment-tools.ts`, reset per turn and on compaction/handoff in `infra/pi/session.ts`) prepends `[env: <name> (<cwd>)]` once on the first workspace tool call (`bash`, `read`, `write`, `edit`) of a turn or after switching environments. Envelope `<note>` wording for `<onboard>`, `<followed>`, `<instructions_changed>`, and `<changes>` was tightened and aligned with handoff and current mechanics.
- **Two-tier `chat` gateway discovery (`summary` vs `detail`)**: `BotTool` (`service/bot/tools/registry.ts`) now separates a compact one-line `summary` (returned by `chat(list)`, shrinking its payload by ~75%) from full `description` (returned on demand by `chat(describe)`). `environments.*` descriptions and `kinds/ssh.ts` (`platform`) were updated to cover container/VM sandboxes, SSH machines, and connected desktop devices uniformly.
- **Built-in skills synced**: `skills/setup/SKILL.md` adds connected desktop devices and Connectors and drops the `<environment/>` batch reference; `skills/dev-team/SKILL.md` replaces `setsid nohup … &` with `bash(waitSeconds=0)` + `bash_job` and adds Connectors alongside Secrets.

Why: separating static principles from on-demand tool manuals cuts prompt/list token noise without losing capability, keeps execution-environment awareness inside execution tools rather than chat messages, and aligns every layer with current platform features.

Consequences: no database schema change and no new dependencies; existing sessions learn the updated static prompt cleanly via A56 `<instructions_changed>` on their next batch and adopt it on restart, model switch, compaction, or handoff.

## A106 User client environment on messages

When the owner works across multiple registered desktop devices, browsers, and phones and asks a Bot to act on "my computer" (e.g. organizing local files), the Bot had no visibility into which device or OS the owner was messaging from.

- **Lightweight per-message attributes (`via`, optional `env`)**: human-sent `<message>` elements in `<chat_batch>` carry `via` (e.g. `Win-PC (Windows)`, `Desktop (macOS)`, `Web (Linux, local)`, `Mobile (iOS)`) and, when sent from a paired desktop client, `env="<deviceId>"` matching the device's ID in `environments.list`. Bot messages omit both attributes.
- **Desktop identity without token exposure**: `Connector` surfaces the server-issued device `id` from the existing `welcome` frame (no protocol change), and the Electron desktop client stores `deviceId` in `config.json` (both on new registration and automatically on reconnect for existing pairings). `preload.ts` exposes a read-only `jarvyDesktop.client()` returning `{ deviceId?, platform }` (never the device token), which `src/web/api.ts` sends on `POST /api/chats/:id/messages` as `X-Jarvy-Client` / `X-Jarvy-Device` / `X-Jarvy-Platform`.
- **Browser & loopback detection, zero DB migration**: `api/client-env.ts` validates `X-Jarvy-Device` against the owner's registered devices; for unpaired desktop clients and web/mobile browsers, it derives form factor and OS from `Sec-CH-UA-*` / `User-Agent` and appends `, local` when `fromThisMachine(remoteAddress)` is true. `ChatService` keeps recent human message origins in a bounded in-memory map (last 500 messages), populated synchronously before delivery dispatch and attached when `ChatFiles.envelope()` builds batches.

Why: attaching origin directly to human `<message>` elements keeps Bots immediately aware when the owner switches between computers and phone, lets Bots target the right `environments.switch` / `environments.request` ID without asking, and avoids any SQLite migration or protocol bump.

Consequences: no database schema change and no new dependencies; if the server restarts between saving a message and delivering it, `via`/`env` is gracefully omitted for that message. Existing desktop binaries still report `Desktop (<OS>)` via `User-Agent` until upgraded to send `X-Jarvy-Device`.

## A106b Workspace decoupling from sandbox runtime and dual-mode `server` / `client` CLI

Running Jarvy on a lightweight cloud host without Docker previously rendered Bots' `/workspace` completely unusable (failing `read`, `write`, `edit`, chat attachment transfers, and the Environments Files tab), while connecting remote compute/device hosts relied on a separate `connector.mjs` script outside the main CLI.

- **Pure-Node jailed Workspace fallback (`infra/env/workspace-fs.ts`, `service/bot/computer-workspace.ts`)**: container-type Bot sandboxes now route `/workspace` file operations (`WorkEnvironment` file methods and `EnvironmentFs` for the Files tab) directly to `bots/<botId>/workspace/` with strict `realpath` and dangling-symlink containment whenever Docker is unavailable or the container is stopped. Only `bash` (`exec`), interactive sandbox terminals, and paths outside `/workspace` require starting or having a Docker runtime. VM-type sandboxes keep their files inside `workspace.qcow2` and do not bypass to the host directory.
- **Redesigned dual-mode CLI (`src/server/cli.ts`, `src/connect/client-cli.ts`, `src/server/daemon.ts`)**: replaces legacy top-level `jarvy on|off|run|init` with symmetrical role-first subcommands:
  - `jarvy server <init|start|stop|run|status>` (control plane)
  - `jarvy client <login|start|stop|run|status|logout>` (outbound WebSocket device / compute node, sharing the exact same background daemon helper and pairing core as standalone `connector.mjs`)
- **Roadmap alignment**: establishes Phase 1 of [docs/roadmap-distributed.md](roadmap-distributed.md), laying clean groundwork for Phase 2 (encrypted S3 state sync + stateless server) and Phase 3 (remote on-demand sandbox compute pool via `jarvy client --sandbox`).

Why: separating durable workspace file access from OS-level shell execution lets Bots remain productive on lightweight Dockerless hosts and prepares the single `jarvy` binary to act cleanly as either control plane or remote compute node.

Supersedes: A27 (`jarvy on` / `jarvy off` command shape) and A84's assumption that file tools cannot work without Docker.

## A107 Encrypted S3 cloud storage, fencing lease, and stateless `jarvy server`

Hosting Jarvy on disposable or lightweight cloud VPS instances requires keeping all durable state (databases, Pi session logs, chat attachments, Bot workspaces, and the installation master key) outside any single server disk while preventing split-brain corruption when an unreachable server is replaced.

- **Zero-dependency S3 SigV4 client (`infra/cloud/s3-client.ts`)**: supports all S3-compatible object stores (Cloudflare R2, Aliyun OSS, Tencent COS, Backblaze B2, AWS S3, MinIO) including conditional writes (`If-Match` / `If-None-Match`), paginated `ListObjectsV2`, Range reads, and query-authenticated Pre-signed URLs (ready for Phase 3 direct compute-node sync).
- **Client-side AES-256-GCM envelope encryption (`infra/cloud/crypto.ts`)**: every object except the non-sensitive `lease.json` lock file is encrypted client-side with a `JVY1` header, optional gzip compression, and AAD bound to its object key (`jarvy-cloud:v1:<key>`). Keys derive from either a generated 256-bit `jarvy:v1:` recovery key or a user passphrase via `scrypt`. The local installation master key (`<config>/jarvy/<id>.key`) is sealed under the recovery key at `meta/master-key.enc` so rotated servers restore decryptable secrets, model credentials, and SSH/TLS keys automatically.
- **Single-writer fencing lease (`infra/cloud/lease.ts`)**: `<prefix>/lease.json` carries a monotonic `epoch` renewed on a heartbeat using S3 `If-Match`. Starting a second server refuses while a lease is live unless `--takeover` is passed, which bumps `epoch` atomically; the displaced server fails its next `If-Match` renewal (`412`) and triggers `onCompromised` fencing shutdown before it can overwrite newer data.
- **Tiered sync & lazy attachment hydration (`infra/cloud/sync.ts`, `workspace-sync.ts`, `infra/storage/snapshot.ts`, `infra/files/attachments.ts`)**:
  - SQLite (`jarvy.db`, `bots/*/history.db`) stays on local disk and backs up atomically via Node's native `node:sqlite` `backup()` API (keeping the last 10 DB revisions).
  - Pi `sessions/*.jsonl` sync incrementally by SHA-256; Bot `workspace/` syncs via content-addressed encrypted blobs (`workspaces/blobs/`) and versioned manifests (`workspace_rev`) with default `.jarvyignore` exclusions.
  - Chat attachments upload immutably on commit and hydrate lazily on local cache miss (`AttachmentCloudMirror`), letting small-disk VPS instances serve large attachment histories.
- **Server CLI**: `jarvy server <init|start|run|status>` accept `--storage`, `--storage-endpoint`, `--storage-region`, `--storage-access-key`, `--storage-secret-key`, `--storage-path-style`, `--recovery-key`, and `--takeover` (plus `JARVY_STORAGE_*` / `JARVY_RECOVERY_KEY` env vars), alongside standalone `jarvy server backup` and `jarvy server restore`.

Why: S3-compatible object storage avoids the POSIX locking corruption, OAuth expiry, and QPS limits of mounted consumer cloud drives while giving atomic conditional writes for split-brain prevention and zero extra npm dependencies.

Consequences: no database schema change and no new dependencies; pure local mode without `--storage` remains unchanged.

## A108 Remote on-demand sandbox compute pool (`jarvy client --sandbox`)

A lightweight cloud `jarvy server` with no local Docker still needs isolated container execution (`bash`, interactive terminals, and published web preview ports) backed by high-compute machines sitting behind NAT or company intranets without VPN.

- **Backwards-compatible WSS protocol extension (`contract/device.ts`, `infra/env/device-link.ts`, `connect/connector.ts`)**: keeping `DEVICE_PROTOCOL = 1`, compute clients advertise `capabilities: ["sandbox"]` and `SandboxNodeInfo` (`docker`, `cpus`, `memory`, `image`, `activeContainers`, `maxContainers`). The server reuses the existing multiplexed WebSocket channel with three additions: `open { container }` (runs `docker exec -i <container> /opt/jarvy/pi-env` so `WorkEnvironment`, `EnvironmentFs`, and Linux PTYs all work inside remote containers), request/response `rpc` / `rpc_result` frames for container and workspace orchestration, and `tcp_open` / `tcp_ready` binary tunnels for remote `ports.publish` forwarding.
- **Compute-node sandbox manager (`connect/sandbox-host.ts`, `connect/workspace-direct.ts`)**: `jarvy client start|run --sandbox` runs isolated containers with shared host package cache mounts (`npm`, `pip`, `uv`, `cargo`), warm-pause + LRU idle reclamation (keeping containers alive while active channels, published listening ports, or pins exist), and strict container-IP allowlisting on `tcp_open` so tunnels can never reach arbitrary intranet hosts.
- **Direct compute-node ↔ S3 Pre-signed URL workspace sync**: before executing commands in a remote container (and debounced after commands or on stop/reset), `ComputePool` (`service/bot/compute-pool.ts`) coordinates short-lived S3 Pre-signed URLs from `CloudSync` so encrypted workspace blobs transfer directly between the compute node and S3 without traversing the lightweight VPS. Unexpected power-loss divergence preserves unsynced local files under `recovered/<timestamp>/`.
- **Transparent fallback & remote port tunneling**: `Computers` delegates container execution, terminals, files, and `PublishedPorts` (`infra/net/proxy.ts` custom `Upstream.connect`) to `ComputePool` automatically when local Docker is unavailable and at least one `--sandbox` compute node is online; when all compute nodes are offline, Bots fall back seamlessly to Phase 1 jailed `/workspace` file mode.

Why: reusing the authenticated outbound WebSocket tunnel and `pi-env` protocol avoids inbound firewall/VPN requirements, keeps the VPS stateless and low-bandwidth via direct S3 Pre-signed URLs, and gives Bots isolated Linux sandboxes on disposable remote compute nodes.

Consequences: no database schema change and no new npm dependencies; existing desktop/host clients remain 100% compatible.

## A109 Cloud storage observability, compute-pool UI, and failover UX

With encrypted S3 persistence (A107) and remote sandbox compute pools (A108) in place, operators need visibility and control directly in the Web UI without inspecting CLI logs or config files.

- **Cloud Storage status & manual sync (`contract/cloud.ts`, `service/cloud.ts`, `api/routes/cloud.ts`, `web/StorageSettings.tsx`)**: adds `GET /api/cloud/status` and `POST /api/cloud/sync` surfaced under `Settings → Storage`, showing local-only vs encrypted S3 mode, bucket/prefix, endpoint, active fencing lease `epoch`, SQLite `dbRev`, last sync timestamp, sync errors, and a one-click **Sync now** action.
- **Compute pool visibility, `--sandbox-only` isolation & slot reclamation (`contract/environment.ts`, `connect/connector.ts`, `service/bot/compute-pool.ts`, `web/environment/DeviceDetail.tsx`, `EnvironmentHero.tsx`, `EnvironmentsSidebar.tsx`)**: enriches `Device` with live `SandboxNodeInfo` (`activeContainers / maxContainers`, CPU/memory capacity, image) and `ComputerInfo` with `computeNode`, `preferredComputeNode`, and `localDocker`. Adds `--sandbox-only` client mode that advertises `capabilities: ["sandbox-only"]` and rejects direct host shell/file/PTY channels on both client and server, letting Environments separate **Bot Sandboxes**, **Compute Nodes**, and **Remote Hosts** cleanly. Remote sandboxes report live CPU/RAM usage and remote host capacity through `GET /api/bots/:id/computer/resources`, and operators can reclaim any remote container slot via `POST /api/bots/:id/computer/reclaim` (flushing `/workspace` to S3 first).
- **Preferred compute node, direct Bot Workspace tab & offline snapshot browsing (`PUT /api/bots/:id/computer/compute-node`, `web/environment/SandboxComputeNode.tsx`, `web/BotInfo.tsx`, `CloudSync.ensureLocalWorkspace`)**: stores per-Bot `computeNode` preference inside `environments.connection` JSON (zero DB migration) with a unified Radix `<Select>` picker and automatic failover to other online compute nodes or Workspace-only mode when offline. Adds a direct **Workspace** tab right inside `BotInfo`, keeps **Open workspace** enabled on offline container sandboxes, hydrates `/workspace` on demand from the latest S3 snapshot if the local folder is empty, and replaces server-side KVM errors with accurate remote-container-only messaging when running via the compute pool.

Why: exposing sync health, lease fencing epoch, compute node capacity, preferred placement, and offline workspace browsing in the existing Settings and Environments surfaces completes the distributed deployment workflow without adding new screens or schema migrations.

Consequences: no database schema change and no new npm dependencies; single-machine local installations without `--storage` or `--sandbox` nodes remain clean and uncluttered.

## A110 Remote KVM/libvirt VM compute nodes (`jarvy client --sandbox`)

Lightweight cloud VPS control planes rarely offer nested KVM virtualization, whereas physical compute nodes (e.g. intranet Linux servers or home workstations) connected via `jarvy client --sandbox` often have `/dev/kvm` and libvirt ready.

- **Compute-node VM probing & protocol extension (`contract/device.ts`, `connect/vm-host.ts`, `connect/sandbox-host.ts`)**: keeping `DEVICE_PROTOCOL = 1`, `SandboxNodeInfo` advertises `vm`, `vmReason`, `vmImage`, and `activeVms`, and `capabilities` includes `"vm"` when KVM/libvirt is usable. `open` frames carry optional `sandboxKind: "container" | "vm"`; for `"vm"`, `Connector` bridges `/usr/local/bin/jarvy-pi-env` inside the managed VM over SSH directly into the existing multiplexed WSS channel, so `WorkEnvironment`, `EnvironmentFs`, interactive PTYs, and `tcp_open` port tunneling work identically across containers and remote VMs.
- **Zero-dependency client VM lifecycle & template reuse (`connect/vm-host.ts`)**: reuses `infra/env/libvirt.ts` (pure Node + `virsh`/`qemu-img`/`cloud-localds`), automatically detects and backs onto any existing `base-*.qcow2` Jarvy VM template across active libvirt pools on the host, manages per-VM ed25519 SSH credentials and `workspace.qcow2`, and adds `vm_ensure`, `vm_stop`, `vm_remove`, `vm_resize`, `vm_stats`, `vm_sync_in`, and `vm_sync_out` RPCs.
- **Direct S3 Pre-signed URL sync for remote VMs (`service/bot/compute-pool.ts`, `service/bot/computers.ts`)**: before VM boot/exec, `workspace_pull` hydrates the compute node staging folder directly from S3 and `vm_ensure`/`vm_sync_in` imports it into `/workspace`; on push/stop/reclaim/type-switch, `vm_sync_out` exports `/workspace` atomically to staging before the existing direct S3 Pre-signed URL push uploads changed blobs.
- **Transparent UI enablement (`SandboxType.tsx`, `SandboxComputeNode.tsx`, `DeviceDetail.tsx`)**: when `remoteVmAvailable` is true, switching a Bot to VM sandbox is enabled directly from a stateless VPS with no local KVM, showing KVM-capable compute nodes in the unified preferred-node selector and `Docker · KVM` runtime badges on compute nodes.

Why: reusing the same WSS channel, `pi-env` protocol, and direct S3 Pre-signed URL workspace pipeline delivers full systemd + nested-Docker Linux VMs on remote physical hosts with zero new npm dependencies and zero database schema migrations.

Consequences: remote VM sandboxes require a `base-*.qcow2` template in libvirt on the compute node (reused automatically from any existing local Jarvy pool); existing Docker-only compute nodes remain 100% compatible.

## A111 Zero-Node native `jarvy-agent` binary and single-use enrollment tokens

Connecting arbitrary LAN/cloud machines as Remote Hosts previously required Node 22+ (`connector.mjs` or `@goodfish/jarvy`) and typing the owner's account password on the target machine.

- **Zero-dependency Go `jarvy-agent` (`agent/`, `scripts/build-agent.mjs`)**: compiles into ~5.5–6.0 MiB static single binaries (`CGO_ENABLED=0`) for `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, and `win32-x64.exe` in `dist/agent/`. Implements `DEVICE_PROTOCOL = 1` over stdlib RFC 6455 WSS with pinned Root CA verification, caches the matching `pi-env` daemon from `/api/devices/daemon`, and offers simple background lifecycle commands (`join`, `on`, `off`, `status`, `logs`, `run`, `login`, `logout`).
- **Platform-issued single-use enrollment tokens (`service/bot/device-pairing.ts`, `api/routes/environments.ts`)**: `POST /api/environments/devices/pairing-token` (owner-authenticated) mints a short-lived (default 10 min) `jvy_pair_*` token stored only as a SHA-256 hash alongside the server's Root CA SHA-256 fingerprint. `POST /api/devices/enroll` (public, IP rate-limited) atomically burns the pairing token on first redemption and issues a permanent per-device token. `GET /api/devices/agent`, `/api/devices/install.sh`, and `/api/devices/install.ps1` serve the native binaries and one-line installers.
- **One-click Web UI generator (`web/environment/DeviceDetail.tsx`)**: **Environments → Add → Desktop / Host** generates ready-to-paste Linux/macOS (`curl | sh`) and Windows PowerShell commands embedding `--server`, `--token`, `--fingerprint`, and optional `--name`, with regenerate/revoke controls while preserving legacy Node `connector.mjs` as a fallback.

Why: eliminating Node and owner passwords from target machines lets any minimal Linux/macOS/Windows host join over outbound WSS in seconds while preventing credential exposure or shell-history replay.

Consequences: no database schema change and no new npm dependencies; `npm run build:agent` cross-compiles all 5 targets when Go is installed and skips gracefully otherwise.

## A112 Public deployment security hardening, TOTP 2FA, `--tls-only`, and `--no-web`

Deploying the stateless Jarvy control plane directly on the public Internet requires stronger brute-force defense, traffic/download gating, optional second-factor authentication, and surface-area reduction beyond LAN defaults.

- **Persistent dual-layer anti-brute-force & audit logs (`infra/storage/migrations/security-schema.ts`, `infra/storage/security-repository.ts`, `service/account/service.ts`)**: SQLite v37 adds `login_throttle` and `security_events`. Login failures are tracked persistently per-IP (6 fails → 15 min, 12 fails → 60 min) and globally across all IPs (20 fails → 15 min, 40 fails → 60 min) with progressive async tarpit delays (`250 ms`–`4 s`) and bounded table size. All security events (`login_success`, `login_failed`, `login_blocked`, `totp_*`, `download_denied`, `rate_limited`, `ws_auth_failed`, `device_enrolled`) are stored in SQLite (last 200) and emitted as fail2ban-friendly `[security]` log lines.
- **Zero-dependency TOTP 2FA (`service/account/totp.ts`, `api/routes/account.ts`, `web/Login.tsx`, `web/SecuritySettings.tsx`)**: implements RFC 6238 SHA-1 6-digit TOTP with ±1 step tolerance, replay protection (`totp_last_step`), sealed secret storage under `Cipher` (`account:totp`), 8 single-use hashed recovery codes, and a compact ISO 18004 QR SVG encoder rendered safely via `data:image/svg+xml`. Adds `GET /api/security`, `/api/security/totp/{setup,enable,disable,recovery-codes}`, `/api/security/sessions/revoke-others`, interactive 2FA prompts in `jarvy client login` and `jarvy-agent login`, and a local CLI recovery command (`jarvy server reset-2fa`).
- **Download gating, HTTP/WS rate limits, and transport hardening (`api/middleware/rate-limit.ts`, `api/routes/environments.ts`, `api/server.ts`, `infra/env/device-link.ts`)**: gates `/api/devices/{agent,install.sh,install.ps1,connector.mjs}` behind owner session cookie, registered `Device` token, or non-destructive active pairing token (`?token=` / `X-Pairing-Token`), plus per-IP token-bucket rate limits on all public routes and unauthenticated 401 probes. Enforces TLS `minVersion: "TLSv1.2"`, HSTS when HTTPS-only, strict `Host` validation on HTTPS redirects, total/per-IP connection limits, tightened `headersTimeout`/`keepAliveTimeout`, WS auth failure throttling, and opt-in `--trust-proxy` (honoring `X-Forwarded-For` only from loopback/LAN peers).
- **Surface-area reduction (`--tls-only`, `--no-web`, `--local-web-port`)**: `--tls-only` immediately drops non-TLS connections (`head[0] !== 0x16`) with zero plaintext reply; `--no-web` disables serving `dist/web/` on the public port (returning minimal plain `404 Not Found` for non-`/api/*` paths); optional `--local-web-port <port>` binds a separate loopback-only `127.0.0.1:<port>` listener for full Web UI access over SSH tunnel or VPN.

Why: single-owner control planes exposed to the public Internet are scanned continuously; combining persistent dual-layer throttling, TOTP 2FA, gated downloads, `--tls-only`, and `--no-web` eliminates credential-stuffing, bandwidth abuse, and web-fingerprint exposure with zero new npm dependencies.

Consequences: SQLite schema bumps to v37 (automatic online migration); existing `jarvy-agent` one-line install commands now embed `?token=<pairing-token>` in the `install.sh` / `install.ps1` and `/api/devices/agent` URLs.

## A113 Multi-component auto-update detection and safe restart

Operating a distributed Jarvy deployment across a cloud server, compute nodes (`jarvy client`), remote hosts (`jarvy-agent`), and desktop apps requires predictable version convergence without interrupting active Bot work or losing cloud state.

- **Unified version & release metadata (`contract/update.ts`, `server/shared/version.ts`, `service/update.ts`, `api/routes/update.ts`)**: adds periodic release checking (`UpdateService`, npm registry with GitHub Releases fallback, every 6 h, opt-out via `JARVY_UPDATE_CHECK=0`) exposed at `GET /api/system/update` (readable by owner sessions AND registered `Device` tokens so firewalled clients can discover releases via the server) plus `POST /api/system/update/{check,apply}`. `DeviceLinks` includes `serverVersion` in `welcome` frames (protocol stays `1`), and `GET /api/devices/agent` serves `X-Agent-Version`, `X-Agent-Sha256`, and `ETag` (`304 Not Modified`).
- **Idle auto-update for `jarvy-agent` (`agent/update.go`, `agent/update_{unix,windows}.go`, `agent/client.go`)**: on `welcome` and every 30 min, compares its own executable's SHA-256 against the server via `If-None-Match`. When a newer binary is hosted on the server, streams and verifies SHA-256 into a sibling `.new` file, waits until active channels drop to 0 (idle), and performs atomic replacement + restart (`rename` + `syscall.Exec` on Unix preserving PID/systemd supervision; `.old` swap + detached respawn on Windows). Adds `jarvy-agent update [--check]` and `--no-auto-update`.
- **Idle auto-update for `jarvy client` (`connect/updater.ts`, `connect/client-cli.ts`, `server/cli-update.ts`)**: checks `serverVersion` and `/api/system/update`, skips auto-install on git checkouts (notify only), installs `@goodfish/jarvy@<ver>` on packaged installs, waits until `connector.isIdle()`, and restarts cleanly without stopping running Docker containers or KVM VMs (exits `0` under systemd `INVOCATION_ID`, or respawns detached). Adds `jarvy client update [--check]` and `--no-auto-update`.
- **Notify + one-click/CLI update & restart for Server and Desktop (`web/About.tsx`, `server/cli-update.ts`, `desktop/src/updater.ts`)**: `Settings → About` and `jarvy server update` allow checking and applying server updates with full graceful drain + final encrypted S3 sync flush before restart. `jarvy-desktop` checks via server + GitHub Releases, notifies in the tray menu, and supports one-click download & restart (atomic `APPIMAGE` swap + `app.relaunch()` on Linux AppImage, NSIS installer launch on Windows, release page fallback elsewhere).

Why: background remote agents and compute nodes converge automatically when idle without manual SSH maintenance, while control-plane server and desktop restarts remain operator-confirmed to avoid unexpected interruptions.

Consequences: no database schema change and no new npm or Go dependencies; `scripts/build-agent.mjs` stamps `package.json` version into `AgentVersion` via `-ldflags`.

## A114 Phased, time-budgeted server shutdown and restart

A flat sequential `app.close()` without phase isolation or deadlines allows any hung subsystem (an active Bot session, remote environment connection, or stalled S3 request) to block final cloud sync, lease release, runtime lock release, and process exit — leaving a systemd-supervised server with its listening port closed while the process never terminates and the cloud lease keeps renewing.

- **Four-phase shutdown coordinator (`server/shutdown.ts`, `server/shared/shutdown.ts`, `server/cli.ts`)**: replaces the ad-hoc `shutdown()` closure with a deterministic, logged, time-budgeted pipeline:
  1. **Drain (`300 ms`)**: marks the server draining (`503 Service Unavailable` + `Connection: close` on new keep-alive requests and WS upgrades) and stops accepting new TCP connections (`stopAccepting()`) without immediately destroying active sockets, so in-flight responses (such as `202 Accepted` from `POST /api/system/update/apply`) flush cleanly.
  2. **Services (`8 s` budget, isolated per step)**: stops background schedulers, expires pending interactive question cards (`ChatQuestions.expireAll`), stops Bots with bounded `PiSession.dispose()` timeouts, closes terminals/file handles/compute/environments, and closes `DeviceLinks` with standard WS `1001 "Jarvy is stopping"` frames while underlying sockets are still open.
  3. **Network drop**: tears down any remaining TCP sockets (`server.close()`, `localWeb?.close()`, `published.close()`) so listening ports are guaranteed released before persistence finishes.
  4. **Storage & lock/lease release (`8 s` budget, always executed regardless of Phase 2 timeouts)**: runs bounded final `CloudSync` flush (`5 s`) followed unconditionally by `CloudLease.release()` (`3 s`), closes SQLite (`Store.close()`), releases `.runtime.lock`, and removes `jarvy.pid`. Only after ports, local lock, and cloud lease are released does detached self-respawn run for non-systemd deployments.
- **Hard watchdog & double-signal escalation**: arms a `20 s` process-level watchdog (strictly below systemd's `TimeoutStopSec=30s`) that logs the stalled phase and forces exit so systemd always supervises restarts cleanly; a second `SIGINT`/`SIGTERM` escalates immediately instead of being silently ignored.
- **Bounded S3 I/O (`infra/cloud/s3-client.ts`, `infra/cloud/lease.ts`, `infra/cloud/sync.ts`)**: enforces a default `30 s` timeout on every S3 request (combining caller `AbortSignal`s) and tighter per-operation shutdown signals so network/proxy stalls can never wedge final flush or lease release.

Why: separating graceful business drain from mandatory persistence/lock release guarantees sub-3-second clean restarts (zero 60 s cloud lease wait) and eliminates half-dead "port closed, process hung" failure modes under both `systemctl restart` and in-app self-updates.

Consequences: no database schema change and no new dependencies; shutdown logs emit per-phase timings and explicit timeout diagnostics when a subsystem fails to stop within its budget.

## A115 Standalone `jarvy-node` CLI, unified node role, and streamlined Add-Environment UX

Bundling the compute-node CLI inside `@goodfish/jarvy` forced every compute node to install heavy server dependencies (`sharp`, `hono`, Pi packages, frontend assets), while `--sandbox-only` duplicated access-control policy already enforced by per-Bot environment grants (`environment_grants`).

- **Shared pure-Node primitives & boundary rules (`src/common/daemon.ts`, `src/common/libvirt.ts`, `scripts/check-boundaries.mjs`)**: extracts daemon lifecycle and libvirt helpers into `src/common/` (Node stdlib + `src/contract` only) and enforces strict isolation: `src/connect/` never imports `src/server/`, and `src/server/` never imports `src/connect/`.
- **Zero-dependency server-served `jarvy-node` bundle (`src/connect/node-cli.ts`, `scripts/bundle-server.mjs`)**: bundles `src/connect/node-cli.ts` with `ws` inlined into a single zero-dependency ESM executable (`dist/server/jarvy-node.mjs`) distributed directly inside `@goodfish/jarvy` and served by the Jarvy server at `GET /api/devices/node.mjs` + `GET /api/devices/install-node.sh` (gated by A112 download auth with pinned Root CA verification and `X-Pairing-Token` headers). The bundle omits the root `package.json` version so UI/server-only releases preserve its exact SHA-256 and connected compute nodes receive `304 Not Modified` without unnecessary restarts. Adds zero-password `jarvy-node join`, `on`/`off`, `logs`, and content-addressed idle auto-update (`ETag`/`X-Node-Sha256` atomic bundle replacement). Removes `jarvy client` from `src/server/cli.ts` with a direct migration error.
- **Unified compute-node role (supersedes `--sandbox-only` in A109)**: removes `--sandbox-only`, `disableHost`, and `allowsHost` across client, server, and UI. Every `jarvy-node` hosts Docker/KVM sandboxes for the compute pool and is available as a grant-gated host environment without requiring role flags.
- **Streamlined Add-Environment UI (`web/environment/DeviceConnect.tsx`, `DeviceDetail.tsx`, `MachineForm.tsx`)**: Compute node uses one-time pairing token generation for `jarvy-node` (one-line `install-node.sh` + re-pair `jarvy-node join`); Desktop / Host keeps `jarvy-agent` one-line join plus a Desktop App pointer and drops the legacy `connector.mjs` / `jarvy client` section; SSH adds a concise outbound firewall/security-group prerequisite hint.

Why: separating the server and compute-node CLIs makes compute-node installs near-instant with zero native dependencies, unifies onboarding around single-use pairing tokens across both `jarvy-node` and `jarvy-agent`, and relies on a single authorization mechanism (per-Bot grants) instead of overlapping host-access flags.

Consequences: no database schema change and no new dependencies; existing `jarvy client` deployments migrate to `jarvy-node` (`~/.config/jarvy-node` or `--config-dir ~/.config/jarvy-client`).

## A118 Local-only backend health observability, rolling logs, and pre-mortem sampling

Running Jarvy with external CLI agent backends on memory-constrained VPS hosts requires diagnosing memory spikes, OOM/unclean restarts, event loop stalls, disk growth, and background network/sync errors directly from the UI without adding external monitoring stacks or cloud sync overhead.

- **Local-only storage (`<dataDir>/health/` and `<dataDir>/logs/`)**: `HealthStore` persists 60 s memory/event-loop samples (`samples.jsonl`, 24 h rolling cap), throttled threshold/crash events (`events.jsonl`, 400-entry cap), and a clean-shutdown marker (`.health-marker`, recording an `unclean_shutdown` event on startup if the prior run did not finish graceful shutdown). `ServerLogger` captures redacted structured logs (`logs/server.jsonl`, 2 MB x 5 rotation, 7-day retention) including a reversible console tap for existing `[module]` warnings/errors. Neither directory is added to `CloudSync` upload paths or SQLite schemas.
- **Process RSS & storage attribution (`infra/health/process-stats.ts`, `storage-scan.ts`, `service/health.ts`)**: reads host RAM/swap (`/proc/meminfo` with `node:os` fallback), inspects child process RSS via `/proc` (zero subprocess spawns) paired with optional `BotSession.processInfo()` hints to attribute CLI subprocess memory to specific Bots, tracks `monitorEventLoopDelay()`, and runs cached (10 min / on-demand) `statfs` + `<dataDir>` bucket scans.
- **Authenticated API & Settings → System Health UI (`api/routes/health.ts`, `web/HealthSettings.tsx`, `web/health/MemoryChart.tsx`)**: exposes `GET /api/health/overview`, `GET /api/health/logs`, `POST /api/health/scan-storage`, and `GET /api/health/diagnostics` (redacted JSON snapshot) behind standard session auth, rendered in a dedicated Settings tab with a zero-dependency SVG 24 h memory trend, active process RSS list, storage breakdown, anomaly feed, and filterable log viewer.

Why: keeping health telemetry in local rolling JSONL files avoids SQLite write contention, schema migrations, and S3 bandwidth while preserving pre-mortem memory trends across unexpected crashes and restarts.

Consequences: no database schema change and no new dependencies; health data is host-local by design and does not transfer across stateless server replacements.

## A119 Direct deletion of in-use model connections/models and on-demand catalog refresh

Blocking deletion of a provider connection or individual model with `409 Conflict` (`connection_in_use`) whenever any Bot referenced it forced owners to visit every Bot one by one to switch models before removing an obsolete or rotated provider. Separately, built-in non-CLI connections only refreshed `pi.dev`'s model catalog on a 4-hour background interval (or full reset), ignoring `?refresh=1` on `/catalog` and offering no manual refresh button when a provider released new models.

- **Direct deletion with atomic unbind & runtime stop (`infra/storage/model-connection-repository.ts`, `service/models/service.ts`, `service/bot/service.ts`)**: removes the `in use` conflict checks from `DELETE /api/model-connections/:id` and `DELETE /api/model-connections/:id/models` (and deletes the dead `connection_in_use` error code). In a single SQLite transaction, affected Bots are reset to `connection_id=NULL, model_id=''` (matching A62 `reset()` semantics) before the connection or model row is deleted; `BotService.modelsCleared()` then stops every loaded affected Bot (`bot.stop()`, aborting any active turn and disposing its session) and publishes a `bots` refresh event. `reset()` uses the same `modelsCleared()` path when removed models were in use.
- **Inline affected-Bot confirmation (`web/ProviderEditor.tsx`, `web/ModelSettings.tsx`)**: replaces the browser-native `confirm()` with inline confirmation bars matching the existing reset confirmation styling — naming affected Bots both when deleting a provider and when saving after unchecking/removing saved models currently assigned to Bots.
- **Lightweight manual catalog refresh (`service/models/service.ts`, `web/ProviderEditor.tsx`)**: honors `refresh=1` in `ModelService.catalog()` and `ModelService.builtinModels()` by invoking `await this.models.check()` before reading the overlaid catalog, and adds a **Refresh catalog** button to built-in non-CLI provider editors that merges newly available models as unselected drafts without altering already selected models or Bot dropdowns.

Why: owners can tear down or prune providers in one step without leaving running sessions pinned to deleted credentials, while newly published models on signed-in built-in providers can be fetched on demand without noise or automatic model-list churn.

Consequences: no database schema change and no new dependencies; `connection_in_use` is removed from `contract/errors.ts` and i18n dictionaries.

## A120 Remove Anthropic built-in sign-in and enforce global Claude model blocklist

Jarvy adopts a product policy excluding Anthropic built-in provider logins and blocking Claude models across every provider path while preserving protocol compatibility for non-Claude providers.

- **Single policy module (`server/shared/model-policy.ts`)**: defines `isBlockedProvider`, `isBlockedBaseUrl`, `isBlockedModel`, and `isBlockedConnection` covering Anthropic provider IDs, `*.anthropic.com` endpoints, and Claude/Anthropic-namespaced model IDs or display names. The `anthropic-messages` wire protocol itself is not blocked so non-Claude providers (MiniMax, Fireworks, Kimi Coding, and compatible gateways) continue working normally.
- **Removal of Anthropic built-in provider & quota (`infra/pi/providers.ts`, `infra/pi/catalog.ts`, `infra/pi/quota/index.ts`, `contract/models.ts`, `web/provider-logos/`)**: filters `anthropic` out of built-in providers, removes Anthropic OAuth/API-key quota checks (`infra/pi/quota/anthropic.ts`) and brand asset (`anthropic.svg`), and strips Claude entries from aggregator catalogs (OpenRouter, GitHub Copilot, Amazon Bedrock, Cloudflare/Vercel AI Gateway, OpenCode, Radius) and CLI model listings.
- **Full-stack enforcement (`infra/storage/model-connection-repository.ts`, `infra/storage/bot-repository.ts`, `infra/models/discovery.ts`, `infra/pi/auth.ts`, `infra/pi/model.ts`, `service/models/service.ts`, `service/bot/model.ts`)**: rejects creating/updating blocked providers or `*.anthropic.com` base URLs, saving/discovering/autoconfiguring Claude models, starting OAuth login on legacy Anthropic connections, selecting blocked models for Bots, or installing/running legacy blocked models at runtime (`provider_blocked` / `model_blocked`), while keeping deletion enabled so upgraded databases can remove legacy entries cleanly.

Why: centralizing the predicate in `server/shared` guarantees consistent enforcement across catalog listing, custom API configuration, and runtime execution without duplicating rules or breaking unrelated providers that speak the Anthropic Messages wire protocol.

Consequences: no database schema change and no new dependencies; adds `provider_blocked` and `model_blocked` to `contract/errors.ts` and i18n dictionaries; documented in `README.md` and `README.zh-CN.md`.



