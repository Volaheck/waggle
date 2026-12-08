import type Anthropic from "@anthropic-ai/sdk";
import { Api, Bot, BotError, GrammyError, InlineKeyboard, type Transformer } from "grammy";
import type { Message, Update, User as TelegramUser } from "grammy/types";
import { migrateChat } from "../core/chat-migration.js";
import {
  allChats,
  approvedChats,
  attachLegacyData,
  chatsOfUser,
  getChat,
  isApproved,
  legacyStats,
  registerChat,
  resumeChronicle,
  setAnnouncements,
  setChatStatus,
  setCurrentChat,
  setIdeas,
  setInterjections,
  type Chat,
} from "../core/chats.js";
import type { Config } from "../core/config.js";
import type { Sql } from "../core/db.js";
import { chatEndUserId, monthSpendUsd, PREMIUM_REPLY_PURPOSE, recordUsage } from "../core/llm.js";
import type { MemberReminder } from "../core/member-reminders.js";
import { mergeSeedUser, rankCards, unlinkedCards, type UnlinkedCard } from "../core/merge.js";
import { saveMessage, updateEditedMessage } from "../core/messages.js";
import { imageOf } from "../core/pictures.js";
import { catchupFor } from "../core/chronicle.js";
import { escapeHtml, nameKey, truncate } from "../core/text.js";
import { accountByUsername, fullName, getUser, markLeft, SERVICE_TG_IDS, type User } from "../core/users.js";
import { chatWishes, keepsOut } from "../core/wishes.js";
import { memberClock, PLACE_ZONES_PURPOSE, PLACE_ZONES_TIMEOUT_MS, placeZones } from "../core/zones.js";
import { nextConsolidationRetryAt } from "../worker/consolidate.js";
import { lastSuccessfulRunAt, passDueAt, pendingStats } from "../worker/extract.js";
import type { Note, NoteStatus } from "../worker/announcements.js";
import { setIdeaStatus, type IdeaStatus } from "../worker/ideas.js";
import { chatBudgetUsd, nextExtractionRetryAt, passSchedule } from "../worker/scheduler.js";
import { registerCatalog } from "./catalog.js";
import { catchupHtml, clampTelegram, countOf, formatDate, userHeader } from "./format.js";
import { registerAliases } from "./aliases.js";
import { BUSINESS_UPDATES, businessRemindersOn, registerBusiness } from "./business.js";
import { registerPortrait } from "./portrait.js";
import { portraitsOn } from "../worker/portrait.js";
import { createAssistant, isAddressedToBot, repliesSpendUsd, type Assistant, type AssistantDeps } from "./assistant.js";
import { registerProjectAsks } from "./project-asks.js";
import { chatLanguage, registerReminders } from "./reminders.js";
import { createSelfEdits, registerSelfEdits, type SelfEdits } from "./self-edits.js";
import { createInterjector, type Interjector } from "./interjector.js";
import { createPerformer, topicGone, type Performed, type Replay } from "./later.js";
import { commandArgs, createKit, decodeStartParam, encodeChat, mediaTypeOf, realReply, type BotContext, type Scope } from "./kit.js";
import { isInChat, MembershipCache } from "./membership.js";
import { registerNotes } from "./notes.js";
import { outgoingLog } from "./outgoing.js";
import { registerProfile } from "./profile.js";

export interface BotDeps {
  sql: Sql;
  config: Config;
  /** Without it the bot does not answer mentions (no ANTHROPIC_API_KEY). */
  anthropic?: Anthropic;
  /** Tests shorten the answers' rate limits. */
  answerLimits?: AssistantDeps["limits"];
  /** Tests stand in for the download of a picture. */
  fetchImage?: AssistantDeps["fetchImage"];
  /** Tests shorten the time between two looks at a chat for an interjection. */
  interjectionDebounceMs?: number;
  /** Tests stand in for Telegram here: installed first, so the log of the bot's own messages runs on top of it. */
  transport?: Transformer;
}

const GROUP_COMMANDS = [
  { command: "who", description: "Who's this? /who @username or as a reply" },
  { command: "people", description: "All members" },
  { command: "top", description: "Project rating" },
  { command: "chronicle", description: "Chronicle: what people talked about" },
  { command: "catchup", description: "What I missed (sent to DM)" },
  { command: "whoknows", description: "Who knows a topic" },
  { command: "aliases", description: "What people and projects are called here" },
  { command: "help", description: "What the bot can do" },
];

const PRIVATE_COMMANDS = [
  { command: "me", description: "My card" },
  { command: "catchup", description: "What I missed" },
  { command: "chronicle", description: "Chronicle" },
  { command: "people", description: "Members" },
  { command: "top", description: "Project rating" },
  { command: "whoknows", description: "Who knows a topic" },
  { command: "aliases", description: "What people and projects are called here" },
  { command: "addproject", description: "Add your project" },
  { command: "whatyouknow", description: "What the bot knows about me" },
  { command: "portrait", description: "A private portrait of my character" },
  { command: "forgetme", description: "Delete everything about me" },
  { command: "help", description: "What the bot can do" },
];

const HELP_TEXT = [
  "🐝 <b>Waggle — the chat's chronicler</b>",
  "",
  "I read the chat and keep a chronicle, member cards and a project catalog. In the group I mostly keep quiet: mention me or reply to my message and ask about the people here, their projects or what the chat discussed. Now and then, when the chat is back on an old argument, I may chip in uninvited.",
  "",
  "<b>People</b>",
  "/me — your card: fix, add, hide",
  "/who @username — who this is (or reply to a message with the command)",
  "/people — all members",
  "/whoknows topic — who knows the topic",
  "/alias me Name — what the chat calls you (/aliases — all such names)",
  "",
  "<b>Projects</b>",
  "/top — the chat's project rating",
  "/project name — project card, 👍 vote",
  "/addproject link description — add yours",
  "",
  "<b>Chat</b>",
  "/catchup — what you missed (sent to DM; /catchup 12 — last 12 hours)",
  "/chronicle — chronicle: what people talked about",
  "Mention me with «remind me in 2 months to …» (any language) — I'll remind you here and in DM; «remind Kate in an hour to …» — I'll tag them here then",
  "Mention me with «in 2 hours set my tagline to …», «tomorrow at 9 sum up the night» or «on Monday at 9 /top» — I'll do it then, as if you had just asked",
  "Mention me with «don't joke about my weight» or «write to me shorter» (a chat admin: «don't write about politics here») — I'll keep to it in my answers; ↩️ under my receipt or «you can joke about it again» takes it back",
  "",
  "<b>Privacy</b>",
  "/whatyouknow — everything I know about you · /forgetme — delete it",
].join("\n");

function forwardSourceOf(message: Message): string | null {
  const origin = message.forward_origin;
  if (!origin) return null;
  if (origin.type === "channel") return origin.chat.title ?? null;
  if (origin.type === "chat") return origin.sender_chat.title ?? null;
  if (origin.type === "user") return [origin.sender_user.first_name, origin.sender_user.last_name].filter(Boolean).join(" ");
  return origin.sender_user_name;
}

function messageText(message: Message): string {
  return (message.text ?? message.caption ?? message.poll?.question ?? "").trim();
}

/** Notes about the chat itself (an upgrade to a supergroup, forum topics) are not conversation. */
function isChatServiceNote(message: Message): boolean {
  return Boolean(
    message.migrate_to_chat_id ||
      message.migrate_from_chat_id ||
      message.forum_topic_created ||
      message.forum_topic_edited ||
      message.forum_topic_closed ||
      message.forum_topic_reopened ||
      message.general_forum_topic_hidden ||
      message.general_forum_topic_unhidden,
  );
}

/** Posts of a linked channel, anonymous admins and channel identities have no person behind them. */
function isAnonymousPost(message: Message, from: TelegramUser | undefined): boolean {
  return Boolean(message.sender_chat || message.is_automatic_forward) || (from !== undefined && SERVICE_TG_IDS.includes(from.id));
}

/** The group a failed call was about and the supergroup it became, when Telegram says it was upgraded. */
function upgradeOf(error: unknown, fallbackChatId?: number): { from: number; to: number } | undefined {
  if (!(error instanceof GrammyError) || error.parameters.migrate_to_chat_id === undefined) return undefined;
  const from = typeof error.payload.chat_id === "number" ? error.payload.chat_id : fallbackChatId;
  return from === undefined ? undefined : { from, to: error.parameters.migrate_to_chat_id };
}

