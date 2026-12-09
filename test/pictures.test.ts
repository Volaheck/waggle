import type Anthropic from "@anthropic-ai/sdk";
import type { Api } from "grammy";
import type { Message, UserFromGetMe } from "grammy/types";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOOK_TOOL, pictureBlocks, replySystemPrompt, showsPicture } from "../src/bot/assistant.js";
import { createBot } from "../src/bot/bot.js";
import { registerChat, setChatStatus } from "../src/core/chats.js";
import type { Config } from "../src/core/config.js";
import { createSql, migrate, type Sql } from "../src/core/db.js";
import { clearExpiredTexts } from "../src/core/messages.js";
import { imageOf, MAX_PICTURES, pictureLabel, sniffImage, telegramImageFetcher, type SeenImage } from "../src/core/pictures.js";
import { forgetUser, resolveUser } from "../src/core/users.js";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const me = { id: 4343, is_bot: true, first_name: "Waggle", username: "waggle_test_bot", can_join_groups: true, can_read_all_group_messages: true } as unknown as UserFromGetMe;
const size = (id: string, edge: number, bytes = 100_000) => ({ file_id: id, file_unique_id: id, width: edge, height: Math.round(edge * 0.75), file_size: bytes });
const photo = (id: string) => [size(`${id}-s`, 90), size(`${id}-m`, 320), size(`${id}-x`, 800), size(`${id}-y`, 1280), size(`${id}-w`, 2560, 900_000)];

