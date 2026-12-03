import { Type } from "typebox";
import { ChatError } from "../../../shared/chat.js";
import { chatDetail, chatRows, threadRow } from "../chat-views.js";
import { botRows } from "../roster.js";
import { exportJsonToTempFile, ListQueryFields, paginateList } from "./list-query.js";
import { None, tool } from "./registry.js";

const LIST_MAX_BYTES = 7_000;

const Name = (description: string) => Type.String({ minLength: 1, maxLength: 80, description });

/** Members and Bots, chats, channels, threads and channel groups: who is here, and the structure of the conversation. */
export const chatTools = [
  tool("members.list", {
    summary: "List all people and Bots with names, kinds, and descriptions (self=true is you).",
    detail: "List every member, people and Bots: name, kind (user for a person, or bot) and description; self=true is you. Use these names to @-mention someone, add them to a channel or DM them.",
  },
    None, (_args, context) => context.chats.channels.profiles(context.bot).map(member => ({ name: member.name, kind: member.kind,
    ...(member.description ? { description: member.description } : {}), ...(member.id === context.bot ? { self: true } : {}) }))),
  tool("bots.list", {
    summary: "List all Bots, their run state/activity, which one is the main agent Bot, and optional environments.",
    detail: "List every Bot and its run state. Read-only; it changes nothing. People and Bots can all see every Bot's name and state; this is not private. For each Bot: name; self=true is you; agent=true is the agent Bot, the owner's helper for running this chat platform: ask it to create or change a Bot, give a Bot a model, see a Bot's usage, or delete a Bot, channel or channel group; status (stop: not running, idle, or running). While it runs, activity is what it is doing (reasoning, texting: writing text, tool_calling, or asking: waiting for a person's answer), chats are the chats it is handling this turn (only those you can read), and otherChats is how many others there are. If its last turn failed, error is the error code. With environments=true, each Bot also has environment: its default work environment, the one it is in now (current) and the ones it may use. You come first, then the rest by name.",
  },
    Type.Object({ environments: Type.Optional(Type.Boolean({ description: "Also give each Bot's work environments" })) }, { additionalProperties: false }), ({ environments }, context) => botRows(context.chats, context.bot, context.scope.roster(),
    environments ? id => context.scope.places.summary(id) : undefined)),
  tool("chats.list", {
    summary: "List your DMs, channels, and followed threads (open threads by default; filterable, paginated, or exportable with to_file).",
    detail: "List the chats you are in: DMs, channels and followed threads. By default status='open' omits finished (done) threads so active chats stay compact; pass status='done' or 'all' to include finished threads, type to filter ('all'|'dm'|'channel'|'thread'), query to match title/topic/member names, limit/offset to paginate, or to_file=true to export the full filtered list to temp/.",
  },
    Type.Object({
      type: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("dm"), Type.Literal("channel"), Type.Literal("thread")])),
      status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("all")], { description: "Thread status filter: open (default), done, or all" })),
      ...ListQueryFields,
    }, { additionalProperties: false }), async (input, context, { signal }) => {
    const all = chatRows(context.chats, context.bot);
    const typeFilter = input.type ?? "all";
    const statusFilter = input.status ?? "open";
    const q = input.query?.trim().toLowerCase();
    let hiddenDoneThreads = 0;
    const filtered = all.filter(row => {
      if (typeFilter !== "all" && row.type !== typeFilter) return false;
      if (row.type === "thread") {
        const isDone = row.status === "done";
        if (statusFilter === "open" && isDone) { hiddenDoneThreads++; return false; }
        if (statusFilter === "done" && !isDone) return false;
      }
      if (q) {
        const hay = `${row.title} ${row.topic ?? ""} ${row.section ?? ""} ${(row.with ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    if (input.to_file) {
      return exportJsonToTempFile(context.scope.workspace, "chats", filtered, filtered.length, signal);
    }
    const page = paginateList(filtered, { offset: input.offset, limit: input.limit, defaultLimit: 50, maxBytes: LIST_MAX_BYTES });
    return {
      chats: page.items,
      total: page.total,
      ...(hiddenDoneThreads ? { hiddenDoneThreads } : {}),
      ...(page.hasMore ? { hasMore: true, nextOffset: page.nextOffset } : {}),
    };
  }),
  tool("chats.info", {
    summary: "Get one chat's members, full notice or thread summary (marks it read), unread state, and edit permission.",
    detail: "Details of one chat: members, the channel topic, the full notice or thread summary, your unread count and read position, and whether you subscribe; threads also give their title, status, channel and source message. Members mark the channel's creator and admins (role), and canEdit says whether you can change the chat with chats.update. Reading a notice or summary counts as having seen that version.",
  },
    Type.Object({ chatId: Type.String() }, { additionalProperties: false }), ({ chatId }, context) => {
    const chat = context.chat(chatId);
    context.oversee(chat, "chats.info");
    return { ...chatDetail(context.chats, context.bot, chat), ...(context.isMember(chat) ? {} : { member: false }) };
  }),
  tool("chats.create", {
    summary: "Create a channel with optional topic, channel group (section), and initial members.",
    detail: "Create a channel. You become a member and its creator, so you can change it later with chats.update; the result has its chatId. members: names of the members to add (see members.list). section: the name of an existing channel group (see sections.list); leave it out for no group.",
  },
    Type.Object({ name: Name("Channel name"), topic: Type.Optional(Type.String({ maxLength: 200 })), section: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      members: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { maxItems: 50 })) }, { additionalProperties: false }), (input, context) => {
    const members = context.members(input.members ?? []);
    const id = context.chats.channels.createChannel(context.bot, { name: input.name, topic: input.topic, sectionId: input.section ? context.section(input.section) : null,
      memberIds: members.map(member => member.id) });
    const chat = context.chat(id);
    return { chatId: id, name: chat.title, members: chat.memberIds.map(memberId => context.chats.member(memberId)?.name) };
  }),
  tool("chats.update", {
    summary: "Update a channel's name/topic/section/notice or a thread's title/status/summary.",
    detail: "Change a chat you are in. Channels: name, topic, section (a channel group's name; an empty string takes it out of its group) and notice. Threads: title, status (open or done) and notice (the summary). notice is Markdown and replaces the whole text. Only the owner and the channel's creator and admins can change a channel; a thread also those taking part in it (its root's author, and whoever replied or was @-mentioned in it). chats.info says whether you can (canEdit); if you can't, ask one of them.",
  },
    Type.Object({ chatId: Type.String(), name: Type.Optional(Name("Channel name")), topic: Type.Optional(Type.String({ maxLength: 200 })), section: Type.Optional(Type.String({ maxLength: 80 })),
      notice: Type.Optional(Type.String({ minLength: 1, maxLength: 20000 })), title: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("done")])) }, { additionalProperties: false }), (input, context) => {
    const chat = context.chat(input.chatId), chats = context.chats, bot = context.bot;
    const channelChange = input.name !== undefined || input.topic !== undefined || input.section !== undefined;
    const threadChange = input.title !== undefined || input.status !== undefined;
    if (!channelChange && !threadChange && input.notice === undefined) throw new ChatError(400, "Nothing to update");
    if (channelChange && chat.type !== "channel") throw new ChatError(400, "Only channels have a name, topic and section");
    if (threadChange && chat.type !== "thread") throw new ChatError(400, "Only threads have a title and status");
    if (channelChange) chats.channels.updateChannel(bot, chat.id, { name: input.name, topic: input.topic,
      sectionId: input.section === undefined ? undefined : input.section === "" ? null : context.section(input.section) });
    if (threadChange) chats.threads.update(bot, chat.id, { title: input.title, status: input.status });
    const note = input.notice === undefined ? null : chats.channels.setNote(bot, chat.id, input.notice);
    const updated = context.chat(chat.id);
    const section = updated.sectionId ? chats.channels.sections(bot).find(item => item.id === updated.sectionId)?.name : undefined;
    return { chatId: chat.id, title: updated.title, ...(updated.type === "channel" ? { topic: updated.topic, section: section ?? null } : {}),
      ...(updated.type === "thread" ? { status: updated.status } : {}), ...(note ? { noticeVersion: note.version } : {}) };
  }),
  tool("chats.addMembers", {
    summary: "Add members by name to a channel you are in.",
    detail: "Add members to a channel you are in, by name (see members.list). Only people can remove members from a channel or delete channels and channel groups, and the agent Bot (see bots.list) once the owner confirms.",
  },
    Type.Object({ chatId: Type.String(), members: Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { minItems: 1, maxItems: 50 }) }, { additionalProperties: false }), (input, context) => {
    const chat = context.chat(input.chatId), members = context.members(input.members);
    if (chat.type !== "channel") throw new ChatError(400, "Members are added to channels");
    const added: string[] = [], already: string[] = [];
    for (const member of members) {
      if (chat.memberIds.includes(member.id) || added.includes(member.name)) { already.push(member.name); continue; }
      context.chats.channels.addMember(context.bot, chat.id, member.id);
      added.push(member.name);
    }
    return { chatId: chat.id, added, ...(already.length ? { already } : {}) };
  }),
  tool("chats.subscribe", {
    summary: "Subscribe or unsubscribe to receive every new message in a channel or thread live.",
    detail: "Subscribe to a channel or thread, or stop. Normally you only get new messages in channels and threads when you are @-mentioned. While you subscribe, every new message there (with or without an @, whoever it mentions, from a person or a Bot) is sent to you at once and interrupts what you are doing. Subscribe only while you need to follow something live, and stop when you are done; you don't have to reply to every message you get this way. Subscribing to a channel doesn't include its threads; subscribing to a thread also follows it.",
  },
    Type.Object({ chatId: Type.String(), subscribed: Type.Boolean() }, { additionalProperties: false }), (input, context) => {
    const target = context.chat(input.chatId);
    if (!context.isMember(target)) throw new ChatError(403, "You can read this chat but you aren't in it; join a channel with chats.join first");
    const chat = context.chats.subscribe(context.bot, target.id, input.subscribed);
    return { chatId: chat.id, type: chat.type, subscribed: chat.subscribed, ...(chat.type === "thread" ? { following: chat.following } : {}) };
  }),
  tool("threads.list", {
    summary: "List a channel's threads (open by default; supports status, query, limit/offset pagination, and to_file).",
    detail: "List a channel's threads: title, status, reply count, time of the last reply, source message, and whether you follow or subscribe. status is open by default; done and all also work. Supports query, limit/offset pagination, and to_file=true.",
  },
    Type.Object({
      chatId: Type.String({ description: "Channel ID" }),
      status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("all")])),
      ...ListQueryFields,
    }, { additionalProperties: false }), async (input, context, { signal }) => {
    const status = input.status ?? "open";
    const channel = context.chat(input.chatId);
    if (channel.type !== "channel") throw new ChatError(400, "Threads belong to channels");
    context.oversee(channel, "threads.list");
    const q = input.query?.trim().toLowerCase();
    const filtered = context.chats.threads.list(context.bot, input.chatId)
      .filter(entry => status === "all" || entry.chat.status === status)
      .map(entry => threadRow(context.chats, entry))
      .filter(row => !q || `${row.title} ${row.root?.preview ?? ""}`.toLowerCase().includes(q));
    if (input.to_file) {
      return exportJsonToTempFile(context.scope.workspace, "threads", filtered, filtered.length, signal);
    }
    const page = paginateList(filtered, { offset: input.offset, limit: input.limit, defaultLimit: 30, maxBytes: LIST_MAX_BYTES });
    return {
      threads: page.items,
      total: page.total,
      ...(page.hasMore ? { hasMore: true, nextOffset: page.nextOffset } : {}),
    };
  }),
  tool("threads.follow", {
    summary: "Follow or unfollow a thread (tracks unread replies in chats.list without interrupting).",
    detail: "Follow or unfollow a thread. Followed threads appear in chats.list, and their new replies count as unread for you without interrupting you (use chats.subscribe to get them live). Posting in a thread or being @-mentioned in it follows it for you. Unfollow one that no longer concerns you while it is still open; a thread that is done drops out of your unread by itself.",
  },
    Type.Object({ chatId: Type.String({ description: "Thread ID" }), following: Type.Boolean() }, { additionalProperties: false }), (input, context) => {
    if (!context.isMember(context.chat(input.chatId))) throw new ChatError(403, "You can read this thread but you aren't in its channel; join it with chats.join first");
    const chat = context.chats.threads.setFollowing(context.bot, input.chatId, input.following);
    return { chatId: chat.id, following: chat.following };
  }),
  tool("sections.list", "List the channel groups (sections) with their IDs and names.",
    None, (_args, context) => context.chats.channels.sections(context.bot).map(section => ({ id: section.id, name: section.name }))),
  tool("sections.create", "Create a channel group.",
    Type.Object({ name: Name("Group name") }, { additionalProperties: false }), (input, context) => {
    const section = context.chats.channels.createSection(context.bot, { name: input.name });
    return { id: section.id, name: section.name };
  }),
  tool("sections.update", "Rename a channel group. section: its current name or ID.",
    Type.Object({ section: Type.String({ minLength: 1, maxLength: 80 }), name: Name("New name") }, { additionalProperties: false }), (input, context) => {
    const section = context.chats.channels.updateSection(context.bot, context.section(input.section), { name: input.name });
    return { id: section.id, name: section.name };
  }),
];