/** An unlinked card is offered for a newcomer only while it has written within this many days. */
const CARD_OFFER_ACTIVE_DAYS = 60;
const CARD_OFFER_BUTTONS = 6;
/** Questions to the owners about newcomers, per chat per day: a crowd joining at once does not flood their DMs. */
const CARD_OFFERS_PER_CHAT_PER_DAY = 10;

const CHAT_LABELS: Record<string, string> = { pending: "⏳ pending", approved: "✅ active", rejected: "🚫 rejected", left: "👋 left" };
const NOTE_STATUS_LABELS: Record<NoteStatus, string> = {
  pending: "still to be posted",
  sending: "being posted",
  posted: "posted",
  failed: "not posted; its news waits for the next day",
  held_back: "held back",
};

/** Calls that delete, edit, pin or react to a message: none of them may touch the request a later action came from. */
const MESSAGE_CHANGES = new Set([
  "deleteMessage",
  "deleteMessages",
  "editMessageText",
  "editMessageCaption",
  "editMessageMedia",
  "editMessageReplyMarkup",
  "editMessageLiveLocation",
  "stopMessageLiveLocation",
  "stopPoll",
  "setMessageReaction",
  "pinChatMessage",
  "unpinChatMessage",
]);

/** Turns down, as Telegram turns down a bad request, every call that would change the message a later action was asked in. */
function sparing(replay: Replay): Transformer {
  return (prev, method, payload, signal) => {
    const call = payload as { chat_id?: unknown; message_id?: unknown; message_ids?: unknown };
    const touches =
      MESSAGE_CHANGES.has(method) && call.chat_id === replay.chatId && (call.message_id === replay.msgId || (Array.isArray(call.message_ids) && call.message_ids.includes(replay.msgId)));
    if (!touches) return prev(method, payload, signal);
    return Promise.resolve({ ok: false as const, error_code: 400, description: "Bad Request: the message a later action was asked in stays as it is" });
  };
}

/**
 * What a later action posts into the forum topic it was asked in goes outside it, as a message of its own, once Telegram
 * turns it down there (the topic closed or deleted since), as a reminder does. The bot still keeps it as its reply to
 * the message it answered, so the requester's /forgetme blanks it with their messages.
 */
function outsideGoneTopic(sql: Sql, replay: Replay): Transformer {
  return async (prev, method, payload, signal) => {
    const response = await prev(method, payload, signal);
    const call = payload as { chat_id?: unknown; message_thread_id?: unknown; reply_parameters?: { message_id?: number } };
    const intoTopic = call.message_thread_id === replay.threadId || (call.message_thread_id === undefined && call.reply_parameters?.message_id === replay.msgId);
    if (response.ok || replay.threadId === null || call.chat_id !== replay.chatId || !intoTopic || !topicGone(response.error_code, response.description)) return response;
    const { message_thread_id: _thread, reply_parameters: answered, ...outside } = call;
    const retried = await prev(method, outside as typeof payload, signal);
    const sent = retried.ok ? (retried.result as { message_id?: number }) : undefined;
    if (sent?.message_id !== undefined && answered?.message_id !== undefined) {
      await sql`
        UPDATE messages SET reply_to_msg_id = ${answered.message_id}
        WHERE chat_id = ${replay.chatId} AND msg_id = ${sent.message_id} AND from_bot AND reply_to_msg_id IS NULL`.catch(() => {});
    }
    return retried;
  };
}