describe("what a message carries to look at", () => {
  it("takes a photo's largest size the API does not scale down, and a stand-in for what moves", () => {
    expect(imageOf({ photo: photo("p") })).toEqual({ fileId: "p-y", preview: false });
    expect(imageOf({ photo: [size("tiny", 90)] })).toEqual({ fileId: "tiny", preview: false });
    const thumbnail = size("thumb", 320);
    expect(imageOf({ sticker: { file_id: "st", is_animated: false, is_video: false } as never })).toEqual({ fileId: "st", preview: false });
    expect(imageOf({ sticker: { file_id: "st", is_animated: true, is_video: false, thumbnail } as never })).toEqual({ fileId: "thumb", preview: true });
    expect(imageOf({ video: { file_id: "v", thumbnail } as never })).toEqual({ fileId: "thumb", preview: true });
    // A GIF carries `document` too; it is the GIF's frame that is looked at, not the file.
    expect(imageOf({ animation: { file_id: "a", thumbnail } as never, document: { file_id: "a", mime_type: "video/mp4" } as never })).toEqual({ fileId: "thumb", preview: true });
    expect(imageOf({ document: { file_id: "d", mime_type: "image/png", file_size: 2_000_000 } as never })).toEqual({ fileId: "d", preview: false });
    expect(imageOf({ document: { file_id: "d", mime_type: "image/png", file_size: 9_000_000, thumbnail } as never })).toEqual({ fileId: "thumb", preview: true });
    expect(imageOf({ document: { file_id: "d", mime_type: "image/heic", file_size: 1_000, thumbnail } as never })).toEqual({ fileId: "thumb", preview: true });
    expect(imageOf({ document: { file_id: "d", mime_type: "application/pdf", thumbnail } as never })).toBeNull();
    expect(imageOf({ video: { file_id: "v" } as never })).toBeNull();
    expect(imageOf(undefined)).toBeNull();
  });

  it("tells the type by the bytes, never by the name", () => {
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]))).toBe("image/png");
    expect(sniffImage(new TextEncoder().encode("GIF89a..."))).toBe("image/gif");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<html>not a picture</html>"))).toBeNull();
    expect(sniffImage(new Uint8Array([]))).toBeNull();
  });

  it("tells the model what it looks at, a still frame as one", () => {
    expect(pictureLabel("photo", false)).toBe("the photo");
    expect(pictureLabel("video", true)).toContain("you can't watch it");
    expect(pictureLabel("GIF", true)).toContain("still frame");
    expect(pictureLabel("file", true)).toContain("too big to look at whole");
    const blocks = pictureBlocks([
      { msgId: 5, ref: { fileId: "a", preview: false }, mediaType: "photo", author: 'Kit "the <b>"', role: "the message they reply to", image: { mediaType: "image/jpeg", data: "AAAA" } },
      { msgId: 6, ref: { fileId: "b", preview: false }, mediaType: "photo", author: "Dora", role: "the question's own", image: null },
    ]);
    expect(blocks[0]).toEqual({ type: "text", text: `\n<picture message="5" from="Kit 'the 'b''" what="the photo" of="the message they reply to">` });
    expect(blocks[1]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
    expect(blocks[3]).toEqual({ type: "text", text: `\n<picture message="6" from="Dora" what="the photo" of="the question's own" unavailable="it could not be loaded" />` });
  });

  it("takes a picture sent to the bot as a question, and a sticker or a GIF in reply to it as a reaction", () => {
    const base = { message_id: 1, date: 0, chat: { id: -1, type: "supergroup" }, from: { id: 7, is_bot: false, first_name: "Bob" } };
    const toBot = { reply_to_message: { message_id: 0, date: 0, chat: base.chat, from: me, text: "покажи" } };
    const mention = { caption: "@waggle_test_bot", caption_entities: [{ type: "mention", offset: 0, length: 16 }] };
    const thumbnail = size("t", 320);
    expect(showsPicture({ ...base, ...toBot, photo: photo("p") } as unknown as Message, me)).toBe(true);
    expect(showsPicture({ ...base, ...toBot, document: { file_id: "d", mime_type: "image/png", file_size: 10 } } as unknown as Message, me)).toBe(true);
    expect(showsPicture({ ...base, ...toBot, sticker: { file_id: "s", is_animated: false, is_video: false } } as unknown as Message, me)).toBe(false);
    expect(showsPicture({ ...base, ...toBot, animation: { file_id: "a", thumbnail } } as unknown as Message, me)).toBe(false);
    expect(showsPicture({ ...base, ...mention, animation: { file_id: "a", thumbnail } } as unknown as Message, me)).toBe(true);
    expect(showsPicture({ ...base, ...toBot, voice: { file_id: "v" } } as unknown as Message, me)).toBe(false);
    // Telegram sends a GIF as an animation with a document beside it: still a reaction.
    const gif = { animation: { file_id: "g", thumbnail }, document: { file_id: "g", mime_type: "image/gif", file_size: 10, thumbnail } };
    expect(showsPicture({ ...base, ...toBot, ...gif } as unknown as Message, me)).toBe(false);
    // A quote of another chat's picture with a mention calls the bot in on it; without one it is nothing to the bot.
    const quote = { external_reply: { origin: { type: "user", date: 0, sender_user: { id: 8, is_bot: false, first_name: "Kit" } }, photo: photo("q") } };
    expect(showsPicture({ ...base, ...quote, ...mention } as unknown as Message, me)).toBe(true);
    expect(showsPicture({ ...base, ...quote, caption: "смотри" } as unknown as Message, me)).toBe(false);
  });

  describe("the download", () => {
    // A PNG header: the signature, then an IHDR chunk of 640×480.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 128, 0, 0, 1, 224, 8, 2, 0, 0, 0]);
    const api = { getFile: async () => ({ file_id: "f", file_unique_id: "f", file_path: "photos/f.png", file_size: png.length }) } as unknown as Api;
    const dropped = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "socket hang up at https://api.telegram.org/file/bot123:SECRET/x" } });
    afterEach(() => vi.unstubAllGlobals());

    it("tries a dropped connection once more", async () => {
      const fetch = vi.fn().mockRejectedValueOnce(dropped()).mockResolvedValueOnce(new Response(png));
      vi.stubGlobal("fetch", fetch);
      expect(await telegramImageFetcher("123:SECRET")(api, "f")).toEqual({ mediaType: "image/png", data: Buffer.from(png).toString("base64") });
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("says what went wrong by its code, never with the link that holds the token", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(dropped()));
      await expect(telegramImageFetcher("123:SECRET")(api, "f")).rejects.toThrow(/^the download failed \(TypeError ECONNRESET\)$/);
      const timeout = vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError"));
      vi.stubGlobal("fetch", timeout);
      await expect(telegramImageFetcher("123:SECRET")(api, "f")).rejects.toThrow("the download failed (TimeoutError)");
      expect(timeout).toHaveBeenCalledTimes(1);
    });
  });

  it("names no message for a quote from another chat, and says why a picture is not shown", () => {
    const blocks = pictureBlocks([
      { msgId: null, ref: { fileId: "q", preview: false }, mediaType: "photo", author: "Kit", role: "the message they quote from another chat", image: null, unavailable: "it is kept no longer" },
    ]);
    expect(blocks).toEqual([{ type: "text", text: `\n<picture from="Kit" what="the photo" of="the message they quote from another chat" unavailable="it is kept no longer" />` }]);
  });

  it("tells the model when to look, and to keep private data and faces to itself", () => {
    for (const model of ["claude-haiku-5-5", "claude-opus-5-5"]) {
      const prompt = replySystemPrompt(model);
      expect(prompt).toContain("- <picture>, after the question, when there is one");
      expect(prompt).toContain("A picture sent to you with no words asks for your take on it.");
      expect(prompt).toContain("call look_at_pictures with its message's number before you answer; never for a picture the question does not need");
      expect(prompt).toContain("Never say who a real person in a picture is from their face");
      expect(prompt).toContain("you never write out: at most say it is there");
      expect(prompt).toContain("How a person in one looks is as off limits as anywhere");
      expect(prompt).not.toContain("which you cannot see");
    }
    expect(LOOK_TOOL.description).toContain("never just in case");
  });
});

