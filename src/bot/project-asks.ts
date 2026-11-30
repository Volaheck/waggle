import { InlineKeyboard, type Bot } from "grammy";
import type { Sql } from "../core/db.js";
import { UNDO_HOURS } from "../core/own-card.js";
import { canEditProject, hideProject, mergeProjects, renameProject, restoreProject } from "../core/projects.js";
import { escapeHtml, truncate } from "../core/text.js";
import type { BotContext } from "./kit.js";

/**
 * A merge, a new name or the removal of a project its author asks for in the chat (migrations/021_project_asks.sql).
 * The request's reading (src/bot/self-edits.ts) only proposes it: the bot shows what it would do, and does it on that
 * author's tap alone, with the Mini App's own code and checks (src/core/projects.ts) under the app's role. The self-edit
 * role, under which the chat's other writes run, renames, merges and hides nothing, so no misreading reaches these.
 * A new name and a removal have an Undo for a day; a merge has none, and the preview says so before the tap.
 */

type Language = "Russian" | "English";

export type ProjectAsk =
  | { op: "merge"; projectId: number; name: string; intoId: number; intoName: string }
  | { op: "rename"; projectId: number; name: string; to: string }
  /** `hiddenAs`: once done, the removal's row in the project's history, which alone its Undo takes back. */
  | { op: "remove"; projectId: number; name: string; hiddenAs?: number };

interface StoredAsk {
  id: number;
  chat_id: number;
  user_id: number;
  tg_id: number;
  asks: ProjectAsk[];
  /** What was done, each with the names it had then: what an Undo takes back. */
  done: ProjectAsk[] | null;
  status: "proposed" | "applied" | "cancelled" | "undone";
  receipt_msg_id: number | null;
  created_at: Date;
  /** When it was done (or turned down, or undone): its Undo's day counts from the tap that did it. */
  decided_at: Date | null;
}

const name = (text: string) => escapeHtml(truncate(text, 60));

