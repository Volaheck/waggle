import type Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createBot } from "../src/bot/bot.js";
import { chatsToRead, scheduleFor, zonedTime } from "../src/core/business-reminders.js";
import type { Config } from "../src/core/config.js";
import { createSql, migrate, type Sql } from "../src/core/db.js";
import { readChat, reminderLine, REMINDERS_SYSTEM_PROMPT, sendDueReminders, type RemindersResult } from "../src/worker/business-reminders.js";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const TZ = "Europe/Warsaw";
const OWNER = 9000;
const FRIEND = { id: 7001, is_bot: false, first_name: "Anna" };
const ME = { id: OWNER, is_bot: false, first_name: "Me" };

describe("reminder times", () => {
  it("turn a local date and time into the right instant, across daylight saving", () => {
    expect(zonedTime("2026-11-10", "19:00", TZ).toISOString()).toBe("2026-11-10T18:00:00.000Z");
    expect(zonedTime("2026-07-10", "19:00", TZ).toISOString()).toBe("2026-07-10T17:00:00.000Z");
    expect(zonedTime("2026-03-29", "12:00", TZ).toISOString()).toBe("2026-03-29T10:00:00.000Z");
  });

  it("remind of a plan two hours ahead, of the owner's promise that morning, of theirs when due", () => {
    const now = new Date("2026-11-09T21:00:00Z"); // 22:00 in Warsaw
    expect(scheduleFor({ kind: "plan", by: "both", date: "2026-11-12", time: "19:00" }, now, TZ)?.remindAt.toISOString()).toBe("2026-11-12T16:00:00.000Z");
    expect(scheduleFor({ kind: "promise", by: "me", date: "2026-11-10", time: null }, now, TZ)).toMatchObject({
      remindAt: new Date("2026-11-10T09:00:00Z"),
      dueHasTime: false,
    });
    expect(scheduleFor({ kind: "promise", by: "them", date: "2026-11-10", time: "15:00" }, now, TZ)?.remindAt.toISOString()).toBe("2026-11-10T14:00:00.000Z");
  });

  it("ask about a promise with no date after as many days as its words suggest, never the next morning whatever it waits on", () => {
    const now = new Date("2026-11-09T21:00:00Z"); // 22:00 in Warsaw
    const undated = (checkInDays?: number | null) => scheduleFor({ kind: "promise", by: "them", date: null, time: null, checkInDays }, now, TZ);
    expect(undated(1)).toEqual({ dueAt: null, dueHasTime: false, remindAt: new Date("2026-11-10T09:00:00Z") });
    expect(undated(7)?.remindAt.toISOString()).toBe("2026-11-16T09:00:00.000Z");
    // Nothing said of when: in three days; and a number that is none is taken as that, or held to a day and a year.
    expect(undated(null)?.remindAt.toISOString()).toBe("2026-11-12T09:00:00.000Z");
    expect(undated()?.remindAt.toISOString()).toBe("2026-11-12T09:00:00.000Z");
    expect(undated(Number.NaN)?.remindAt.toISOString()).toBe("2026-11-12T09:00:00.000Z");
    expect(undated(0)?.remindAt.toISOString()).toBe("2026-11-10T09:00:00.000Z");
    expect(undated(100_000)?.remindAt.toISOString()).toBe("2027-11-09T09:00:00.000Z");
    // A day half a year on is kept as it is.
    expect(scheduleFor({ kind: "promise", by: "me", date: "2027-05-09", time: null }, now, TZ)?.remindAt.toISOString()).toBe("2027-05-09T08:00:00.000Z");
  });

  it("fall back to a later moment, and give up once every moment has passed", () => {
    const now = new Date("2026-11-10T17:00:00Z"); // 18:00 in Warsaw, the plan is at 19:00
    expect(scheduleFor({ kind: "plan", by: "both", date: "2026-11-10", time: "19:00" }, now, TZ)?.remindAt.toISOString()).toBe("2026-11-10T17:30:00.000Z");
    expect(scheduleFor({ kind: "plan", by: "both", date: "2026-11-10", time: null }, now, TZ)).toBeNull();
    expect(scheduleFor({ kind: "plan", by: "both", date: null, time: null }, now, TZ)).toBeNull();
  });

  it("phrase a reminder by who committed", () => {
    const base = { chat_name: "Anna <K>", what: "скинуть договор", due_at: null, due_has_time: false };
    expect(reminderLine({ ...base, kind: "promise", committed_by: "me" }, TZ)).toBe("You promised <b>Anna &lt;K&gt;</b>: скинуть договор");
    expect(reminderLine({ ...base, kind: "promise", committed_by: "them" }, TZ)).toBe("<b>Anna &lt;K&gt;</b> promised you: скинуть договор");
    expect(reminderLine({ ...base, kind: "plan", committed_by: "both", due_at: new Date("2026-11-12T18:00:00Z"), due_has_time: true }, TZ)).toBe(
      "Plan with <b>Anna &lt;K&gt;</b>: скинуть договор · 12 Nov, 19:00",
    );
    // A day of another year says its year.
    expect(reminderLine({ ...base, kind: "promise", committed_by: "me", due_at: new Date("2099-05-09T21:59:00Z"), due_has_time: false }, TZ)).toBe(
      "You promised <b>Anna &lt;K&gt;</b>: скинуть договор · 9 May 2099",
    );
    for (const rule of [
      "A request, an ask or an instruction is no promise of the one it is put to",
      "never while they have not answered",
      "the message that agrees, never the request",
      "A proposal the other side has not answered yet is no plan",
      "however far it is, never a day before today's",
      "check_in_days",
      "agreed_with",
      "A line marked ↩m123 replies to the message m123",
      "A move one side only proposed and the other has not accepted resolves nothing and adds nothing",
    ]) {
      expect(REMINDERS_SYSTEM_PROMPT).toContain(rule);
    }
  });
});