export function createBot(deps: BotDeps): {
  bot: Bot<BotContext>;
  membership: MembershipCache;
  assistant?: Assistant;
  selfEdits?: SelfEdits;
  interjector?: Interjector;
  /** Call when an account appears in a chat for the first time outside the bot (the Mini App): the owners may be asked about it. */
  onJoined: (chatId: number, user: User) => void;
  /** Resolves once the questions to the owners about accounts seen so far have been sent. */
  cardOffersIdle: () => Promise<void>;
  /** Does what a member asked the bot to do later, once it is due (src/bot/later.ts). */
  perform: (reminder: MemberReminder) => Promise<Performed>;
} {
  const { sql, config } = deps;
  // Answers are off without a key or with a zero cap; a mention then gets the help text instead.
  const answers =
    deps.anthropic && config.REPLIES_MONTHLY_BUDGET_USD > 0 ? createAssistant({ sql, anthropic: deps.anthropic, config, limits: deps.answerLimits, fetchImage: deps.fetchImage }) : undefined;
  /** Whether an account may ask for, or take back, a wish for the whole chat: one of its Telegram admins, or a bot owner. */
  const mayAskForChat = async (chatId: number, tgId: number) => config.ADMIN_TG_IDS.includes(tgId) || (await membership.isChatAdmin(chatId, tgId));
  // Every message addressed to the bot is first checked for a request about the sender's own card (see self-edits.ts).
  const selfEdits: SelfEdits | undefined =
    deps.anthropic && answers
      ? createSelfEdits({
          sql,
          anthropic: deps.anthropic,
          config,
          answer: (api, question, cardChange, onAnswered) => answers.answer(api, question, cardChange, onAnswered),
          zonesOf: (places, chatId) =>
            placeZones(places, {
              anthropic: deps.anthropic!,
              model: config.PLACE_ZONES_MODEL,
              onUsage: (usage) => recordUsage(sql, PLACE_ZONES_PURPOSE, config.PLACE_ZONES_MODEL, usage, chatId),
              signal: AbortSignal.timeout(PLACE_ZONES_TIMEOUT_MS),
              endUserId: chatEndUserId(config.BOT_TOKEN, chatId),
            }),
          botNames: () => [bot.botInfo.first_name, bot.botInfo.username],
          onSeeded: (user) => askOwnersAboutSeed(user, `asks to change the imported card they took over by its ${user.linked_by === "name" ? "name" : "@username"}`),
          mayAskForChat,
        })
      : undefined;
  // A message still being read for a card request is an answer under way too.
  const assistant: Assistant | undefined =
    answers && selfEdits
      ? {
          ...answers,
          answering: (chatId) => selfEdits.busy(chatId) || answers.answering(chatId),
          idle: async () => {
            await selfEdits.idle();
            await answers.idle();
          },
        }
      : answers;
  // Speaking up uninvited spends from the answers' caps, so it is on only where answers are.
  const interjector =
    deps.anthropic && assistant && config.INTERJECTIONS_PER_CHAT_PER_DAY > 0
      ? createInterjector({ sql, anthropic: deps.anthropic, config, answering: assistant.answering, debounceMs: deps.interjectionDebounceMs })
      : undefined;
  const bot = new Bot<BotContext>(config.BOT_TOKEN);
  if (deps.transport) bot.api.config.use(deps.transport);
  bot.api.config.use(outgoingLog(sql));
  // What a later action does leaves the request that asked for it as it is, whatever a handler does with the message in
  // front of it, and goes outside the request's forum topic once that is closed or gone. A command goes through the bot's
  // own handlers in an update the bot makes itself; anything else gets an API of its own.
  const replayed = (replay: Replay) => [sparing(replay), outsideGoneTopic(sql, replay)];
  const replays = new WeakMap<Update, Replay>();
  bot.use((ctx, next) => {
    const replay = replays.get(ctx.update);
    if (replay) ctx.api.config.use(...replayed(replay));
    return next();
  });
  const dispatch = async (update: Update, replay: Replay) => {
    replays.set(update, replay);
    await bot.handleUpdate(update).catch((error: unknown) => (error instanceof BotError ? bot.errorHandler(error) : Promise.reject(error)));
  };
  const apiFor = (replay: Replay) => {
    const api = new Api(bot.token);
    api.config.use(...bot.api.config.installedTransformers(), ...replayed(replay));
    return api;
  };
  const membership = new MembershipCache(bot.api);
  const pendingOffers = new Set<Promise<void>>();
  const onJoined = (chatId: number, user: User) => {
    const offer = offerCardLinks(chatId, user)
      .catch((error) => console.error(`[bot] could not ask about a newcomer in ${chatId}:`, error))
      .finally(() => pendingOffers.delete(offer));
    pendingOffers.add(offer);
  };
  // An account that took over an imported card by itself: the owners confirm it before the card can be edited from the chat.
  const askOwnersAboutSeed = (user: User, what: string) => {
    const text = `🔗 <b>${escapeHtml(user.display_name)}</b>${user.username ? ` (@${escapeHtml(user.username)})` : ""} ${what}. If it is really them, confirm it: until then they can't change that card from the chat.`;
    for (const tgId of new Set(config.ADMIN_TG_IDS)) {
      void bot.api.sendMessage(tgId, text, { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("✅ It's them", `seedok:${user.id}`) }).catch(() => {});
    }
  };
  const onClaimed = (user: User, by: "name" | "username") => askOwnersAboutSeed(user, `took over an imported card by its ${by === "name" ? "name" : "@username"}`);
  const kit = createKit(bot, sql, config, membership, onJoined, onClaimed);
  const isGroup = (ctx: BotContext) => ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";

  // ---------- Linking imported cards: an account the automatic match missed is offered to the owners ----------

  const offersToday = new Map<number, { day: string; asked: number; overflowTold: boolean }>();
  const offerQuota = (chatId: number) => {
    const day = new Date().toISOString().slice(0, 10);
    let quota = offersToday.get(chatId);
    if (quota?.day !== day) offersToday.set(chatId, (quota = { day, asked: 0, overflowTold: false }));
    return quota;
  };

  /** True when at least one owner got the message. */
  async function tellOwners(text: string, keyboard?: InlineKeyboard): Promise<boolean> {
    let delivered = false;
    for (const tgId of new Set(config.ADMIN_TG_IDS)) {
      try {
        await bot.api.sendMessage(tgId, text, { parse_mode: "HTML", reply_markup: keyboard, link_preview_options: { is_disabled: true } });
        delivered = true;
      } catch (error) {
        console.warn(`[bot] could not message owner ${tgId}: ${String(error)}`);
      }
    }
    return delivered;
  }

  const cardButtons = (chatId: number, cards: UnlinkedCard[], account: User) => {
    const keyboard = new InlineKeyboard();
    for (const card of cards) {
      keyboard.text(`${truncate(card.display_name, 32)} · ${countOf(card.messages, "message")}`, `cardlink:${encodeChat(chatId)}:${card.id}:${account.id}`).row();
    }
    return keyboard;
  };

  /**
   * An account seen in a chat for the first time while the chat still has recently active cards from imported
   * history: the owners pick the card that is this person, or none. The export names people as the exporter's
   * contact list does, so a name match alone misses people, and a card that authors projects is never handed
   * over on a name match at all. A card with its own @username waits for that account instead.
   */
  async function offerCardLinks(chatId: number, account: User): Promise<void> {
    if (account.tg_id === null || SERVICE_TG_IDS.includes(account.tg_id)) return;
    const chat = await getChat(sql, chatId);
    if (chat?.status !== "approved") return;
    const unclaimed = (await unlinkedCards(sql, chatId, { activeWithinDays: CARD_OFFER_ACTIVE_DAYS })).filter((card) => !card.username);
    const cards = rankCards(unclaimed, account).slice(0, CARD_OFFER_BUTTONS);
    if (cards.length === 0) return;
    const title = escapeHtml(chat.title ?? String(chatId));
    const quota = offerQuota(chatId);
    if (quota.asked >= CARD_OFFERS_PER_CHAT_PER_DAY) {
      if (quota.overflowTold) return;
      quota.overflowTold = true;
      await tellOwners(`🔗 More people turned up in <b>${title}</b> today than I ask about in a day. /botstatus lists the cards still unlinked there; /link @username Name links one.`);
      return;
    }
    const [likely] = cards;
    const guess = likely && likely.match !== "none" ? ` Looks like the card “${escapeHtml(likely.display_name)}”.` : "";
    const text = [
      `🔗 I'm seeing ${userHeader(account)} in <b>${title}</b> for the first time.${guess}`,
      "Is this one of the cards from the imported history? Linking moves the card's messages, facts and projects to this account.",
    ].join("\n");
    quota.asked += 1;
    if (!(await tellOwners(text, cardButtons(chatId, cards, account).text("None of them", `cardnone:${account.id}`)))) quota.asked -= 1;
  }

  bot.callbackQuery(/^cardlink:c(\d+):(\d+):(\d+)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const chatId = -Number(ctx.match[1]);
    const [card] = await sql<User[]>`
      SELECT u.* FROM users u JOIN members m ON m.user_id = u.id
      WHERE u.id = ${Number(ctx.match[2])} AND u.tg_id IS NULL AND m.chat_id = ${chatId}`;
    const [account] = await sql<User[]>`
      SELECT u.* FROM users u JOIN members m ON m.user_id = u.id
      WHERE u.id = ${Number(ctx.match[3])} AND u.tg_id IS NOT NULL AND m.chat_id = ${chatId}`;
    if (!card || !account) {
      await ctx.answerCallbackQuery({ text: "Nothing to link anymore" });
      const why = card ? "I no longer find that account in the chat." : "That card is linked already.";
      return kit.show(ctx, why, undefined, { edit: true });
    }
    await mergeSeedUser(sql, card.id, account.id, owner.id);
    await ctx.answerCallbackQuery({ text: "Linked" });
    return kit.show(ctx, `✅ Linked the card “${escapeHtml(card.display_name)}” to ${userHeader(account)}: its messages, facts and projects are theirs now.`, undefined, { edit: true });
  });

  bot.callbackQuery(/^cardnone:(\d+)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    await ctx.answerCallbackQuery();
    const account = await getUser(sql, Number(ctx.match[1]));
    const who = account ? userHeader(account) : "This person";
    return kit.show(ctx, `👌 ${who} keeps a card of their own. The unlinked cards stay listed in /botstatus; /link joins one later.`, undefined, { edit: true });
  });

  // ---------- Joining chats: a new group waits until a bot owner approves it ----------

  const chatButtons = (chatId: number) =>
    new InlineKeyboard().text("✅ Approve", `chatok:${encodeChat(chatId)}`).text("🚫 Reject", `chatno:${encodeChat(chatId)}`);

  async function askOwners(chatId: number, title: string | null, addedBy: TelegramUser | undefined) {
    const who = addedBy ? `${escapeHtml(fullName(addedBy) || addedBy.username || String(addedBy.id))}${addedBy.username ? ` @${escapeHtml(addedBy.username)}` : ""}` : "someone";
    const text = `🐝 I was added to the chat <b>${escapeHtml(title ?? String(chatId))}</b> (<code>${chatId}</code>) by ${who}.\nShould I keep the chronicle and cards there?`;
    for (const tgId of config.ADMIN_TG_IDS) {
      await bot.api.sendMessage(tgId, text, { parse_mode: "HTML", reply_markup: chatButtons(chatId) }).catch(() => {});
    }
  }

  const greeting = () =>
    `🐝 Hi! I'm Waggle, the chat's chronicler. Every ${config.EXTRACTION_INTERVAL_HOURS} h, and sooner when the chat is busy, I go through new messages and keep a chronicle, member cards and a project catalog. In the group I mostly keep quiet: mention me or reply to my message to ask about the people here, their projects or what the chat discussed. Commands — /help`;

  async function greetApproved(chatId: number) {
    await bot.api
      .sendMessage(chatId, greeting())
      .catch(async (error) => {
        // An approval tapped for a group that has meanwhile become a supergroup goes to the supergroup.
        const upgrade = upgradeOf(error, chatId);
        if (!upgrade) return;
        await followMigration(upgrade.from, upgrade.to, null);
        if ((await getChat(sql, upgrade.to))?.status === "approved") await bot.api.sendMessage(upgrade.to, greeting()).catch(() => {});
      })
      .catch((error) => console.error(`[bot] could not greet ${chatId}:`, error));
  }

  /**
   * A basic group became a supergroup: its approval and data move to the new id (see migrateChat).
   * The first of the two announcements tells the owners; a new id that ends up pending is put to them again.
   */
  async function followMigration(oldChatId: number, newChatId: number, title: string | null): Promise<void> {
    const result = await migrateChat(sql, oldChatId, newChatId);
    if (!result.firstRun) return;
    const name = result.chat?.title ?? title;
    if (result.carried === null) {
      if (!result.chat) {
        await registerChat(sql, newChatId, title, null);
        await askOwners(newChatId, title, undefined);
      }
      return;
    }
    if (result.chat?.status === "approved") {
      const text = `🐝 The chat <b>${escapeHtml(name ?? String(newChatId))}</b> became a supergroup (<code>${newChatId}</code>). Its chronicle, cards and projects moved along with it.`;
      for (const tgId of config.ADMIN_TG_IDS) await bot.api.sendMessage(tgId, text, { parse_mode: "HTML" }).catch(() => {});
    } else if (result.chat?.status === "pending") {
      await askOwners(newChatId, name, undefined);
    } else if (result.chat?.status === "rejected") {
      await bot.api.leaveChat(newChatId).catch(() => {});
    }
  }

  async function legacyOffer(chatId: number): Promise<InlineKeyboard | undefined> {
    const legacy = await legacyStats(sql);
    if (legacy.messages + legacy.members + legacy.projects === 0) return undefined;
    return new InlineKeyboard().text(
      `📥 Attach import (${countOf(legacy.messages, "message")}, ${countOf(legacy.members, "card")}, ${countOf(legacy.projects, "project")})`,
      `legacy:${encodeChat(chatId)}`,
    );
  }

  async function approve(chatId: number, ownerId: number | null): Promise<void> {
    await setChatStatus(sql, chatId, "approved", ownerId);
    await greetApproved(chatId);
  }

  // Owners' own private chats, through Telegram Business: handled apart from everything below.
  registerBusiness(bot, { sql, config, remindersOn: businessRemindersOn(deps.anthropic, config), portraitsOn: portraitsOn(deps.anthropic, config) });
  // A person's private portrait: their own private chat with the bot only.
  registerPortrait(bot, { sql, config, on: portraitsOn(deps.anthropic, config) });
  registerSelfEdits(bot, { sql, botNames: () => [bot.botInfo.first_name, bot.botInfo.username], mayAskForChat });
  registerProjectAsks(bot, { sql, languageOf: (chatId) => chatLanguage(sql, chatId) });
  registerReminders(bot, { sql, config });

  bot.callbackQuery(/^seedok:(\d+)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const [confirmed] = await sql`UPDATE users SET linked_by = 'owner' WHERE id = ${Number(ctx.match[1])} AND linked_by IN ('name', 'username') RETURNING id`;
    await ctx.answerCallbackQuery({ text: confirmed ? "Confirmed: they can edit their card now" : "Nothing to confirm" });
  });

  bot.on("my_chat_member", async (ctx) => {
    if (!isGroup(ctx)) return;
    const chat = ctx.chat;
    const status = ctx.myChatMember.new_chat_member.status;
    const title = ("title" in chat ? chat.title : null) ?? null;
    if (status === "left" || status === "kicked") {
      // The bot leaves a rejected chat itself; that must not turn the rejection into a plain "left".
      await sql`UPDATE chats SET status = 'left' WHERE id = ${chat.id} AND status <> 'rejected'`;
      return;
    }
    const before = await getChat(sql, chat.id);
    const addedBy = ctx.from && !ctx.from.is_bot ? ctx.from : undefined;
    const adder = addedBy ? await kit.identity(addedBy) : undefined;
    const record = await registerChat(sql, chat.id, title, adder?.id ?? null);
    if (record.status === "approved") {
      if (before?.status !== "approved") await greetApproved(chat.id);
      return;
    }
    if (record.status === "rejected") {
      await ctx.leaveChat().catch(() => {});
      return;
    }
    if (adder && kit.isOwner(adder)) {
      await approve(chat.id, adder.id);
      const offer = await legacyOffer(chat.id);
      if (offer) await bot.api.sendMessage(addedBy!.id, `Chat “${title ?? chat.id}” is connected. There's imported history — attach it to this chat?`, { reply_markup: offer }).catch(() => {});
      return;
    }
    await ctx.reply("🐝 Hi! I'm Waggle, the chat's chronicler. I'm waiting for the bot owner to approve me — until then I don't read or save anything.").catch(() => {});
    await askOwners(chat.id, title, addedBy);
  });

  // Groups: only approved chats are read. Private chats: kit.scope checks membership per screen.
  bot.use(async (ctx, next) => {
    if (!ctx.chat || ctx.myChatMember) return next();
    if (ctx.chat.type === "channel") return;
    if (!isGroup(ctx)) return ctx.from?.is_bot ? undefined : next();
    // Telegram announces an upgrade in both chats; the new chat is still unknown when its announcement arrives.
    const title = ("title" in ctx.chat ? ctx.chat.title : null) ?? null;
    if (ctx.message?.migrate_to_chat_id) return followMigration(ctx.chat.id, ctx.message.migrate_to_chat_id, title);
    if (ctx.message?.migrate_from_chat_id) return followMigration(ctx.message.migrate_from_chat_id, ctx.chat.id, title);
    const record = await getChat(sql, ctx.chat.id);
    if (record?.status === "approved") return next();
    if (record?.status === "rejected") {
      await ctx.leaveChat().catch(() => {});
      return;
    }
    if (!record) {
      // Added before approvals existed or the join update was missed: queue it now.
      await registerChat(sql, ctx.chat.id, title, null);
      await askOwners(ctx.chat.id, title, undefined);
    }
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Waiting for the bot owner's approval" }).catch(() => {});
  });

  bot.callbackQuery(/^(chatok|chatno|legacy):c(\d+)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const chatId = -Number(ctx.match[2]);
    const record = await getChat(sql, chatId);
    if (!record) return ctx.answerCallbackQuery({ text: "I don't know that chat" });
    const title = escapeHtml(record.title ?? String(chatId));
    if (ctx.match[1] === "chatok") {
      await ctx.answerCallbackQuery({ text: "Approved" });
      if (record.status !== "approved") await approve(chatId, owner.id);
      const offer = await legacyOffer(chatId);
      // A chat approved again keeps a pause from before; the owner has to know, or the chronicle silently stays off.
      const paused = record.chronicle_paused_at ? `\n⏸ The chronicler is still paused here: ${escapeHtml(record.chronicle_pause_reason ?? "")}. Resume it in /chats.` : "";
      return kit.show(ctx, `✅ Chat <b>${title}</b> approved.${offer ? "\nThere's imported history — attach it to this chat?" : ""}${paused}`, offer, { edit: true });
    }
    if (ctx.match[1] === "chatno") {
      await ctx.answerCallbackQuery({ text: "Rejected" });
      await setChatStatus(sql, chatId, "rejected", owner.id);
      await bot.api.leaveChat(chatId).catch(() => {});
      return kit.show(ctx, `🚫 Chat <b>${title}</b> rejected, and I've left it.`, undefined, { edit: true });
    }
    if (record.status !== "approved") return ctx.answerCallbackQuery({ text: "Approve the chat first" });
    await ctx.answerCallbackQuery({ text: "Moving…" });
    const moved = await attachLegacyData(sql, chatId, owner.id);
    const notes = [
      moved.projectsMerged ? `${countOf(moved.projectsMerged, "imported project")} merged into projects the chat already had` : "",
      moved.cardsLinked ? `${countOf(moved.cardsLinked, "card")} linked to the members' accounts` : "",
    ].filter(Boolean);
    const unlinked = await unlinkedCards(sql, chatId);
    if (unlinked.length) {
      const names = unlinked.slice(0, 20).map((card) => `“${escapeHtml(card.display_name)}”`).join(", ");
      notes.push(`not linked yet: ${names}${unlinked.length > 20 ? "…" : ""} (in the chat, /link @username Name links one; people who appear from now on are put to you as they come)`);
    }
    await kit.show(
      ctx,
      `📥 Import attached to <b>${title}</b>: ${countOf(moved.messages, "message")}, ${countOf(moved.members, "card")}, ${countOf(moved.projects, "project")}, ${countOf(moved.topics, "chronicle topic")}.${notes.length ? `\n${notes.join("; ")}.` : ""}`,
      undefined,
      { edit: true },
    );
  });

  // The chronicler paused itself in a chat after repeated refusals by the model; only an owner turns it back on.
  bot.callbackQuery(/^chatresume:c(\d+)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const chatId = -Number(ctx.match[1]);
    const record = await getChat(sql, chatId);
    if (!record) return ctx.answerCallbackQuery({ text: "I don't know that chat" });
    const resumed = await resumeChronicle(sql, chatId);
    await ctx.answerCallbackQuery({ text: resumed ? "Resumed" : "It's running already" });
    const title = escapeHtml(record.title ?? String(chatId));
    return kit.show(
      ctx,
      `▶️ The chronicler is back on in <b>${title}</b>. Messages saved during the pause go into its next pass; the refused ones stay skipped.`,
      undefined,
      { edit: true },
    );
  });

  /** A chat as /chats lists it, with what an owner can do there; an approved chat also says whether the bot may speak up uninvited. */
  async function chatEntry(chat: Chat): Promise<{ html: string; keyboard?: InlineKeyboard }> {
    const paused = chat.status === "approved" && chat.chronicle_paused_at !== null;
    const label = paused ? "⏸ chronicler paused" : CHAT_LABELS[chat.status];
    const why = paused && chat.chronicle_pause_reason ? `\n${escapeHtml(chat.chronicle_pause_reason)}` : "";
    const head = `<b>${escapeHtml(chat.title ?? String(chat.id))}</b> · ${label}\n<code>${chat.id}</code>${why}`;
    if (chat.status === "pending") return { html: head, keyboard: chatButtons(chat.id) };
    if (chat.status === "rejected") return { html: head, keyboard: new InlineKeyboard().text("✅ Approve after all", `chatok:${encodeChat(chat.id)}`) };
    if (chat.status !== "approved") return { html: head };
    const nowhere = interjector ? "" : " (the bot speaks up nowhere: answers are off or INTERJECTIONS_PER_CHAT_PER_DAY is 0)";
    const interjections = chat.interjections ? `🗣 Speaks up uninvited: on${nowhere}` : `🤐 Speaks up uninvited: off${nowhere}`;
    const ideas = chat.ideas ? "💡 Weekly idea for improving the bot: on" : "💡 Weekly idea for improving the bot: off";
    const notes = chat.announcements ? "📣 Notes on what the bot learned: on" : "📣 Notes on what the bot learned: off";
    const keyboard = (paused ? resumeButton(chat.id) : await legacyOffer(chat.id))?.row() ?? new InlineKeyboard();
    keyboard.text(chat.interjections ? "🤐 Stop speaking up" : "🗣 Let it speak up", `interject:${encodeChat(chat.id)}:${chat.interjections ? "off" : "on"}`);
    keyboard.row().text(chat.ideas ? "💡 No weekly ideas" : "💡 Weekly ideas", `ideas:${encodeChat(chat.id)}:${chat.ideas ? "off" : "on"}`);
    keyboard.row().text(chat.announcements ? "📣 No notes on what it learned" : "📣 Notes on what it learned", `announce:${encodeChat(chat.id)}:${chat.announcements ? "off" : "on"}`);
    return { html: `${head}\n${interjections}\n${ideas}\n${notes}`, keyboard };
  }

  bot.command("chats", async (ctx) => {
    if (!ctx.from || !kit.isPrivate(ctx)) return;
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return;
    const chats = await allChats(sql);
    if (chats.length === 0) return void (await kit.show(ctx, "I haven't been added anywhere yet. Add the bot to a group and I'll send you an approval request."));
    for (const chat of chats) {
      const { html, keyboard } = await chatEntry(chat);
      await kit.show(ctx, html, keyboard);
    }
  });

  bot.callbackQuery(/^interject:c(\d+):(on|off)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const chat = await setInterjections(sql, -Number(ctx.match[1]), ctx.match[2] === "on");
    if (!chat) return ctx.answerCallbackQuery({ text: "I don't know that chat" });
    await ctx.answerCallbackQuery({ text: chat.interjections ? "It may speak up there" : "It stays quiet there unless called" });
    const { html, keyboard } = await chatEntry(chat);
    return kit.show(ctx, html, keyboard, { edit: true });
  });

  bot.callbackQuery(/^ideas:c(\d+):(on|off)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const chat = await setIdeas(sql, -Number(ctx.match[1]), ctx.match[2] === "on");
    if (!chat) return ctx.answerCallbackQuery({ text: "I don't know that chat" });
    await ctx.answerCallbackQuery({ text: chat.ideas ? "A weekly idea goes there" : "No more weekly ideas there" });
    const { html, keyboard } = await chatEntry(chat);
    return kit.show(ctx, html, keyboard, { edit: true });
  });

  bot.callbackQuery(/^announce:c(\d+):(on|off)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const chat = await setAnnouncements(sql, -Number(ctx.match[1]), ctx.match[2] === "on");
    if (!chat) return ctx.answerCallbackQuery({ text: "I don't know that chat" });
    await ctx.answerCallbackQuery({ text: chat.announcements ? "It tells them when it learns something new" : "No more notes there" });
    const { html, keyboard } = await chatEntry(chat);
    return kit.show(ctx, html, keyboard, { edit: true });
  });

  // An owner's decision on a weekly idea (src/worker/ideas.ts), which the next ideas take into account.
  bot.callbackQuery(/^idea:(\d+):(taken|declined|done)$/, async (ctx) => {
    const owner = await kit.identity(ctx.from);
    if (!kit.isOwner(owner)) return ctx.answerCallbackQuery({ text: "That's up to the bot owner" });
    const idea = await setIdeaStatus(sql, Number(ctx.match[1]), ctx.match[2] as IdeaStatus);
    if (!idea) return ctx.answerCallbackQuery({ text: "I don't know that idea" });
    await ctx.answerCallbackQuery({ text: { taken: "Taken 👍", declined: "Declined 👎", done: "Marked done ✅" }[ctx.match[2] as "taken" | "declined" | "done"] });
  });

  // ---------- Archiving: every group message is stored before commands run. It never calls the LLM ----------

  bot.on("chat_member", async (ctx) => {
    const member = ctx.chatMember.new_chat_member;
    membership.invalidate(ctx.chat.id, member.user.id);
    // A restricted (muted) member who leaves keeps status "restricted", with is_member false.
    if (!isInChat(member)) await markLeft(sql, ctx.chat.id, member.user.id);
    else if (!member.user.is_bot) await kit.identity(member.user, ctx.chat.id);
  });

  bot.on("edited_message", async (ctx, next) => {
    const edited = ctx.editedMessage;
    if (isGroup(ctx) && edited.edit_date) {
      await updateEditedMessage(sql, ctx.chat.id, edited.message_id, messageText(edited), new Date(edited.edit_date * 1000), imageOf(edited), mediaTypeOf(edited));
    }
    return next();
  });

  bot.on("message", async (ctx, next) => {
    const message = ctx.message;
    if (isGroup(ctx)) {
      const chatId = ctx.chat.id;
      if (message.left_chat_member) {
        membership.invalidate(chatId, message.left_chat_member.id);
        await markLeft(sql, chatId, message.left_chat_member.id);
      }
      for (const joined of message.new_chat_members ?? []) {
        membership.invalidate(chatId, joined.id);
        if (!joined.is_bot) await kit.identity(joined, chatId);
      }
      const anonymous = isAnonymousPost(message, ctx.from);
      const person = ctx.from && !ctx.from.is_bot && !anonymous ? ctx.from : undefined;
      if ((person || anonymous) && !message.new_chat_members && !message.left_chat_member && !isChatServiceNote(message)) {
        const isCommand = message.entities?.[0]?.type === "bot_command" && message.entities[0].offset === 0;
        const user = person ? await kit.identity(person, chatId) : undefined;
        if (!isCommand) {
          const replied = realReply(message);
          const isNew = await saveMessage(sql, {
            chatId,
            msgId: message.message_id,
            userId: user?.id ?? null,
            sentAt: new Date(message.date * 1000),
            text: messageText(message),
            replyToMsgId: replied?.message_id ?? null,
            replyToBot: replied?.from?.id === ctx.me.id,
            isForward: Boolean(message.forward_origin || message.is_automatic_forward),
            forwardSource: forwardSourceOf(message),
            mediaType: mediaTypeOf(message),
            threadId: message.is_topic_message ? (message.message_thread_id ?? null) : null,
            image: imageOf(message),
            mediaGroupId: message.media_group_id ?? null,
          });
          // A member who mentions the bot or replies to it gets an answer, in the background (see assistant.ts); any
          // other message of a member may be the moment to speak up uninvited (see interjector.ts). A redelivered
          // update must not buy a second answer or another look.
          if (isNew && person && !message.forward_origin) {
            if (assistant && isAddressedToBot(message, ctx.me)) {
              const question = { chatId, chatTitle: ctx.chat.title ?? null, message, from: person, me: ctx.me };
              if (selfEdits && user) selfEdits.handle(ctx.api, question, user);
              else assistant.answer(ctx.api, question);
            } else {
              interjector?.consider(ctx.api, chatId, ctx.me);
            }
          }
        }
      }
    }
    return next();
  });

  bot.on("message:text", async (ctx, next) => {
    if (kit.isPrivate(ctx) && ctx.message.text.startsWith("/")) kit.pending.clear(ctx.from.id);
    return next();
  });

  // Any button ends what the bot was waiting to be typed: Cancel, Back, another screen alike. A prompt re-arms it after this.
  bot.on("callback_query", async (ctx, next) => {
    if (kit.isPrivate(ctx)) kit.pending.clear(ctx.from.id);
    return next();
  });

  const profile = registerProfile(kit);
  const catalog = registerCatalog(kit);
  registerAliases(kit);
  registerNotes(kit);

  // ---------- Switching chats in DM ----------

  const menu = (chatId: number) =>
    new InlineKeyboard().text("👤 My card", `me:${encodeChat(chatId)}:home`).text("🏆 Projects", "pl:top:0").row().text("📜 Chronicle", "ch:3:0").text("👥 Members", "pp:0");

  async function homeScreen(ctx: BotContext, scope: Scope, greeting: string, edit = false) {
    const chats = await chatsOfUser(sql, scope.user.id);
    const keyboard = menu(scope.chatId);
    const app = kit.appButton(ctx, scope.chatId, "📱 App", "/", "home");
    if (app) keyboard.row().add(app);
    if (chats.length > 1) keyboard.row().text("🔁 Other chat", "chat:pick");
    const chatTitle = chats.find((chat) => chat.id === scope.chatId)?.title;
    const where = chatTitle ? `\n💬 Current chat: <b>${escapeHtml(chatTitle)}</b>` : "";
    await kit.show(ctx, `${greeting}${where}\n\n${HELP_TEXT}`, keyboard, { edit });
  }

  /** Makes the chat from a link the current one, if the person is in it. */
  async function useChatFromParam(ctx: BotContext, chatId: number | null): Promise<void> {
    if (chatId === null || !ctx.from) return;
    const user = await kit.identity(ctx.from);
    let chats = await chatsOfUser(sql, user.id);
    if (!chats.some((chat) => chat.id === chatId) && (await isApproved(sql, chatId)) && (await membership.isMember(chatId, ctx.from.id))) {
      await kit.join(chatId, user);
      chats = await chatsOfUser(sql, user.id);
    }
    if (chats.some((chat) => chat.id === chatId)) await setCurrentChat(sql, user.id, chatId);
  }

  bot.callbackQuery("chat:pick", async (ctx) => {
    await ctx.answerCallbackQuery();
    const user = await kit.identity(ctx.from);
    await kit.chatPicker(ctx, user, await chatsOfUser(sql, user.id), true);
  });

  bot.callbackQuery(/^chat:c(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await useChatFromParam(ctx, -Number(ctx.match[1]));
    const scope = await kit.scope(ctx);
    if (scope) await homeScreen(ctx, scope, "Done 👌", true);
  });

  bot.command("start", async (ctx) => {
    if (!kit.isPrivate(ctx) || !ctx.from) return;
    const user = await kit.identity(ctx.from);
    await sql`UPDATE users SET dm_started = true WHERE id = ${user.id}`;
    const { chatId, rest: payload } = decodeStartParam(commandArgs(ctx));
    await useChatFromParam(ctx, chatId);
    const scope = await kit.scope(ctx);
    if (!scope) return;
    if (payload === "catchup") return runCatchup(ctx, scope);
    if (payload === "me") return profile.profileScreen(ctx, scope);
    if (payload.startsWith("p_")) return catalog.projectScreen(ctx, scope, payload.slice(2));
    if (payload.startsWith("u_")) return catalog.personScreen(ctx, scope, Number(payload.slice(2)));
    await homeScreen(ctx, scope, `Hi, ${escapeHtml(user.display_name)}! 👋`);
  });

  bot.command("help", (ctx) => kit.show(ctx, HELP_TEXT));

  bot.command("app", async (ctx) => {
    const scope = await kit.scope(ctx);
    if (!scope) return;
    const button = kit.appButton(ctx, scope.chatId, "📱 Open the app", "/", "home");
    if (!button) return void (await kit.show(ctx, "The web app isn't set up yet — everything is available through commands, see /help"));
    await kit.show(ctx, "People, projects and the chronicle — in the app:", new InlineKeyboard().add(button));
  });

  async function runCatchup(ctx: BotContext, scope: Scope, hours?: number) {
    const data = await catchupFor(sql, scope.chatId, scope.person, hours);
    // «Since 10 Nov, 23:30» is the reader's own time.
    const clock = await memberClock(sql, scope.chatId, scope.person.id, config.DISPLAY_TIMEZONE);
    const html = catchupHtml(data, await kit.usersById(), scope.chatId, config.EXTRACTION_INTERVAL_HOURS, clock.zone);
    const keyboard = new InlineKeyboard().text("📜 Full chronicle", "ch:3:0");
    await ctx.api.sendMessage(scope.user.tg_id!, clampTelegram(html), { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: keyboard });
  }

  bot.command("catchup", async (ctx) => {
    if (!ctx.from) return;
    const scope = await kit.scope(ctx);
    if (!scope) return;
    const hours = Number.parseInt(commandArgs(ctx), 10);
    const sinceHours = Number.isFinite(hours) && hours > 0 ? Math.min(hours, 168) : undefined;
    if (kit.isPrivate(ctx)) return runCatchup(ctx, scope, sinceHours);
    // The DM opens this chat's catch-up, so switch the person's current chat to it.
    await setCurrentChat(sql, scope.user.id, scope.chatId);
    const openBot = new InlineKeyboard().url("Open the bot", `https://t.me/${bot.botInfo.username}?start=${encodeChat(scope.chatId)}_catchup`);
    if (!scope.user.dm_started) return void (await kit.show(ctx, "I'll send the summary to your DM — open the bot first 👇", openBot));
    await ctx.react("👌").catch(() => {});
    try {
      await runCatchup(ctx, scope, sinceHours);
    } catch (error) {
      if (error instanceof GrammyError && error.error_code === 403) {
        await sql`UPDATE users SET dm_started = false WHERE id = ${scope.user.id}`;
        return void (await kit.show(ctx, "I can't message you directly — open the bot 👇", openBot));
      }
      throw error;
    }
  });

  bot.command("link", async (ctx) => {
    if (!ctx.from || !isGroup(ctx)) return;
    const admin = await kit.identity(ctx.from, ctx.chat.id);
    if (!kit.isOwner(admin)) return;
    const args = commandArgs(ctx);
    const named = /^@(\w+)\s+(.+)$/su.exec(args);
    const replied = realReply(ctx.msg)?.from;
    const cardName = (named ? named[2]! : args).trim();
    const repliedPerson = replied && !replied.is_bot && !SERVICE_TG_IDS.includes(replied.id) ? replied : undefined;
    if (!cardName || (!named && !repliedPerson)) {
      return void (await kit.show(ctx, "Reply to the person's message with /link Card name, or write /link @username Card name"));
    }
    const into = named ? await accountByUsername(sql, ctx.chat.id, named[1]!) : await kit.identity(repliedPerson!, ctx.chat.id);
    if (!into) return void (await kit.show(ctx, `I haven't seen @${escapeHtml(named![1]!)} in this chat yet: people show up here once they write or join.`));
    const cards = await unlinkedCards(sql, ctx.chat.id);
    if (cards.length === 0) return void (await kit.show(ctx, "Every card in this chat is linked already"));
    const typed = cardName.toLowerCase();
    const key = nameKey(cardName);
    const exact = cards.filter((card) => card.display_name.toLowerCase() === typed);
    const matching = exact.length > 0 ? exact : key ? cards.filter((card) => nameKey(card.display_name) === key) : [];
    if (matching.length === 0) {
      return void (await kit.show(ctx, `No unlinked card called “${escapeHtml(cardName)}”. Unlinked here: ${cards.map((card) => `“${escapeHtml(card.display_name)}”`).join(", ")}`));
    }
    if (matching.length > 1) {
      return void (await kit.show(ctx, `Several unlinked cards are called “${escapeHtml(cardName)}”. Which one is ${userHeader(into)}?`, cardButtons(ctx.chat.id, matching.slice(0, CARD_OFFER_BUTTONS), into)));
    }
    const card = matching[0]!;
    await mergeSeedUser(sql, card.id, into.id, admin.id);
    await kit.show(ctx, `Linked the card “${escapeHtml(card.display_name)}” to ${userHeader(into)} ✅`);
  });

  /** It names every chat and its spending, so it only ever goes to the owner's DM, wherever it was asked. */
  bot.command("botstatus", async (ctx) => {
    if (!ctx.from) return;
    const user = await kit.identity(ctx.from);
    if (!kit.isOwner(user)) return;
    const lines = [
      "<b>Status</b>",
      config.EXTRACTION_PASS_MESSAGES > 0
        ? `Chronicler: every ${config.EXTRACTION_INTERVAL_HOURS} h, or once ${countOf(config.EXTRACTION_PASS_MESSAGES, "message")} wait, at least ${config.EXTRACTION_MIN_GAP_MINUTES} min apart`
        : `Chronicler: every ${config.EXTRACTION_INTERVAL_HOURS} h`,
      interjector
        ? `Speaking up uninvited: at most ${countOf(config.INTERJECTIONS_PER_CHAT_PER_DAY, "time")} a chat a day, ${config.INTERJECTION_MIN_GAP_HOURS} h apart`
        : "Speaking up uninvited: off (answers are off or INTERJECTIONS_PER_CHAT_PER_DAY is 0)",
    ];
    for (const chat of await approvedChats(sql)) {
      const [last] = await sql<{ at: Date | null; status: string; error: string | null; messages_count: number }[]>`
        SELECT finished_at AS at, status, error, messages_count FROM extraction_runs WHERE chat_id = ${chat.id} ORDER BY id DESC LIMIT 1`;
      const [counts] = await sql<{ members: number; facts: number; projects: number; messages: number; pending: number; topics: number; notes: number; unlinked: string[] | null }[]>`
        SELECT (SELECT count(*)::int FROM members WHERE chat_id = ${chat.id} AND left_at IS NULL) AS members,
               (SELECT count(*)::int FROM facts WHERE chat_id = ${chat.id} AND status IN ('auto', 'manual')) AS facts,
               (SELECT count(*)::int FROM projects WHERE chat_id = ${chat.id} AND NOT hidden) AS projects,
               (SELECT count(*)::int FROM messages WHERE chat_id = ${chat.id} AND NOT from_bot) AS messages,
               (SELECT count(*)::int FROM messages WHERE chat_id = ${chat.id} AND NOT from_bot AND extracted_at IS NULL) AS pending,
               (SELECT count(*)::int FROM chronicle WHERE chat_id = ${chat.id}) AS topics,
               (SELECT count(*)::int FROM notes WHERE chat_id = ${chat.id} AND superseded_by IS NULL) AS notes,
               (SELECT array_agg(u.display_name ORDER BY u.display_name) FROM users u JOIN members m ON m.user_id = u.id
                WHERE m.chat_id = ${chat.id} AND u.tg_id IS NULL) AS unlinked`;
      const [spent, premiumHere, waiting, lastPass] = await Promise.all([
        monthSpendUsd(sql, chat.id),
        repliesSpendUsd(sql, PREMIUM_REPLY_PURPOSE, chat.id),
        pendingStats(sql, chat.id),
        lastSuccessfulRunAt(sql, chat.id),
      ]);
      const budget = chatBudgetUsd(chat, config.CHAT_MONTHLY_BUDGET_USD);
      const due = passDueAt(waiting, lastPass, passSchedule(config));
      const [skipped] = await sql<{ messages: number }[]>`
        SELECT coalesce(sum((range->>'messages')::int), 0)::int AS messages
        FROM extraction_runs r, jsonb_array_elements(coalesce(r.stats->'skipped', '[]'::jsonb)) AS range
        WHERE r.chat_id = ${chat.id} AND r.started_at > now() - interval '30 days'`;
      const [passRetry, cleanupRetry] = await Promise.all([nextExtractionRetryAt(sql, chat.id), nextConsolidationRetryAt(sql, chat.id)]);
      const zone = config.DISPLAY_TIMEZONE;
      const [interjections] = await sql<{ checks: number; spoken: number }[]>`
        SELECT count(*)::int AS checks, count(*) FILTER (WHERE spoke)::int AS spoken FROM interjections
        WHERE chat_id = ${chat.id} AND created_at >= (date_trunc('day', now() AT TIME ZONE ${zone}) AT TIME ZONE ${zone})`;
      const [idea] = await sql<{ title: string; status: string; created_at: Date }[]>`
        SELECT title, status, created_at FROM ideas WHERE chat_id = ${chat.id} ORDER BY created_at DESC LIMIT 1`;
      const [note] = await sql<Pick<Note, "capabilities" | "ruled_out" | "status" | "reason" | "created_at">[]>`
        SELECT capabilities, ruled_out, status, reason, created_at FROM announcements WHERE chat_id = ${chat.id} ORDER BY created_at DESC, id DESC LIMIT 1`;
      // A wish of the chat's to stay out of its conversations turns interjections off there, whatever /chats says.
      const keptOut = (await chatWishes(sql, chat.id)).find((wish) => keepsOut(wish.text));
      const lastLine = last
        ? `${last.at ? formatDate(last.at, config.DISPLAY_TIMEZONE) : "running now"} · ${last.status} · ${countOf(last.messages_count, "message")}${last.error ? `\n⚠️ ${escapeHtml(last.error)}` : ""}`
        : "none yet";
      const later = (at: Date | null) => (at && at.getTime() > Date.now() ? formatDate(at, config.DISPLAY_TIMEZONE) : null);
      lines.push(
        "",
        ...[
          `💬 <b>${escapeHtml(chat.title ?? String(chat.id))}</b>`,
          `Messages: ${counts?.messages}, waiting for the chronicler: ${counts?.pending}${due ? `, next pass ${later(due) ?? "within minutes"}` : ""}. Last run — ${lastLine}`,
          chat.chronicle_paused_at
            ? `⏸ The chronicler is paused here: ${escapeHtml(chat.chronicle_pause_reason ?? "an owner's decision")}. Resume it in /chats`
            : "",
          later(passRetry) ? `The chronicler failed; next attempt ${later(passRetry)}` : "",
          later(cleanupRetry) ? `⚠️ The weekly card clean-up failed; next attempt ${later(cleanupRetry)}` : "",
          skipped?.messages ? `⚠️ Skipped in the last 30 days: ${countOf(skipped.messages, "message")} the chronicler could not process` : "",
          `Members: ${counts?.members}, facts: ${counts?.facts}, projects: ${counts?.projects}, topics: ${counts?.topics}, private notes: ${counts?.notes} (/notes)`,
          interjector || interjections?.checks
            ? `Interjections today: ${countOf(interjections?.checks ?? 0, "check")}, ${interjections?.spoken ?? 0} spoken${chat.interjections ? "" : "; off here (/chats)"}`
            : "",
          keptOut ? `🤐 Stays out of every conversation here: ${escapeHtml(keptOut.display_name)} asked it for the whole chat («${escapeHtml(truncate(keptOut.text, 80))}»); a chat admin can take that back in the chat` : "",
          !chat.ideas
            ? "💡 Weekly ideas: off here (/chats)"
            : idea
              ? `💡 Last weekly idea: “${escapeHtml(idea.title)}”, ${formatDate(idea.created_at, zone)}, ${idea.status === "proposed" ? "no decision yet" : idea.status}`
              : "💡 Weekly ideas: none yet; the first comes on an active week's afternoon",
          !chat.announcements
            ? "📣 Notes on what the bot learned: off here (/chats)"
            : note
              ? `📣 Last note on what the bot learned: ${formatDate(note.created_at, zone)}, ${countOf(note.capabilities.length + note.ruled_out.length, "new thing")}, ${NOTE_STATUS_LABELS[note.status]}${note.reason ? ` (${escapeHtml(note.reason)})` : ""}`
              : "📣 Notes on what the bot learned: none yet; one comes the afternoon after it learns something new",
          counts?.unlinked?.length
            ? `Unlinked cards: ${counts.unlinked.map(escapeHtml).join(", ")} — /link @username Name in the chat, or /link Name as a reply to the person`
            : "All cards are linked",
          `AI this month: $${spent.toFixed(3)} of $${budget.toFixed(2)}${premiumHere > 0 ? `, and $${premiumHere.toFixed(3)} on ${config.REPLY_PREMIUM_MODEL} answers (their own cap)` : ""}`,
        ].filter(Boolean),
      );
    }
    const premiumCap = config.REPLY_PREMIUM_MONTHLY_BUDGET_USD;
    lines.push(
      "",
      `Total AI spend this month: $${(await monthSpendUsd(sql)).toFixed(3)} of $${config.MONTHLY_LLM_BUDGET_USD}${
        premiumCap > 0 ? `, plus ${config.REPLY_PREMIUM_MODEL}'s answers on a cap of their own: at most $${config.MONTHLY_LLM_BUDGET_USD + premiumCap} a month in all` : ""
      }`,
    );
    const answers = [`Answers this month: ${config.REPLY_MODEL} $${(await repliesSpendUsd(sql)).toFixed(3)} of $${config.REPLIES_MONTHLY_BUDGET_USD}`];
    if (config.REPLY_PREMIUM_MONTHLY_BUDGET_USD > 0) {
      const premium = await repliesSpendUsd(sql, PREMIUM_REPLY_PURPOSE);
      answers.push(`${config.REPLY_PREMIUM_MODEL} (a member's first ${config.REPLY_PREMIUM_PER_MEMBER_PER_HOUR} an hour) $${premium.toFixed(3)} of $${config.REPLY_PREMIUM_MONTHLY_BUDGET_USD}`);
    }
    lines.push(answers.join("; "));
    const pending = (await allChats(sql)).filter((chat) => chat.status === "pending").length;
    if (pending) lines.push(`⏳ Chats awaiting approval: ${pending} — /chats`);
    const status = lines.join("\n");
    if (kit.isPrivate(ctx)) return void (await kit.show(ctx, status));
    try {
      await ctx.api.sendMessage(user.tg_id!, clampTelegram(status), { parse_mode: "HTML", link_preview_options: { is_disabled: true } });
      await ctx.react("👌").catch(() => {});
    } catch (error) {
      if (!(error instanceof GrammyError && error.error_code === 403)) throw error;
      await sql`UPDATE users SET dm_started = false WHERE id = ${user.id}`;
      await kit.show(ctx, "The status goes to your DM, and I can't message you there yet — open the bot 👇", new InlineKeyboard().url("Open the bot", `https://t.me/${bot.botInfo.username}`));
    }
  });

  // Plain text in DM is the answer to a question the bot asked; otherwise show the menu. Mentions in a group get help.
  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    if (text.startsWith("/")) return;
    if (kit.isPrivate(ctx)) {
      const input = kit.pending.take(ctx.from.id);
      if (input) return profile.handleInput(ctx, input, text);
      const scope = await kit.scope(ctx);
      if (scope) await kit.show(ctx, "Pick what to open, or see /help 👇", menu(scope.chatId));
      return;
    }
    const username = bot.botInfo.username;
    if (!assistant && text.toLowerCase().includes(`@${username.toLowerCase()}`)) await kit.show(ctx, HELP_TEXT);
  });

  // Registered last: a button from an older version (or a removed feature) gets an answer instead of an endless spinner.
  bot.on("callback_query:data", (ctx) => ctx.answerCallbackQuery({ text: "This button is outdated — send the command again" }));

  bot.catch(async (error) => {
    const upgrade = upgradeOf(error.error, error.ctx.chat?.id);
    if (upgrade) {
      await followMigration(upgrade.from, upgrade.to, null).catch((migrationError) => console.error(`[bot] could not follow ${upgrade.from} → ${upgrade.to}:`, migrationError));
      return;
    }
    console.error(`[bot] update ${error.ctx.update.update_id} failed:`, error.error);
    if (error.ctx.callbackQuery) void error.ctx.answerCallbackQuery({ text: "Something went wrong 😕" }).catch(() => {});
  });

  const perform = createPerformer({ sql, api: bot.api, apiFor, me: () => bot.botInfo, commands: COMMAND_NAMES, dispatch, selfEdits, assistant });

  return { bot, membership, assistant, selfEdits, interjector, onJoined, cardOffersIdle: async () => void (await Promise.allSettled([...pendingOffers])), perform };
}