const TEXTS = {
  Russian: {
    confirm: "Подтверди, и я сделаю:",
    yes: "✅ Да",
    no: "✖️ Нет",
    undo: "↩️ Отменить",
    merge: (ask: Extract<ProjectAsk, { op: "merge" }>) =>
      `🔀 солью «${name(ask.name)}» в «${name(ask.intoName)}»: его авторы, 👍 и сигналы перейдут к «${name(ask.intoName)}», а сам он уйдёт из каталога. Слияние не отменить.`,
    rename: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ переименую «${name(ask.name)}» в «${name(ask.to)}»`,
    remove: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 уберу «${name(ask.name)}» из каталога (вернуть можно в течение суток)`,
    merged: (ask: Extract<ProjectAsk, { op: "merge" }>) => `🔀 Слил «${name(ask.name)}» в «${name(ask.intoName)}»: его авторы, 👍 и сигналы теперь у «${name(ask.intoName)}».`,
    renamed: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ «${name(ask.name)}» теперь называется «${name(ask.to)}».`,
    removed: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 Убрал «${name(ask.name)}» из каталога.`,
    gone: (project: string) => `«${name(project)}» уже нет в каталоге, так что его не трогаю.`,
    notAuthor: (project: string) => `«${name(project)}»: ты больше не среди его авторов, так что его не трогаю.`,
    nameTaken: (to: string) => `«${name(to)}»: так уже называется другой проект, так что имя оставил прежним.`,
    sameName: (project: string) => `«${name(project)}» уже так и называется.`,
    kept: "✖️ Ничего не трогаю.",
    undone: "↩️ Вернул как было:",
    renamedBack: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ «${name(ask.to)}» снова называется «${name(ask.name)}».`,
    restored: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 «${name(ask.name)}» снова в каталоге.`,
    mergeStays: (ask: Extract<ProjectAsk, { op: "merge" }>) => `🔀 «${name(ask.name)}» остаётся слитым в «${name(ask.intoName)}»: слияние не отменить.`,
    renamedSince: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ «${name(ask.to)}» с тех пор переименовали, так что имя оставил как есть.`,
    oldNameTaken: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ «${name(ask.name)}»: так теперь называется другой проект, так что «${name(ask.to)}» остался «${name(ask.to)}».`,
    notRestored: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 «${name(ask.name)}» в каталог не вернуть: его с тех пор слили, вернули или его имя занял другой проект.`,
    rest: "Остальное не получилось, попробуй ещё раз чуть позже.",
    notYours: "Это может нажать только тот, кто просил.",
    expired: "Это предложение старше суток: попроси ещё раз.",
    doneAlready: "Уже сделано.",
    undoExpired: "Отменить можно только в течение суток.",
  },
  English: {
    confirm: "Confirm, and I'll do it:",
    yes: "✅ Yes",
    no: "✖️ No",
    undo: "↩️ Undo",
    merge: (ask: Extract<ProjectAsk, { op: "merge" }>) =>
      `🔀 merge “${name(ask.name)}” into “${name(ask.intoName)}”: its authors, 👍 and signals move to “${name(ask.intoName)}”, and it leaves the catalog. A merge can't be undone.`,
    rename: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ rename “${name(ask.name)}” to “${name(ask.to)}”`,
    remove: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 take “${name(ask.name)}” out of the catalog (it can be brought back within a day)`,
    merged: (ask: Extract<ProjectAsk, { op: "merge" }>) => `🔀 Merged “${name(ask.name)}” into “${name(ask.intoName)}”: its authors, 👍 and signals are “${name(ask.intoName)}”'s now.`,
    renamed: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ “${name(ask.name)}” is called “${name(ask.to)}” now.`,
    removed: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 Took “${name(ask.name)}” out of the catalog.`,
    gone: (project: string) => `“${name(project)}” is not in the catalog any more, so I left it alone.`,
    notAuthor: (project: string) => `“${name(project)}”: you are not among its authors any more, so I left it alone.`,
    nameTaken: (to: string) => `“${name(to)}”: another project has that name, so the name stays as it was.`,
    sameName: (project: string) => `“${name(project)}” is called that already.`,
    kept: "✖️ Nothing changed.",
    undone: "↩️ Put back as it was:",
    renamedBack: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ “${name(ask.to)}” is called “${name(ask.name)}” again.`,
    restored: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 “${name(ask.name)}” is back in the catalog.`,
    mergeStays: (ask: Extract<ProjectAsk, { op: "merge" }>) => `🔀 “${name(ask.name)}” stays merged into “${name(ask.intoName)}”: a merge can't be undone.`,
    renamedSince: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ “${name(ask.to)}” was renamed since, so its name stays as it is.`,
    oldNameTaken: (ask: Extract<ProjectAsk, { op: "rename" }>) => `✏️ “${name(ask.name)}” is another project's name now, so “${name(ask.to)}” stays “${name(ask.to)}”.`,
    notRestored: (ask: Extract<ProjectAsk, { op: "remove" }>) => `🗑 “${name(ask.name)}” can't come back: it was merged or brought back since, or another project took its name.`,
    rest: "The rest didn't go through: try again a bit later.",
    notYours: "Only the one who asked can tap this.",
    expired: "This is over a day old: ask again.",
    doneAlready: "That's done already.",
    undoExpired: "An Undo works for a day only.",
  },
} satisfies Record<Language, unknown>;

/** A line of the preview for each thing asked, as it would be done. */
export function askLine(ask: ProjectAsk, language: Language): string {
  const texts = TEXTS[language];
  return ask.op === "merge" ? texts.merge(ask) : ask.op === "rename" ? texts.rename(ask) : texts.remove(ask);
}

const withinDay = (at: Date | null) => at !== null && at.getTime() > Date.now() - UNDO_HOURS * 3_600_000;

/**
 * Keeps what a request asks and posts its preview, with the buttons only its author's tap works on; `after` is the rest
 * of the reply (what was not done, already escaped). Returns the preview, for the request's record and for the answer.
 */
export async function proposeProjectAsks(
  sql: Sql,
  send: (html: string, keyboard: InlineKeyboard) => Promise<{ message_id: number }>,
  request: { chatId: number; userId: number; tgId: number; msgId: number },
  asks: ProjectAsk[],
  language: Language,
  after = "",
): Promise<{ html: string; messageId: number }> {
  const texts = TEXTS[language];
  const [kept] = await sql<{ id: number }[]>`
    INSERT INTO project_asks (chat_id, user_id, tg_id, msg_id, asks)
    VALUES (${request.chatId}, ${request.userId}, ${request.tgId}, ${request.msgId}, ${sql.json(asks as never)})
    RETURNING id`;
  const html = `${texts.confirm}\n${asks.map((ask) => askLine(ask, language)).join("\n")}${after}`;
  const sent = await send(html, new InlineKeyboard().text(texts.yes, `pa:ok:${kept!.id}`).text(texts.no, `pa:no:${kept!.id}`));
  await sql`UPDATE project_asks SET receipt_msg_id = ${sent.message_id} WHERE id = ${kept!.id}`;
  return { html, messageId: sent.message_id };
}

type Progress = (done: ProjectAsk[], lines: string[]) => Promise<void>;