describe.skipIf(!DATABASE_URL)("reminders from owners' private chats", () => {
  let sql: Sql;
  let bot: ReturnType<typeof createBot>["bot"];
  let updateId = 1;
  let answer: RemindersResult = { items: [], resolved: [] };
  const prompts: string[] = [];
  const calls: { method: string; payload: Record<string, any> }[] = [];
  const config = {
    BOT_TOKEN: "123456:TEST-TOKEN", ADMIN_TG_IDS: [OWNER], DATABASE_URL: DATABASE_URL!, BOT_MODE: "polling", PORT: 0, EXTRACTION_MODEL: "x", EXTRACTION_INTERVAL_HOURS: 6,
    MESSAGE_RETENTION_DAYS: 7, DISPLAY_TIMEZONE: TZ, MONTHLY_LLM_BUDGET_USD: 60, CHAT_MONTHLY_BUDGET_USD: 20, WEB_DIST_DIR: "web/dist", DEV_BROWSER_LOGIN: false,
    DEV_LOGIN_AS: "", BUSINESS_MESSAGE_RETENTION_DAYS: 30, BUSINESS_REMINDER_MODEL: "claude-haiku-5-5", BUSINESS_REMINDERS_MONTHLY_BUDGET_USD: 2,
  } as unknown as Config;
  const anthropic = {
    messages: {
      stream(params: { messages: { content: string }[] }) {
        prompts.push(params.messages[0]!.content);
        const message = { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }], usage: { input_tokens: 2_000, output_tokens: 200 } };
        return { currentMessage: message, finalMessage: async () => message };
      },
    },
  } as unknown as Anthropic;
  const fakeApi = async (_prev: unknown, method: string, payload: Record<string, any>) => {
    calls.push({ method, payload });
    if (method === "sendMessage" || method === "editMessageText") {
      return { ok: true, result: { message_id: 1, date: 0, chat: { id: payload.chat_id ?? 0, type: "private", first_name: "x" }, text: payload.text } };
    }
    return { ok: true, result: true };
  };
  const chat = { id: FRIEND.id, type: "private", first_name: "Anna" };
  const say = (from: typeof FRIEND, messageId: number, text: string, minutesAgo = 30, replyTo?: number) =>
    bot.handleUpdate({
      update_id: updateId++,
      business_message: {
        business_connection_id: "own",
        message_id: messageId,
        date: Math.floor(Date.now() / 1000) - minutesAgo * 60,
        chat,
        from,
        text,
        ...(replyTo ? { reply_to_message: { message_id: replyTo, date: 0, chat, text: "…" } } : {}),
      },
    } as never);
  const sent = () => calls.filter((call) => call.method === "sendMessage" || call.method === "editMessageText").map((call) => String(call.payload.text));
  const deps = () => ({ sql, anthropic, api: bot.api, config, log: () => {} });
  const reminders = () => sql<{ id: number; what: string; status: string; committed_by: string }[]>`SELECT id, what, status, committed_by FROM business_reminders ORDER BY id`;

  beforeAll(async () => {
    sql = createSql(DATABASE_URL!);
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
    await migrate(sql);
    bot = createBot({ sql, config, anthropic }).bot;
    bot.botInfo = { id: 1, is_bot: true, first_name: "Waggle", username: "waggle_bot" } as typeof bot.botInfo;
    bot.api.config.use(fakeApi as never);
    await bot.handleUpdate({
      update_id: updateId++,
      business_connection: { id: "own", user: ME, user_chat_id: OWNER, date: 0, is_enabled: true },
    } as never);
  });

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(() => {
    calls.length = 0;
    prompts.length = 0;
  });

  it("keeps both sides of the conversation and reads it once it is quiet", async () => {
    await say(ME, 1, "Завтра скину тебе договор, мой номер +48 600 123 456");
    await say(FRIEND, 2, "Отлично! И давай в четверг в 19:00 созвонимся");
    await say(ME, 3, "Ок", 5);
    expect(await chatsToRead(sql, 10, 60)).toEqual([]);
    await sql`UPDATE business_dialogue SET sent_at = sent_at - interval '10 minutes'`;
    const [ready] = await chatsToRead(sql, 10, 60);
    expect(ready).toMatchObject({ connection_id: "own", chat_id: FRIEND.id, owner_chat_id: OWNER });

    answer = {
      items: [
        { kind: "promise", by: "me", what: "скинуть договор", date: "2099-01-02", time: null, check_in_days: null, source: "m1", agreed_with: null },
        { kind: "plan", by: "both", what: "созвон", date: "2099-01-05", time: "19:00", check_in_days: null, source: "m3", agreed_with: "m2" },
        { kind: "plan", by: "both", what: "in the past", date: "2000-01-01", time: "10:00", check_in_days: null, source: "m3", agreed_with: "m2" },
        { kind: "promise", by: "them", what: "", date: null, time: null, check_in_days: null, source: "m2", agreed_with: null },
      ],
      resolved: [],
    };
    await readChat(deps(), ready!);
    expect(prompts[0]).toContain("<new_messages>");
    expect(prompts[0]).toMatch(/\] me: Завтра скину тебе договор/);
    expect(prompts[0]).toMatch(/\] Anna: Отлично!/);
    expect(prompts[0]).not.toContain("600 123 456");
    expect(prompts[0]).toMatch(/\(today\)/);
    expect((await reminders()).map((row) => [row.what, row.committed_by])).toEqual([
      ["скинуть договор", "me"],
      ["созвон", "both"],
    ]);
    expect(sent()).toEqual([
      expect.stringMatching(/^📝 Noted\. You promised <b>Anna<\/b>: скинуть договор · 2 Jan 2099\nI'll remind you 2 Jan 2099, 10:00\.$/),
      expect.stringContaining("📝 Noted. Plan with <b>Anna</b>: созвон"),
    ]);
    expect(await chatsToRead(sql, 0, 0)).toEqual([]);
    const [usage] = await sql<{ purpose: string }[]>`SELECT purpose FROM llm_usage`;
    expect(usage?.purpose).toBe("business_reminders");
  });

  it("sees what it already tracks and closes what the chat settled", async () => {
    const [promise] = await reminders();
    await say(ME, 4, "Скинул договор", 20);
    answer = { items: [], resolved: [`r${promise!.id}`, "r999999"] };
    const [ready] = await chatsToRead(sql, 10, 60);
    await readChat(deps(), ready!);
    expect(prompts[0]).toContain(`[r${promise!.id}] promise by me: скинуть договор`);
    expect(prompts[0]).toMatch(/<context>[\s\S]*Завтра скину/);
    expect((await reminders()).map((row) => row.status)).toEqual(["done", "open"]);
  });

  it("takes a promise only from its maker's own message: the owner's request is no promise of the other person's", async () => {
    const before = (await reminders()).length;
    const lastId = Math.max(0, ...(await reminders()).map((row) => Number(row.id)));
    const lines: string[] = [];
    const read = async () => {
      const [ready] = await chatsToRead(sql, 10, 60);
      await readChat({ ...deps(), log: (line) => lines.push(line) }, ready!);
    };
    // The owner asks, and nobody answers: whatever the model makes of it, nothing is noted.
    await say(ME, 20, "Когда вернёшься, нужно будет чтобы ещё отсканила свидетельство", 20);
    answer = {
      items: [
        { kind: "promise", by: "them", what: "отсканировать свидетельство", date: null, time: null, check_in_days: 7, source: "m20", agreed_with: null },
        { kind: "promise", by: "them", what: "из ниоткуда", date: null, time: null, check_in_days: 1, source: "m999", agreed_with: null },
        { kind: "promise", by: "me", what: "чужими словами", date: null, time: null, check_in_days: 1, source: "nonsense", agreed_with: null },
        // A plan only the owner spoke of: nobody accepted it, whatever message of the owner's the model points at.
        { kind: "plan", by: "both", what: "созвон без ответа", date: "2099-01-05", time: "19:00", check_in_days: null, source: "m20", agreed_with: null },
        { kind: "plan", by: "both", what: "созвон с собой", date: "2099-01-05", time: "19:00", check_in_days: null, source: "m20", agreed_with: "m4" },
      ],
      resolved: [],
    };
    await read();
    expect(await reminders()).toHaveLength(before);
    expect(sent()).toEqual([]);
    expect(lines).toEqual(["[reminders] left out 5 commitment(s) that whoever was to keep them did not make in a message of their own, or a plan only one side spoke of"]);
    // She agrees in a message of her own: now it is her promise, asked about in a week, as its words suggest.
    await say(FRIEND, 21, "Ок, отсканю", 20);
    answer = { items: [{ kind: "promise", by: "them", what: "отсканировать свидетельство", date: null, time: null, check_in_days: 7, source: "m21", agreed_with: null }], resolved: [] };
    await read();
    expect(prompts.at(-1)).toMatch(/<context>[\s\S]*нужно будет чтобы ещё отсканила[\s\S]*<new_messages>[\s\S]*Ок, отсканю/);
    const [noted] = await sql<{ committed_by: string; source_msg_id: number; remind_at: Date; due_at: Date | null }[]>`
      SELECT committed_by, source_msg_id, remind_at, due_at FROM business_reminders WHERE what = 'отсканировать свидетельство'`;
    expect(noted).toMatchObject({ committed_by: "them", source_msg_id: 21, due_at: null });
    const days = (noted!.remind_at.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6);
    expect(days).toBeLessThan(7.5);
    expect(sent()).toEqual([expect.stringContaining("📝 Noted. <b>Anna</b> promised you: отсканировать свидетельство")]);
    // A promise read as both sides' is the one's whose message says it.
    await say(ME, 22, "Скину тебе скан сам", 20);
    // «В мае», read as the May that has passed, is the next one; a day just past is no commitment to remind of.
    const longPast = new Date(Date.now() - 200 * 86_400_000).toISOString().slice(0, 10);
    const justPast = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
    answer = {
      items: [
        { kind: "promise", by: "both", what: "скинуть скан", date: null, time: null, check_in_days: 1, source: "m22", agreed_with: null },
        { kind: "promise", by: "me", what: "вернуть в мае", date: longPast, time: null, check_in_days: null, source: "m22", agreed_with: null },
        { kind: "promise", by: "me", what: "к концу года", date: justPast, time: null, check_in_days: null, source: "[m22]", agreed_with: null },
        { kind: "plan", by: "both", what: "уже прошло", date: justPast, time: "10:00", check_in_days: null, source: "m22", agreed_with: "m21" },
        // A plan whose other side's word is in the context stands, whichever of its two messages is called the source.
        { kind: "plan", by: "both", what: "встреча", date: "2099-02-01", time: null, check_in_days: null, source: "m22", agreed_with: "m21" },
        { kind: "plan", by: "both", what: "вторая встреча", date: "2099-02-02", time: null, check_in_days: null, source: "m21", agreed_with: "m22" },
        // Both of its messages read long ago: nothing new settles it.
        { kind: "plan", by: "both", what: "старая встреча", date: "2099-02-03", time: null, check_in_days: null, source: "m2", agreed_with: "m1" },
      ],
      resolved: [],
    };
    lines.length = 0;
    await read();
    expect(lines).toEqual([
      "[reminders] left out 1 commitment(s) that whoever was to keep them did not make in a message of their own, or a plan only one side spoke of",
      "[reminders] left out 1 commitment(s) whose time has passed",
    ]);
    expect(await sql`SELECT committed_by FROM business_reminders WHERE what = 'скинуть скан'`).toEqual([{ committed_by: "me" }]);
    const [nextYear] = await sql<{ due_at: Date }[]>`SELECT due_at FROM business_reminders WHERE what = 'вернуть в мае'`;
    const yearOn = (nextYear!.due_at.getTime() - new Date(`${longPast}T12:00:00Z`).getTime()) / 86_400_000;
    expect(yearOn).toBeGreaterThan(364);
    expect(yearOn).toBeLessThan(367.5);
    // A promise read with a day just past is asked about like one with no day; a plan of a day past is none.
    expect(await sql`SELECT what, due_at, source_msg_id FROM business_reminders WHERE what IN ('к концу года', 'уже прошло', 'встреча', 'вторая встреча', 'старая встреча') ORDER BY id`).toEqual([
      { what: "к концу года", due_at: null, source_msg_id: 22 },
      { what: "встреча", due_at: expect.any(Date), source_msg_id: 22 },
      { what: "вторая встреча", due_at: expect.any(Date), source_msg_id: 22 },
    ]);

    // A move one side only proposed: its new version is left out, and the reminder it would replace stays open.
    const [meeting] = await sql<{ id: number }[]>`SELECT id FROM business_reminders WHERE what = 'встреча'`;
    await say(ME, 23, "давай перенесём встречу на март?", 20);
    answer = {
      items: [{ kind: "plan", by: "both", what: "встреча", date: "2099-03-01", time: null, check_in_days: null, source: "m23", agreed_with: null }],
      resolved: [`r${meeting!.id}`],
    };
    await read();
    expect(await sql`SELECT status FROM business_reminders WHERE id = ${meeting!.id}`).toEqual([{ status: "open" }]);

    // An «ок» is read with the request it replies to, however many lines came in between.
    await say(ME, 30, "нужно будет ещё отсканить паспорт", 300);
    for (let index = 0; index < 14; index += 1) await say(index % 2 ? ME : FRIEND, 31 + index, `просто болтовня ${index}`, 250 - index);
    answer = { items: [], resolved: [] };
    await read();
    await say(FRIEND, 50, "ок", 20, 30);
    await read();
    expect(prompts.at(-1)).toMatch(/<context>\n\[m30 [^\]]*\] me: нужно будет ещё отсканить паспорт\n/);
    expect(prompts.at(-1)).toMatch(/<new_messages>\n\[m50 [^\]]* ↩m30\] Anna: ок/);
    await sql`UPDATE business_reminders SET status = 'dropped' WHERE id > ${lastId}`;
  });

  it("sends a reminder once it is due, and the buttons snooze and close it", async () => {
    const [, plan] = await reminders();
    await sql`UPDATE business_reminders SET remind_at = now() - interval '1 minute' WHERE id = ${plan!.id}`;
    expect(await sendDueReminders(deps())).toBe(1);
    expect(await sendDueReminders(deps())).toBe(0);
    const reminder = calls.find((call) => call.method === "sendMessage")!;
    expect(reminder.payload.text).toMatch(/^⏰ Plan with <b>Anna<\/b>: созвон/);
    expect(JSON.stringify(reminder.payload.reply_markup)).toContain(`bzr:done:${plan!.id}`);
    expect(JSON.stringify(reminder.payload.reply_markup)).toContain(`bzr:week:${plan!.id}`);

    const tap = (from: typeof FRIEND, data: string) =>
      bot.handleUpdate({
        update_id: updateId++,
        callback_query: { id: String(updateId), from, chat_instance: "ci", data, message: { message_id: 5, date: 0, chat: { id: from.id, type: "private", first_name: "x" }, text: "r" } },
      } as never);
    await tap(FRIEND, `bzr:done:${plan!.id}`);
    expect((await reminders())[1]!.status).toBe("sent");
    await tap(ME, `bzr:hour:${plan!.id}`);
    const [snoozed] = await sql<{ status: string; remind_at: Date }[]>`SELECT status, remind_at FROM business_reminders WHERE id = ${plan!.id}`;
    expect(snoozed!.status).toBe("open");
    expect(snoozed!.remind_at.getTime()).toBeGreaterThan(Date.now() + 55 * 60 * 1000);
    await tap(ME, `bzr:week:${plan!.id}`);
    const [inWeek] = await sql<{ remind_at: Date }[]>`SELECT remind_at FROM business_reminders WHERE id = ${plan!.id}`;
    expect(inWeek!.remind_at.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect(inWeek!.remind_at.getTime()).toBeLessThan(Date.now() + 7.5 * 86_400_000);

    calls.length = 0;
    await bot.handleUpdate({
      update_id: updateId++,
      message: { message_id: 6, date: Math.floor(Date.now() / 1000), chat: { id: OWNER, type: "private", first_name: "Me" }, from: ME, text: "/reminders", entities: [{ type: "bot_command", offset: 0, length: 10 }] },
    } as never);
    expect(sent()).toEqual([expect.stringMatching(/Plan with <b>Anna<\/b>: созвон[\s\S]*reminder /)]);

    await tap(ME, `bzr:done:${plan!.id}`);
    expect((await reminders())[1]!.status).toBe("done");
  });

  it("forgets the conversation and the reminders when the owner disconnects", async () => {
    await say(FRIEND, 7, "Пока");
    await bot.handleUpdate({ update_id: updateId++, business_connection: { id: "own", user: ME, user_chat_id: OWNER, date: 0, is_enabled: false } } as never);
    expect((await sql`SELECT count(*)::int AS n FROM business_dialogue`)[0]!.n).toBe(0);
    expect(await reminders()).toEqual([]);
  });
});