const OWNER_COMMANDS = [
  ...PRIVATE_COMMANDS,
  { command: "chats", description: "Bot's chats: approve, attach import" },
  { command: "botstatus", description: "Chronicler status and budget" },
  { command: "notes", description: "Private notes the bot keeps (owners only)" },
  { command: "reminders", description: "Promises and plans from your own DMs" },
];

/** Every name the bot's commands answer to, menus or not: something asked for later that starts with one is that command. */
export const COMMAND_NAMES: ReadonlySet<string> = new Set([
  ...[...GROUP_COMMANDS, ...OWNER_COMMANDS].map(({ command }) => command),
  ...["start", "members", "projects", "project", "today", "week", "alias", "unalias", "link", "app"],
]);

/**
 * With `sql`, owners removed from ADMIN_TG_IDS also lose their owner menu, and the stored is_admin flag is
 * brought in line with the list (nothing trusts the flag; it is kept accurate for whoever reads the table).
 */
export async function registerCommands(bot: Bot<BotContext>, ownerTgIds: number[], sql?: Sql): Promise<void> {
  await bot.api.setMyCommands(GROUP_COMMANDS, { scope: { type: "all_group_chats" } });
  await bot.api.setMyCommands(PRIVATE_COMMANDS, { scope: { type: "all_private_chats" } });
  for (const tgId of ownerTgIds) {
    await bot.api.setMyCommands(OWNER_COMMANDS, { scope: { type: "chat", chat_id: tgId } }).catch(() => {});
  }
  if (!sql) return;
  const former = await sql<{ tg_id: number }[]>`
    SELECT tg_id FROM users WHERE is_admin AND tg_id IS NOT NULL AND NOT (tg_id = ANY(${ownerTgIds}::bigint[]))`;
  for (const { tg_id: tgId } of former) {
    await bot.api.deleteMyCommands({ scope: { type: "chat", chat_id: tgId } }).catch(() => {});
  }
  await sql`
    UPDATE users SET is_admin = coalesce(tg_id = ANY(${ownerTgIds}::bigint[]), false)
    WHERE is_admin IS DISTINCT FROM coalesce(tg_id = ANY(${ownerTgIds}::bigint[]), false)`;
}

/** Owners are the configured ADMIN_TG_IDS only; `sql` is unused and kept for existing callers. */
export function resumeButton(chatId: number): InlineKeyboard {
  return new InlineKeyboard().text("▶️ Resume the chronicler", `chatresume:${encodeChat(chatId)}`);
}

export async function notifyAdmins(bot: Bot<BotContext>, _sql: Sql, adminTgIds: number[], text: string, offer?: { resumeChatId: number }): Promise<void> {
  const reply_markup = offer ? resumeButton(offer.resumeChatId) : undefined;
  for (const tgId of new Set(adminTgIds)) {
    await bot.api.sendMessage(tgId, text, { reply_markup }).catch(() => {});
  }
}

export const ALLOWED_UPDATES = ["message", "edited_message", "callback_query", "chat_member", "my_chat_member", ...BUSINESS_UPDATES] as const;