/**
 * Does what was asked, each thing checked again as things are now: the projects still in the catalog, the member still
 * an author of each (of both, for a merge), a new name still free. Gives what was done and a line for each thing asked,
 * and tells `progress` after each thing done, so a failure halfway loses none of it.
 */
export async function carryOutProjectAsks(
  sql: Sql,
  ask: Pick<StoredAsk, "chat_id" | "user_id" | "asks">,
  language: Language,
  progress: Progress = async () => {},
): Promise<{ done: ProjectAsk[]; lines: string[] }> {
  const texts = TEXTS[language];
  const done: ProjectAsk[] = [];
  const lines: string[] = [];
  const made = async (made: ProjectAsk, line: string) => {
    done.push(made);
    lines.push(line);
    await progress([...done], [...lines]);
  };
  const shown = async (projectId: number) =>
    (await sql<{ id: number; name: string; slug: string }[]>`SELECT id, name, slug FROM projects WHERE id = ${projectId} AND chat_id = ${ask.chat_id} AND NOT hidden`)[0];
  const authors = (projectId: number) => canEditProject(sql, projectId, ask.user_id, false);
  for (const asked of ask.asks) {
    const project = await shown(asked.projectId);
    if (!project) {
      lines.push(texts.gone(asked.name));
      continue;
    }
    if (!(await authors(project.id))) {
      lines.push(texts.notAuthor(project.name));
      continue;
    }
    if (asked.op === "merge") {
      const into = await shown(asked.intoId);
      if (!into) {
        lines.push(texts.gone(asked.intoName));
        continue;
      }
      if (!(await authors(into.id))) {
        lines.push(texts.notAuthor(into.name));
        continue;
      }
      const merged = await mergeProjects(sql, ask.chat_id, into.slug, [project.slug], { source: "user", actorUserId: ask.user_id });
      if (merged === 0) {
        lines.push(texts.gone(project.name));
        continue;
      }
      const merge = { ...asked, name: project.name, intoName: into.name };
      await made(merge, texts.merged(merge));
    } else if (asked.op === "rename") {
      const renamed = await renameProject(sql, { chatId: ask.chat_id, projectId: project.id, name: asked.to, source: "user", actorUserId: ask.user_id });
      if (renamed.outcome === "renamed") {
        const rename = { ...asked, name: project.name, to: renamed.project!.name };
        await made(rename, texts.renamed(rename));
      } else if (renamed.outcome === "exists") lines.push(texts.nameTaken(asked.to));
      else if (renamed.outcome === "unchanged") lines.push(texts.sameName(project.name));
      else lines.push(texts.gone(project.name));
    } else {
      const hiddenAs = await hideProject(sql, project.id, ask.user_id);
      if (hiddenAs === null) {
        lines.push(texts.gone(project.name));
        continue;
      }
      const removal = { ...asked, name: project.name, hiddenAs };
      await made(removal, texts.removed(removal));
    }
  }
  return { done, lines };
}

/**
 * Takes back what was done, newest first, as far as nothing changed it since: a merge stays, and the lines say so.
 * `taken` hears of each thing taken back as it is.
 */
export async function undoProjectAsks(
  sql: Sql,
  ask: Pick<StoredAsk, "chat_id" | "user_id" | "done">,
  language: Language,
  taken: () => void = () => {},
): Promise<{ undone: number; lines: string[] }> {
  const texts = TEXTS[language];
  const lines: string[] = [];
  let undone = 0;
  const back = () => {
    undone += 1;
    taken();
  };
  for (const made of [...(ask.done ?? [])].reverse()) {
    if (made.op === "merge") {
      lines.unshift(texts.mergeStays(made));
      continue;
    }
    if (made.op === "remove") {
      const restored = made.hiddenAs !== undefined && (await restoreProject(sql, ask.chat_id, made.projectId, ask.user_id, made.hiddenAs));
      lines.unshift(restored ? texts.restored(made) : texts.notRestored(made));
      if (restored) back();
      continue;
    }
    const [current] = await sql<{ name: string }[]>`SELECT name FROM projects WHERE id = ${made.projectId} AND chat_id = ${ask.chat_id} AND NOT hidden`;
    if (current?.name !== made.to) {
      lines.unshift(texts.renamedSince(made));
      continue;
    }
    const renamed = await renameProject(sql, { chatId: ask.chat_id, projectId: made.projectId, name: made.name, source: "user", actorUserId: ask.user_id });
    lines.unshift(renamed.outcome === "renamed" ? texts.renamedBack(made) : texts.oldNameTaken(made));
    if (renamed.outcome === "renamed") back();
  }
  return { undone, lines };
}