describe.skipIf(!DATABASE_URL)("pictures in an answer", () => {
  let sql: Sql;
  let chat = -1001000777000;
  let nextMsgId = 70_000;
  let updateId = 1;
  const now = () => Math.floor(Date.now() / 1000);
  const config = {
    BOT_TOKEN: "123456:TEST-TOKEN", ADMIN_TG_IDS: [9901], DATABASE_URL: DATABASE_URL!, BOT_MODE: "polling", PORT: 0, EXTRACTION_MODEL: "x", EXTRACTION_INTERVAL_HOURS: 6,
    EXTRACTION_PASS_MESSAGES: 200, EXTRACTION_MIN_GAP_MINUTES: 60, MESSAGE_RETENTION_DAYS: 7, DISPLAY_TIMEZONE: "UTC", MONTHLY_LLM_BUDGET_USD: 60, CHAT_MONTHLY_BUDGET_USD: 20,
    WEB_DIST_DIR: "web/dist", DEV_BROWSER_LOGIN: false, DEV_LOGIN_AS: "", REPLY_MODEL: "claude-haiku-5-5", REPLIES_MONTHLY_BUDGET_USD: 10, REPLY_PREMIUM_MODEL: "claude-opus-5-5",
    REPLY_PREMIUM_PER_MEMBER_PER_HOUR: 10, REPLY_PREMIUM_MONTHLY_BUDGET_USD: 0,
  } as unknown as Config;
  const sent: string[] = [];
  const telegram = async (_prev: unknown, method: string, payload: Record<string, any>) => {
    if (method === "getChatMember") return { ok: true, result: { status: "member", user: { id: payload.user_id, is_bot: false, first_name: "X" } } };
    if (method === "sendMessage") {
      sent.push(String(payload.text));
      return { ok: true, result: { message_id: ++nextMsgId, date: now(), chat: { id: payload.chat_id, type: "supergroup", title: "Hive" }, text: payload.text } };
    }
    return { ok: true, result: true };
  };
  /** Each file id's bytes, as base64; one missing fails to load. */
  const files = new Map<string, string>();
  const fetched: string[] = [];
  const fetchImage = async (_api: Api, fileId: string): Promise<SeenImage | null> => {
    fetched.push(fileId);
    const data = files.get(fileId);
    if (!data) throw new Error("the download failed with HTTP 404");
    return { mediaType: "image/jpeg", data };
  };
  /** Every request the model got, and what it answers next: a text, or a call to look at messages' pictures. */
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const replies: ({ text: string } | { look: number[] })[] = [];
  const claude = {
    messages: {
      create: async (params: Anthropic.MessageCreateParamsNonStreaming) => {
        requests.push(structuredClone(params));
        const next = replies.shift() ?? { text: "🐝 ok" };
        const usage = { input_tokens: 1000, output_tokens: 50 };
        if ("look" in next) {
          return { stop_reason: "tool_use", content: [{ type: "tool_use", id: `tu${requests.length}`, name: "look_at_pictures", input: { msg_ids: next.look } }], usage };
        }
        return { stop_reason: "end_turn", content: [{ type: "text", text: next.text }], usage };
      },
    },
  } as unknown as Anthropic;
  let bot: ReturnType<typeof createBot>["bot"];
  let assistant: ReturnType<typeof createBot>["assistant"];
  const alice = { id: 9951, is_bot: false, first_name: "Alice", username: "alice_p" };
  const bob = { id: 9952, is_bot: false, first_name: "Bob", username: "bob_p" };
  const group = () => ({ id: chat, type: "supergroup", title: "Hive" });
  const MENTION = "@waggle_test_bot";
  const mention = (text: string, inCaption = false) => {
    const full = text ? `${MENTION} ${text}` : MENTION;
    const entities = [{ type: "mention", offset: 0, length: MENTION.length }];
    return inCaption ? { caption: full, caption_entities: entities } : { text: full, entities };
  };
  const post = async (from: typeof alice, fields: Record<string, unknown>) => {
    const message = { message_id: ++nextMsgId, date: now(), chat: group(), from, ...fields };
    await bot.handleUpdate({ update_id: updateId++, message } as never);
    return message as unknown as Message;
  };
  const answered = async () => {
    await assistant!.idle();
  };
  /** What the model was shown after the question in a request: the pictures' lines and the images, in order. */
  const shown = (request: Anthropic.MessageCreateParamsNonStreaming) => {
    const content = request.messages[0]!.content as Anthropic.ContentBlockParam[];
    const question = content.findIndex((block) => block.type === "text" && block.text.includes("<question "));
    return content.slice(question + 1).map((block) => (block.type === "image" ? `[image ${(block.source as { data: string }).data}]` : block.type === "text" ? block.text.trim() : block.type));
  };

  beforeAll(async () => {
    sql = createSql(DATABASE_URL!);
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
    await migrate(sql);
    await registerChat(sql, chat, "Hive", null);
    await setChatStatus(sql, chat, "approved", null);
    for (const person of [alice, bob]) await resolveUser(sql, person, [], chat);
    const made = createBot({ sql, config, anthropic: claude, answerLimits: { memberGapMs: 0, albumWaitMs: 200 }, transport: telegram as never, fetchImage });
    made.bot.botInfo = me as typeof made.bot.botInfo;
    ({ bot, assistant } = made);
  });

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(() => {
    requests.length = 0;
    replies.length = 0;
    fetched.length = 0;
    sent.length = 0;
  });

  it("stores the file id of what a message carries, and the album it belongs to", async () => {
    const message = await post(bob, { photo: photo("cat"), caption: "мой кот", media_group_id: "album-1" });
    const [row] = await sql`SELECT media_type, image_file_id, image_preview, media_group_id FROM messages WHERE chat_id = ${chat} AND msg_id = ${message.message_id}`;
    expect(row).toEqual({ media_type: "photo", image_file_id: "cat-y", image_preview: false, media_group_id: "album-1" });
    const text = await post(bob, { text: "просто текст" });
    expect((await sql`SELECT image_file_id FROM messages WHERE chat_id = ${chat} AND msg_id = ${text.message_id}`)[0]!.image_file_id).toBeNull();
    expect(fetched).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("looks at the picture of the message a question replies to, and at none when nothing in the question has one", async () => {
    files.set("meme-y", "MEME");
    const meme = await post(bob, { photo: photo("meme") });
    replies.push({ text: "Кот на клавиатуре — классика." });
    await post(alice, { ...mention("что тут смешного?"), reply_to_message: meme });
    await answered();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tools).toEqual([LOOK_TOOL]);
    expect(shown(requests[0]!)).toEqual([`<picture message="${meme.message_id}" from="Bob" what="the photo" of="the message they reply to">`, "[image MEME]", "</picture>"]);
    expect(sent.at(-1)).toBe("Кот на клавиатуре — классика.");

    // A plain question with no picture in it costs no download.
    requests.length = 0;
    fetched.length = 0;
    await post(alice, mention("кто тут пишет на Rust?"));
    await answered();
    expect(fetched).toEqual([]);
    expect(shown(requests[0]!)).toEqual([]);
  });

  it("takes a bare mention under a picture as a call to look at it, and a captioned picture or a photo in reply to the bot as a question", async () => {
    files.set("chart-y", "CHART");
    const chart = await post(bob, { photo: photo("chart"), caption: "график за неделю" });
    await post(alice, { ...mention(""), reply_to_message: chart });
    await answered();
    expect(shown(requests[0]!)[0]).toContain('of="the message you are called in on"');
    expect(requests[0]!.messages[0]!.content).toContainEqual(expect.objectContaining({ type: "text", text: expect.stringContaining('calls_you_in_on="Bob\'s message" media="photo"') }));

    requests.length = 0;
    files.set("screen-y", "SCREEN");
    await post(alice, { photo: photo("screen"), ...mention("что за ошибка?", true) });
    await answered();
    expect(shown(requests[0]!)).toEqual([expect.stringContaining('from="Alice" what="the photo" of="the question\'s own"'), "[image SCREEN]", "</picture>"]);

    // A picture with nothing but emoji beside the mention gets a look and an answer, not just a reaction.
    requests.length = 0;
    files.set("lol-y", "LOL");
    await post(alice, { photo: photo("lol"), ...mention("😂", true) });
    await answered();
    expect(requests).toHaveLength(1);
    expect(shown(requests[0]!)).toContain("[image LOL]");

    // A photo with no words in reply to the bot asks for its take; a sticker there is only a reaction.
    requests.length = 0;
    files.set("shot-y", "SHOT");
    const toBot = { reply_to_message: { message_id: sent.length ? nextMsgId : 1, date: now(), chat: group(), from: me, text: "покажи" } };
    await post(alice, { photo: photo("shot"), ...toBot });
    await answered();
    expect(requests).toHaveLength(1);
    expect(shown(requests[0]!)).toContain("[image SHOT]");
    requests.length = 0;
    await post(alice, { sticker: { file_id: "stk", file_unique_id: "stk", type: "regular", width: 512, height: 512, is_animated: false, is_video: false }, ...toBot });
    await answered();
    expect(requests).toHaveLength(0);
  });

  it("looks at the whole album of a captioned photo, and says which picture could not be loaded", async () => {
    files.set("a1-y", "A1");
    files.set("a3-y", "A3");
    const first = await post(bob, { photo: photo("a1"), media_group_id: "trip", ...mention("какое фото лучше?", true) });
    // The rest of the album comes as messages of their own, while the answer waits for them.
    await post(bob, { photo: photo("a2"), media_group_id: "trip" });
    await post(bob, { photo: photo("a3"), media_group_id: "trip" });
    await answered();
    expect(requests).toHaveLength(1);
    const lines = shown(requests[0]!);
    expect(lines[0]).toContain(`message="${first.message_id}"`);
    expect(lines[1]).toBe("[image A1]");
    expect(lines[3]).toContain(`message="${first.message_id + 1}"`);
    expect(lines[3]).toContain('of="the album of the question\'s own" unavailable="it could not be loaded"');
    expect(lines[4]).toContain(`message="${first.message_id + 2}"`);
    expect(lines[5]).toBe("[image A3]");
  });

  it("shows a picture further up only when the model asks for it, once, and never one of after the question or of another chat", async () => {
    files.set("dog-y", "DOG");
    const dog = await post(bob, { photo: photo("dog"), caption: "смотрите кто пришёл" });
    await post(bob, { text: "он теперь живёт у нас" });
    replies.push({ look: [dog.message_id, 999_999, dog.message_id + 100_000] }, { text: "Корги, причём довольный." });
    const question = await post(alice, mention("глянь фото выше, что за порода?"));
    await answered();
    expect(requests).toHaveLength(2);
    expect(shown(requests[0]!)).toEqual([]);
    const [, assistantTurn, results] = requests[1]!.messages;
    expect(assistantTurn!.role).toBe("assistant");
    const result = (results!.content as Anthropic.ToolResultBlockParam[])[0]!;
    expect(result).toMatchObject({ type: "tool_result", tool_use_id: "tu1" });
    const content = result.content as (Anthropic.TextBlockParam | Anthropic.ImageBlockParam)[];
    expect(content[0]).toMatchObject({ type: "text", text: expect.stringContaining(`<picture message="${dog.message_id}" from="Bob" what="the photo" of="a message you asked to see">`) });
    expect(content[1]).toMatchObject({ type: "image", source: { data: "DOG" } });
    // One of after the question, or one that never was, is no picture to look at.
    expect(content.at(-1)).toMatchObject({ type: "text", text: `\n999999, ${dog.message_id + 100_000}: no picture you can look at (none, or kept no longer).` });
    expect(question.message_id).toBeLessThan(999_999);
    // The request after a look is asked as the first was, so its prompt stays cached.
    expect(requests[1]!.tool_choice).toBeUndefined();
    expect(sent.at(-1)).toBe("Корги, причём довольный.");
    expect(fetched).toEqual(["dog-y"]);

    // A second look is turned down, and then it can only answer.
    requests.length = 0;
    fetched.length = 0;
    replies.push({ look: [dog.message_id] }, { look: [dog.message_id + 1] }, { text: "Всё тот же корги." });
    await post(alice, mention("а на фото выше кто?"));
    await answered();
    expect(requests).toHaveLength(3);
    expect(requests[2]!.tool_choice).toEqual({ type: "none" });
    expect((requests[2]!.messages[4]!.content as Anthropic.ToolResultBlockParam[])[0]).toMatchObject({ content: "You looked already: answer now with what you have." });
    expect(fetched).toEqual(["dog-y"]);
    expect(sent.at(-1)).toBe("Всё тот же корги.");

    // A picture of another chat is not looked at, whatever its number.
    requests.length = 0;
    fetched.length = 0;
    const elsewhere = chat - 1;
    await registerChat(sql, elsewhere, "Other", null);
    await setChatStatus(sql, elsewhere, "approved", null);
    await sql`INSERT INTO messages (chat_id, msg_id, sent_at, text, media_type, image_file_id) VALUES (${elsewhere}, 1, now(), '', 'photo', 'secret-y')`;
    files.set("secret-y", "SECRET");
    replies.push({ look: [1] }, { text: "Не вижу такого." });
    await post(alice, mention("покажи фото номер 1"));
    await answered();
    expect(fetched).toEqual([]);
    const notes = ((requests[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[])[0]!.content as Anthropic.TextBlockParam[]).map((block) => block.text).join("");
    expect(notes).toContain("1: no picture you can look at");
  });

  it(`looks at ${MAX_PICTURES} pictures an answer at most`, async () => {
    const ids: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      files.set(`many${index}-y`, `M${index}`);
      ids.push((await post(bob, { photo: photo(`many${index}`), media_group_id: "many" })).message_id);
    }
    files.set("lone-y", "LONE");
    const lone = await post(bob, { photo: photo("lone") });
    files.set("more-y", "MORE");
    const more = await post(bob, { photo: photo("more") });
    const extra = await post(bob, { photo: photo("extra") });
    replies.push({ look: [ids[5]!, lone.message_id, more.message_id, extra.message_id] });
    await post(alice, { ...mention("сравни с фото ниже"), reply_to_message: { message_id: ids[0], date: now(), chat: group(), from: bob, photo: photo("many0"), media_group_id: "many" } });
    await answered();
    // Six of the album came with the question; of the four asked for, one was shown already and one is past the limit.
    expect(fetched).toEqual(["many0-y", "many1-y", "many2-y", "many3-y", "many4-y", "many5-y", "lone-y", "more-y"]);
    const notes = ((requests[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[])[0]!.content as Anthropic.TextBlockParam[]).map((block) => ("text" in block ? block.text : "")).join("");
    expect(notes).toContain(`${ids[5]}: shown after the question already.`);
    expect(notes).toContain(`${extra.message_id}: left out, one answer looks at ${MAX_PICTURES} pictures at most.`);
  });

  it("answers an album sent in reply to the bot once, with all its photos", async () => {
    for (const id of ["r1", "r2", "r3"]) files.set(`${id}-y`, id.toUpperCase());
    const toBot = { reply_to_message: { message_id: 1, date: now(), chat: group(), from: me, text: "скинь фото" } };
    await post(alice, { photo: photo("r1"), media_group_id: "reply-album", ...toBot });
    await post(alice, { photo: photo("r2"), media_group_id: "reply-album", ...toBot });
    await post(alice, { photo: photo("r3"), media_group_id: "reply-album", ...toBot });
    await answered();
    expect(requests).toHaveLength(1);
    expect(shown(requests[0]!).filter((line) => line.startsWith("[image"))).toEqual(["[image R1]", "[image R2]", "[image R3]"]);
  });

  it("shows no more pictures in one request than it can carry, and says so", async () => {
    const big = "B".repeat(8_000_000);
    for (const id of ["big1", "big2", "big3"]) files.set(`${id}-y`, big);
    await post(bob, { photo: photo("big1"), media_group_id: "big", ...mention("что на фото?", true) });
    await post(bob, { photo: photo("big2"), media_group_id: "big" });
    await post(bob, { photo: photo("big3"), media_group_id: "big" });
    await answered();
    const lines = shown(requests[0]!);
    expect(lines.filter((line) => line.startsWith("[image"))).toHaveLength(2);
    expect(lines.at(-1)).toContain('unavailable="too much to look at in one answer, with the pictures before it"');
  });

  it("looks at a replied picture only as long as it is kept: never once gone with its text, or of a refused message", async () => {
    // A message from before the bot kept file ids, still young: the picture Telegram passes along is looked at.
    files.set("pre-y", "PRE");
    const pre = await post(bob, { photo: photo("pre") });
    await sql`UPDATE messages SET image_file_id = NULL WHERE chat_id = ${chat} AND msg_id = ${pre.message_id}`;
    await post(alice, { ...mention("что это?"), reply_to_message: pre });
    await answered();
    expect(fetched).toEqual(["pre-y"]);

    // One whose text and picture are gone with age is not, though Telegram still passes it along.
    requests.length = 0;
    fetched.length = 0;
    files.set("aged-y", "AGED");
    const aged = await post(bob, { photo: photo("aged") });
    await sql`UPDATE messages SET sent_at = now() - interval '30 days', extracted_at = now() WHERE chat_id = ${chat} AND msg_id = ${aged.message_id}`;
    await clearExpiredTexts(sql, 7);
    await post(alice, { ...mention("а это?"), reply_to_message: aged });
    await answered();
    expect(fetched).toEqual([]);
    expect(shown(requests[0]!)).toEqual([expect.stringContaining('unavailable="it is kept no longer"')]);

    // Nor one the chronicler skipped as refused.
    requests.length = 0;
    files.set("bad-y", "BAD");
    const bad = await post(bob, { photo: photo("bad") });
    await sql`INSERT INTO app_state (key, value) VALUES (${`extraction_skipped:${chat}`}, ${sql.json({ msg_ids: [bad.message_id] })})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await post(alice, { ...mention("и это?"), reply_to_message: bad });
    await answered();
    expect(fetched).toEqual([]);
    await sql`DELETE FROM app_state WHERE key = ${`extraction_skipped:${chat}`}`;
  });

  it("looks at a picture quoted from another chat when the bot is mentioned with it", async () => {
    files.set("far-y", "FAR");
    const origin = { type: "user", date: now(), sender_user: { id: 8001, is_bot: false, first_name: "Kit" } };
    await post(alice, { ...mention("что скажешь?"), external_reply: { origin, photo: photo("far") } });
    await answered();
    expect(shown(requests[0]!)).toEqual(['<picture from="Kit" what="the photo" of="the message they quote from another chat">', "[image FAR]", "</picture>"]);
  });

  it("keeps what an edit swaps in: a new photo, or a file in place of a photo", async () => {
    const message = await post(bob, { photo: photo("before"), caption: "v1" });
    const edited = { ...message, edit_date: now(), photo: undefined, document: { file_id: "after", file_unique_id: "after", mime_type: "image/png", file_size: 1000 }, caption: "v2" };
    await bot.handleUpdate({ update_id: updateId++, edited_message: edited } as never);
    const [row] = await sql`SELECT media_type, image_file_id FROM messages WHERE chat_id = ${chat} AND msg_id = ${message.message_id}`;
    expect(row).toEqual({ media_type: "file", image_file_id: "after" });
  });

  it("forgets a picture's file id with the text: when texts expire, and when its author asks to be forgotten", async () => {
    const old = await post(bob, { photo: photo("old"), caption: "старьё" });
    await sql`UPDATE messages SET sent_at = now() - interval '30 days', extracted_at = now() WHERE chat_id = ${chat} AND msg_id = ${old.message_id}`;
    await clearExpiredTexts(sql, 7);
    expect((await sql`SELECT text, image_file_id FROM messages WHERE chat_id = ${chat} AND msg_id = ${old.message_id}`)[0]).toEqual({ text: "", image_file_id: null });

    const fresh = await post(bob, { photo: photo("fresh") });
    const [bobUser] = await sql<{ id: number }[]>`SELECT id FROM users WHERE tg_id = ${bob.id}`;
    await forgetUser(sql, bobUser!.id, { chatId: chat, messages: true });
    expect((await sql`SELECT image_file_id FROM messages WHERE chat_id = ${chat} AND msg_id = ${fresh.message_id}`)[0]!.image_file_id).toBeNull();
  });
});