/** The buttons under a preview and a receipt: only the one who asked can tap them, and a tap does it then. */
export function registerProjectAsks(bot: Bot<BotContext>, deps: { sql: Sql; languageOf: (chatId: number) => Promise<Language>; log?: (line: string) => void }): void {
  const { sql } = deps;
  const log = deps.log ?? ((line: string) => console.log(line));

  bot.callbackQuery(/^pa:(ok|no|undo):(\d+)$/, async (ctx) => {
    const [ask] = await sql<StoredAsk[]>`SELECT * FROM project_asks WHERE id = ${Number(ctx.match[2])}`;
    const message = ctx.callbackQuery.message;
    const language = ask ? await deps.languageOf(ask.chat_id) : "English";
    const texts = TEXTS[language];
    if (!ask || ctx.from.id !== ask.tg_id || message?.chat.id !== ask.chat_id || message.message_id !== ask.receipt_msg_id) {
      return ctx.answerCallbackQuery({ text: texts.notYours });
    }
    const action = ctx.match[1];
    const edit = (html: string, keyboard?: InlineKeyboard) =>
      ctx.editMessageText(html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(keyboard ? { reply_markup: keyboard } : {}) }).catch(() => {});

    if (action === "no") {
      const [taken] = await sql`UPDATE project_asks SET status = 'cancelled', decided_at = now() WHERE id = ${ask.id} AND status = 'proposed' RETURNING id`;
      await ctx.answerCallbackQuery();
      if (taken) await edit(escapeHtml(texts.kept));
      return;
    }
    if (action === "ok") {
      if (!withinDay(ask.created_at)) return ctx.answerCallbackQuery({ text: texts.expired });
      // The tap claims the request first, so a second one finds it taken and does nothing twice.
      const [claimed] = await sql`UPDATE project_asks SET status = 'applied', decided_at = now() WHERE id = ${ask.id} AND status = 'proposed' RETURNING id`;
      if (!claimed) return ctx.answerCallbackQuery({ text: texts.doneAlready });
      const receipt = (done: ProjectAsk[], lines: string[]) =>
        edit(lines.join("\n"), done.some((made) => made.op !== "merge") ? new InlineKeyboard().text(texts.undo, `pa:undo:${ask.id}`) : undefined);
      // What is done is on record as it is done; a failure halfway leaves the preview waiting when nothing was done, and
      // the receipt of what was, with its Undo, otherwise.
      let sofar: { done: ProjectAsk[]; lines: string[] } = { done: [], lines: [] };
      try {
        const { done, lines } = await carryOutProjectAsks(sql, ask, language, async (done, lines) => {
          sofar = { done, lines };
          await sql`UPDATE project_asks SET done = ${sql.json(done as never)} WHERE id = ${ask.id}`;
        });
        await sql`UPDATE project_asks SET done = ${sql.json(done as never)} WHERE id = ${ask.id}`;
        await ctx.answerCallbackQuery().catch(() => {});
        await receipt(done, lines);
        log(`[project-ask] chat ${ask.chat_id}: user ${ask.user_id} confirmed ${done.length} of ${ask.asks.length}: ${done.map((made) => made.op).join(", ") || "nothing could be done"}`);
      } catch (error) {
        if (sofar.done.length === 0) await sql`UPDATE project_asks SET status = 'proposed', decided_at = NULL WHERE id = ${ask.id} AND status = 'applied'`;
        else await receipt(sofar.done, [...sofar.lines, escapeHtml(texts.rest)]);
        throw error;
      }
      return;
    }
    if (!withinDay(ask.decided_at)) return ctx.answerCallbackQuery({ text: texts.undoExpired });
    const [claimed] = await sql`UPDATE project_asks SET status = 'undone' WHERE id = ${ask.id} AND status = 'applied' RETURNING id`;
    if (!claimed) return ctx.answerCallbackQuery({ text: texts.doneAlready });
    // A failure before anything was taken back leaves the Undo as it was.
    let taken = 0;
    try {
      const { undone, lines } = await undoProjectAsks(sql, ask, language, () => void (taken += 1));
      await ctx.answerCallbackQuery().catch(() => {});
      await edit(`${texts.undone}\n${lines.join("\n")}`);
      log(`[project-ask] chat ${ask.chat_id}: user ${ask.user_id} undid ${undone} of what they asked`);
    } catch (error) {
      if (taken === 0) await sql`UPDATE project_asks SET status = 'applied' WHERE id = ${ask.id} AND status = 'undone'`;
      throw error;
    }
  });
}
