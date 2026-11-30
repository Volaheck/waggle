import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { memberAliases } from "../core/aliases.js";
import type { Sql } from "../core/db.js";
import { FACT_KINDS, getFact, ownFacts, proposeFact, rejectFact, setFactHidden, visibleFacts } from "../core/facts.js";
import { addUserProject, canEditProject, getProjectBySlug, hideProject, listProjects, mergeProjects, PROJECT_STATUSES, projectsOfUser, renameProject, setVote, statusDates, updateProject } from "../core/projects.js";
import { commitUrl, repoHint, repoSnapshots, type RepoSnapshot } from "../core/repos.js";
import { topChronicle, topLimitFor } from "../core/chronicle.js";
import { addMemo, canNoteProject, deleteMemo, MAX_MEMO_CHARS, memosOf, ownMemos, projectMemos } from "../core/memos.js";
import { cleanText, memoProblem, othersOf } from "../core/own-card.js";
import { CHOSEN_SOURCES, memberClock, seedDeviceZone, setChosenZone, zoneName, type ChosenSource } from "../core/zones.js";
import { messageLink, safeHttpUrl, truncate } from "../core/text.js";
import { approvedChats, chatsOfUser, setCurrentChat, type Chat } from "../core/chats.js";
import { ensureMember, getPerson, peopleOfChat, resolveUser, setOptOut, setTagline, type Person, type User } from "../core/users.js";
import { avatarPath, isAvatarSignature, type AvatarCache } from "./avatars.js";
import { validateInitData } from "./init-data.js";

/** What the bot read of a project's GitHub repository, as the project's page shows it: never more than the API gave. */
function repoView(repo: RepoSnapshot) {
  const { full_name: fullName } = repo;
  if (!fullName) return { full_name: null, checked_at: repo.checked_at };
  return {
    full_name: fullName,
    url: `https://github.com/${fullName}`,
    archived: repo.archived,
    stars: repo.stars,
    pushed_at: repo.pushed_at,
    committed_at: repo.committed_at,
    release: repo.release,
    commits: repo.commits.map((commit) => ({ ...commit, url: commitUrl(fullName, commit.sha) })),
    checked_at: repo.checked_at,
  };
}

export interface ApiDeps {
  sql: Sql;
  botToken: string;
  adminTgIds: number[];
  /** Asks Telegram whether the account is in the chat (cached by the caller). */
  isMember: (chatId: number, tgUserId: number) => Promise<boolean>;
  /** Hears about an account that appears in a chat for the first time here (a silent member opening the app). */
  onJoined?: (chatId: number, user: User) => void;
  webDistDir: string;
  /** Local development: a request carrying this secret acts as `devLoginAs` without Telegram. */
  devLogin?: { token: string; loginAs: string };
  /** Members' Telegram profile photos; without it every avatar falls back to the initial. */
  avatars?: AvatarCache;
  /** The chat's zone, every clock's fallback (DISPLAY_TIMEZONE); UTC when not given. */
  chatZone?: string;
}

type Env = { Variables: { user: User; chatId: number; person: Person } };

/** Accepts «c100123» (as in links and start params) or a plain chat id. */
export function parseChatParam(raw: string | undefined | null): number | null {
  if (!raw) return null;
  const encoded = /^c(\d+)$/.exec(raw);
  if (encoded) return -Number(encoded[1]);
  return /^-?\d+$/.test(raw) ? Number(raw) : null;
}

const ManualFactSchema = z.object({
  kind: z.enum(FACT_KINDS),
  value: z.string().trim().min(1).max(160),
});

/** An http(s) link, stored in the one safe form safeHttpUrl gives; an empty string clears the field. */
const LinkSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => value === "" || safeHttpUrl(value) !== null, "must be an http(s) link")
  .transform((value) => (value === "" ? null : safeHttpUrl(value)));

/** Each field: absent leaves it alone, null (or an empty string) clears it. */
const ProjectPatchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  tagline: z.string().trim().max(200).nullable().optional(),
  status: z.enum(PROJECT_STATUSES).optional(),
  stack: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  repo: LinkSchema.nullable().optional(),
  site: LinkSchema.nullable().optional(),
});

const ProjectCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  tagline: z.string().trim().max(200).nullable().optional(),
  status: z.enum(PROJECT_STATUSES).optional(),
  repo: LinkSchema.nullable().optional(),
  site: LinkSchema.nullable().optional(),
  stack: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

function publicUser(user: Person) {
  return {
    id: user.id,
    display_name: user.display_name,
    username: user.username,
    tagline: user.opted_out ? null : user.tagline,
    opted_out: user.opted_out,
    last_message_at: user.last_message_at,
    first_seen_at: user.first_seen_at,
  };
}

export function createApi(deps: ApiDeps): Hono<Env> {
  const { sql } = deps;
  const chatZone = deps.chatZone ?? "UTC";
  const app = new Hono<Env>();
  // Owners are exactly the configured list; a stored is_admin flag grants nothing.
  const isOwner = (user: User) => user.tg_id !== null && deps.adminTgIds.includes(user.tg_id);

  app.get("/healthz", async (c) => {
    await sql`SELECT 1`;
    return c.json({ ok: true });
  });

  // Signed, so <img> can load it without initData while nobody can walk user ids.
  app.get("/avatars/:userId", async (c) => {
    const userId = Number(c.req.param("userId"));
    if (!Number.isSafeInteger(userId) || !isAvatarSignature(deps.botToken, userId, c.req.query("s"))) return c.body(null, 403);
    const missing = () => c.body(null, 404, { "cache-control": "public, max-age=3600" });
    if (!deps.avatars) return missing();
    const [user] = await sql<{ tg_id: number | null }[]>`SELECT tg_id FROM users WHERE id = ${userId}`;
    if (!user?.tg_id) return missing();
    const avatar = await deps.avatars.get(user.tg_id);
    if (!avatar) return missing();
    return c.body(avatar.bytes, 200, { "content-type": avatar.type, "cache-control": "public, max-age=86400" });
  });

  const avatarUrl = (userId: number) => avatarPath(deps.botToken, userId);
  const personPayload = (person: Person) => ({ ...publicUser(person), avatar_url: avatarUrl(person.id) });
  const withAuthorAvatars = <T extends { authors: { id: number }[] }>(project: T) => ({
    ...project,
    authors: project.authors.map((author) => ({ ...author, avatar_url: avatarUrl(author.id) })),
  });

  const api = new Hono<Env>();

  api.use("*", async (c, next) => {
    const devToken = c.req.header("x-dev-login");
    if (deps.devLogin && devToken) {
      const expected = Buffer.from(deps.devLogin.token);
      const given = Buffer.from(devToken);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return c.json({ error: "unauthorized" }, 401);
      const loginAs = deps.devLogin.loginAs.replace(/^@/, "");
      const [devUser] = await sql<User[]>`
        SELECT u.* FROM users u
        WHERE EXISTS (SELECT 1 FROM members m JOIN chats ch ON ch.id = m.chat_id WHERE m.user_id = u.id AND ch.status = 'approved')
        ORDER BY (${loginAs} <> '' AND (lower(u.username) = lower(${loginAs}) OR lower(u.display_name) = lower(${loginAs}))) IS TRUE DESC, u.is_admin DESC, u.id
        LIMIT 1`;
      if (!devUser) return c.json({ error: "no_chats" }, 403);
      c.set("user", devUser);
      return next();
    }
    const header = c.req.header("authorization") ?? "";
    const raw = header.startsWith("tma ") ? header.slice(4) : "";
    const data = raw ? validateInitData(raw, deps.botToken) : null;
    if (!data) return c.json({ error: "unauthorized" }, 401);
    c.set("user", await resolveUser(sql, data.user, deps.adminTgIds));
    await next();
  });

  /** Approved chats of the person; silent members (never wrote) are confirmed with Telegram. */
  const chatsFor = async (c: Context<Env>): Promise<Chat[]> => {
    const user = c.get("user");
    const chats = await chatsOfUser(sql, user.id);
    if (chats.length > 0 || user.tg_id === null) return chats;
    for (const chat of await approvedChats(sql)) {
      if ((await deps.isMember(chat.id, user.tg_id)) && (await ensureMember(sql, chat.id, user.id))) deps.onJoined?.(chat.id, user);
    }
    return chatsOfUser(sql, user.id);
  };

  api.get("/chats", async (c) => {
    const user = c.get("user");
    const chats = await chatsFor(c);
    const current = chats.find((chat) => chat.id === user.current_chat_id) ?? (chats.length === 1 ? chats[0] : undefined);
    return c.json({ chats: chats.map((chat) => ({ id: chat.id, key: `c${Math.abs(chat.id)}`, title: chat.title })), current: current ? `c${Math.abs(current.id)}` : null });
  });

  // Everything below is about one chat: x-chat-id header, else the chat picked last.
  api.use("*", async (c, next) => {
    if (c.req.path.endsWith("/api/chats")) return next();
    const user = c.get("user");
    const chats = await chatsFor(c);
    const wanted = parseChatParam(c.req.header("x-chat-id"));
    const chat = wanted !== null ? chats.find((candidate) => candidate.id === wanted) : (chats.find((candidate) => candidate.id === user.current_chat_id) ?? (chats.length === 1 ? chats[0] : undefined));
    if (!chat) {
      const notMember = chats.length === 0 || wanted !== null;
      return c.json({ error: notMember ? "not_a_member" : "choose_chat" }, notMember ? 403 : 409);
    }
    // A live member check: someone who left keeps no access even if the leave update was missed.
    if (user.tg_id !== null && !(deps.devLogin && c.req.header("x-dev-login")) && !(await deps.isMember(chat.id, user.tg_id))) return c.json({ error: "not_a_member" }, 403);
    const person = await getPerson(sql, chat.id, user.id);
    if (!person) return c.json({ error: "not_a_member" }, 403);
    if (user.current_chat_id !== chat.id) await setCurrentChat(sql, user.id, chat.id);
    c.set("chatId", chat.id);
    c.set("person", person);
    await next();
  });

  /** Null for messages without a t.me address (see messageLink). */
  const linkFor = (c: Context<Env>, msgId: number) => messageLink(c.get("chatId"), msgId);
  /** Projects are addressed by id; make sure one from another chat, or a deleted one, is never touched. */
  const projectInChat = async (c: Context<Env>, projectId: number) => {
    const [row] = await sql<{ id: number }[]>`SELECT id FROM projects WHERE id = ${projectId} AND chat_id = ${c.get("chatId")} AND NOT hidden`;
    return Boolean(row);
  };

  const withSources =
    (c: Context<Env>) =>
    <T extends { source_msg_ids: number[] }>(item: T) => ({
      ...item,
      sources: item.source_msg_ids.slice(0, 3).flatMap((id) => {
        const url = linkFor(c, id);
        return url ? [{ id, url }] : [];
      }),
    });

  /**
   * The zone on the member's card, if any, and the clock they go by: that zone, the place on their card, or the chat's.
   * None for someone who opted out: their device's own clock shows their times.
   */
  const timeZoneOf = async (c: Context<Env>) => {
    const chatId = c.get("chatId");
    const userId = c.get("user").id;
    const [member] = await sql<{ opted_out: boolean }[]>`SELECT opted_out FROM members WHERE chat_id = ${chatId} AND user_id = ${userId}`;
    if (!member || member.opted_out) return null;
    const [[chosen], clock] = await Promise.all([
      sql<{ time_zone: string | null; time_zone_source: ChosenSource | null; time_zone_set_at: Date | null }[]>`
        SELECT time_zone, time_zone_source, time_zone_set_at FROM members WHERE chat_id = ${chatId} AND user_id = ${userId}`,
      memberClock(sql, chatId, userId, chatZone),
    ]);
    return {
      chosen: chosen?.time_zone ?? null,
      source: chosen?.time_zone_source ?? null,
      set_at: chosen?.time_zone_set_at ?? null,
      zone: clock.zone,
      from: clock.source,
      place: clock.place,
      unclear: clock.unclear,
      choices: clock.choices,
      chat_zone: chatZone,
    };
  };

  api.get("/me", async (c) => {
    const user = c.get("user");
    const person = c.get("person");
    const chatId = c.get("chatId");
    const [facts, projects, memos, timeZone] = await Promise.all([ownFacts(sql, chatId, user.id), projectsOfUser(sql, chatId, user.id), ownMemos(sql, chatId, user.id), timeZoneOf(c)]);
    return c.json({
      user: { ...personPayload(person), tagline: person.tagline, tagline_manual: person.tagline_manual, is_admin: isOwner(user) },
      facts: facts.map(withSources(c)),
      projects,
      memos,
      time_zone: timeZone,
    });
  });

  api.get("/me/time-zone", async (c) => c.json({ time_zone: await timeZoneOf(c) }));

  // A zone the member picks (or clears with null); `source` and `set_at` put back exactly what an Undo restores.
  api.put("/me/time-zone", async (c) => {
    const user = c.get("user");
    const body = z
      .object({ zone: z.string().trim().max(64).nullable(), source: z.enum(CHOSEN_SOURCES).nullable().optional(), set_at: z.string().datetime({ offset: true }).nullable().optional() })
      .safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    if (c.get("person").opted_out) return c.json({ error: "opted_out" }, 409);
    const zone = body.data.zone === null ? null : zoneName(body.data.zone);
    if (body.data.zone !== null && zone === null) return c.json({ error: "bad_zone" }, 422);
    const setAt = body.data.set_at === undefined ? undefined : body.data.set_at === null ? null : new Date(body.data.set_at);
    const before = await setChosenZone(sql, c.get("chatId"), user.id, { zone, source: body.data.source ?? "app", set_at: setAt }, user.id);
    return c.json({ before, time_zone: await timeZoneOf(c) });
  });

  // The device's zone, on the first visit of a member with no zone on their card; a zone this server does not know is no error.
  api.post("/me/time-zone/device", async (c) => {
    const body = z.object({ zone: z.string().trim().max(64) }).safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const zone = zoneName(body.data.zone);
    const seeded = zone !== null && !c.get("person").opted_out && (await seedDeviceZone(sql, c.get("chatId"), c.get("user").id, zone));
    return c.json({ seeded, time_zone: await timeZoneOf(c) });
  });

  api.patch("/me", async (c) => {
    const user = c.get("user");
    const body = z.object({ tagline: z.string().trim().max(90).nullable().optional(), opted_out: z.boolean().optional() }).safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const person = c.get("person");
    const chatId = c.get("chatId");
    if (body.data.opted_out !== undefined && body.data.opted_out !== person.opted_out) await setOptOut(sql, user.id, body.data.opted_out, chatId);
    if (body.data.tagline !== undefined) await setTagline(sql, chatId, user.id, body.data.tagline || null, user.id);
    return c.json({ ok: true });
  });

  api.post("/me/facts", async (c) => {
    const user = c.get("user");
    const body = ManualFactSchema.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    if (c.get("person").opted_out) return c.json({ error: "opted_out" }, 409);
    const result = await proposeFact(sql, { chatId: c.get("chatId"), userId: user.id, kind: body.data.kind, value: body.data.value, confidence: 1, sourceMsgIds: [], source: "user", actorUserId: user.id });
    return c.json({ result });
  });

  const factAction = (action: "reject" | "hide" | "restore") => async (c: Context<Env>) => {
    const user = c.get("user");
    const fact = await getFact(sql, Number(c.req.param("id")));
    if (!fact || fact.chat_id !== c.get("chatId")) return c.json({ error: "not_found" }, 404);
    if (fact.user_id !== user.id && !isOwner(user)) return c.json({ error: "forbidden" }, 403);
    const source = fact.user_id === user.id ? "user" : "admin";
    const ok = action === "reject" ? await rejectFact(sql, fact.id, user.id, source) : await setFactHidden(sql, fact.id, action === "hide", user.id, source);
    return c.json({ ok });
  };
  api.post("/facts/:id/reject", factAction("reject"));
  api.post("/facts/:id/hide", factAction("hide"));
  api.post("/facts/:id/restore", factAction("restore"));

  // Notes are written by their author only, about themselves or about a project of theirs; an owner may take one down.
  api.post("/memos", async (c) => {
    const user = c.get("user");
    const chatId = c.get("chatId");
    const body = z.object({ text: z.string().max(MAX_MEMO_CHARS * 2), project_id: z.number().int().positive().nullable().optional() }).safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    if (c.get("person").opted_out) return c.json({ error: "opted_out" }, 409);
    const projectId = body.data.project_id ?? null;
    if (projectId !== null && !(await canNoteProject(sql, chatId, projectId, user.id))) return c.json({ error: "forbidden" }, 403);
    const text = cleanText(body.data.text);
    const problem = memoProblem(text, await othersOf(sql, chatId, user.id));
    if (problem) return c.json({ error: problem }, 422);
    const memo = await addMemo(sql, { chatId, userId: user.id, projectId, text });
    return memo ? c.json({ memo }) : c.json({ error: "too_many" }, 409);
  });

  api.delete("/memos/:id", async (c) => {
    const user = c.get("user");
    const ok = await deleteMemo(sql, { chatId: c.get("chatId"), memoId: Number(c.req.param("id")), actorUserId: user.id, asOwner: isOwner(user) });
    return ok ? c.json({ ok }) : c.json({ error: "not_found" }, 404);
  });

  api.get("/people", async (c) => {
    const chatId = c.get("chatId");
    const [people, extras] = await Promise.all([
      peopleOfChat(sql, chatId),
      sql<{ user_id: number; top_facts: string[] | null; project_count: number }[]>`
        SELECT m.user_id,
               (SELECT array_agg(value ORDER BY confidence DESC) FROM (
                  SELECT f.value, f.confidence FROM facts f
                  WHERE f.chat_id = ${chatId} AND f.user_id = m.user_id AND f.kind IN ('role', 'stack', 'expertise')
                    AND (f.status = 'manual' OR (f.status = 'auto' AND f.confidence >= 0.6))
                  ORDER BY f.status = 'manual' DESC, f.confidence DESC LIMIT 4) t) AS top_facts,
               (SELECT count(*)::int FROM project_members pm JOIN projects p ON p.id = pm.project_id
                WHERE pm.user_id = m.user_id AND p.chat_id = ${chatId} AND NOT p.hidden) AS project_count
        FROM members m WHERE m.chat_id = ${chatId} AND m.left_at IS NULL`,
    ]);
    const extraOf = new Map(extras.map((row) => [row.user_id, row]));
    return c.json({
      people: people.map((person) => ({
        ...personPayload(person),
        linked: person.tg_id !== null,
        top_facts: person.opted_out ? [] : extraOf.get(person.id)?.top_facts ?? [],
        project_count: extraOf.get(person.id)?.project_count ?? 0,
      })),
    });
  });

  api.get("/people/:id", async (c) => {
    const chatId = c.get("chatId");
    const person = await getPerson(sql, chatId, Number(c.req.param("id")));
    if (!person) return c.json({ error: "not_found" }, 404);
    const [facts, projects, stats, aliases, memos] = await Promise.all([
      person.opted_out ? Promise.resolve([]) : visibleFacts(sql, chatId, person.id),
      projectsOfUser(sql, chatId, person.id),
      sql<{ messages_30d: number }[]>`
        SELECT count(*)::int AS messages_30d FROM messages
        WHERE chat_id = ${chatId} AND user_id = ${person.id} AND sent_at > now() - interval '30 days'`,
      person.opted_out ? Promise.resolve([]) : memberAliases(sql, chatId, person.id),
      person.opted_out ? Promise.resolve([]) : memosOf(sql, chatId, [person.id]),
    ]);
    const viewer = c.get("user");
    return c.json({
      person: personPayload(person),
      facts: facts.map(withSources(c)),
      aliases,
      projects,
      memos,
      messages_30d: stats[0]?.messages_30d ?? 0,
      is_me: viewer.id === person.id,
      can_edit: viewer.id === person.id || isOwner(viewer),
    });
  });

  api.get("/projects", async (c) => {
    const sort = c.req.query("sort");
    const projects = await listProjects(sql, c.get("chatId"), {
      sort: sort === "new" || sort === "alive" ? sort : "top",
      viewerUserId: c.get("user").id,
    });
    return c.json({ projects: projects.map(withAuthorAvatars) });
  });

  api.get("/projects/:slug", async (c) => {
    const user = c.get("user");
    const chatId = c.get("chatId");
    const project = await getProjectBySlug(sql, chatId, c.req.param("slug"), user.id);
    if (!project) return c.json({ error: "not_found" }, 404);
    // Only messages the chronicler linked to this project by meaning — never a plain word match. Texts cleared
    // after the retention period have nothing left to quote.
    const discussions = await sql<{ msg_id: number; sent_at: Date; text: string; display_name: string | null }[]>`
      SELECT m.msg_id, m.sent_at, m.text, u.display_name
      FROM messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.chat_id = ${chatId} AND btrim(m.text) <> ''
        AND (m.msg_id = ANY(${project.source_msg_ids})
             OR m.msg_id IN (SELECT unnest(source_msg_ids) FROM project_signals WHERE project_id = ${project.id} AND NOT hidden))
      ORDER BY m.sent_at DESC
      LIMIT 6`;
    // Only this chat's own topics, even if a topic of another chat was ever linked to this project.
    const history = await sql<{ id: number; title: string; summary: string; kind: string; importance: number; period_to: Date; msg_ids: number[] }[]>`
      SELECT id, title, summary, kind, importance, period_to, msg_ids FROM chronicle
      WHERE project_id = ${project.id} AND chat_id = ${chatId}
      ORDER BY period_to DESC
      LIMIT 10`;
    const [memos, canNote, repos, statusSince] = await Promise.all([
      projectMemos(sql, [project.id]),
      canNoteProject(sql, chatId, project.id, user.id),
      repoSnapshots(sql, [project.id]),
      statusDates(sql, [project.id]),
    ]);
    const repo = repos.get(project.id);
    return c.json({
      project: withAuthorAvatars(project),
      repo: repo ? repoView(repo) : null,
      repo_hint: repo ? repoHint(project.status, statusSince.get(project.id), repo) : null,
      can_edit: await canEditProject(sql, project.id, user.id, isOwner(user)),
      memos,
      can_note: canNote,
      can_moderate: isOwner(user),
      first_seen_url: project.first_seen_msg_id ? linkFor(c, project.first_seen_msg_id) : null,
      discussions: discussions.flatMap((row) => {
        const url = linkFor(c, row.msg_id);
        return url ? [{ ...row, text: truncate(row.text, 220), url }] : [];
      }),
      history: history.map((entry) => ({ ...entry, url: entry.msg_ids[0] ? linkFor(c, entry.msg_ids[0]) : null })),
    });
  });

  /** Adds a project; a name, slug or link that belongs to someone else's project is refused (409), never merged into it. */
  api.post("/projects", async (c) => {
    const user = c.get("user");
    const body = ProjectCreateSchema.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const result = await addUserProject(sql, {
      chatId: c.get("chatId"),
      name: body.data.name,
      tagline: body.data.tagline,
      status: body.data.status,
      stack: body.data.stack,
      links: { repo: body.data.repo, site: body.data.site },
      actorUserId: user.id,
    });
    if (result.outcome === "exists") return c.json({ error: "exists", slug: result.project.slug }, 409);
    return c.json({ slug: result.project.slug, outcome: result.outcome });
  });

  api.patch("/projects/:id", async (c) => {
    const user = c.get("user");
    const projectId = Number(c.req.param("id"));
    if (!(await projectInChat(c, projectId))) return c.json({ error: "not_found" }, 404);
    if (!(await canEditProject(sql, projectId, user.id, isOwner(user)))) return c.json({ error: "forbidden" }, 403);
    const body = ProjectPatchSchema.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const { repo, site, name, ...fields } = body.data;
    const source = (await canEditProject(sql, projectId, user.id, false)) ? "user" : "admin";
    let renamed = false;
    if (name !== undefined) {
      const rename = await renameProject(sql, { chatId: c.get("chatId"), projectId, name, source, actorUserId: user.id });
      if (rename.outcome === "not_found") return c.json({ error: "not_found" }, 404);
      if (rename.outcome === "exists") return c.json({ error: "name_taken", slug: rename.clash }, 409);
      renamed = rename.outcome === "renamed";
    }
    const links = repo !== undefined || site !== undefined ? { repo, site } : undefined;
    const result = await updateProject(sql, { chatId: c.get("chatId"), projectId, ...fields, links, source, actorUserId: user.id });
    if (!result) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true, changed: result.changed || renamed, slug: result.project.slug });
  });

  // "This is a duplicate of …": an owner, or someone who authors both projects, folds this one into the other.
  api.post("/projects/:id/merge", async (c) => {
    const user = c.get("user");
    const chatId = c.get("chatId");
    const body = z.object({ into: z.string().trim().min(1).max(120) }).safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const [from] = await sql<{ id: number; slug: string }[]>`SELECT id, slug FROM projects WHERE id = ${Number(c.req.param("id"))} AND chat_id = ${chatId} AND NOT hidden`;
    const [into] = await sql<{ id: number; slug: string }[]>`SELECT id, slug FROM projects WHERE slug = ${body.data.into} AND chat_id = ${chatId} AND NOT hidden`;
    if (!from || !into) return c.json({ error: "not_found" }, 404);
    if (from.id === into.id) return c.json({ error: "same_project" }, 400);
    const authorOfBoth = (await canEditProject(sql, from.id, user.id, false)) && (await canEditProject(sql, into.id, user.id, false));
    if (!authorOfBoth && !isOwner(user)) return c.json({ error: "forbidden" }, 403);
    // The member's own merge, or a bot owner's of someone else's projects: the history says whose it was.
    await mergeProjects(sql, chatId, into.slug, [from.slug], { source: authorOfBoth ? "user" : "admin", actorUserId: user.id });
    return c.json({ ok: true, slug: into.slug });
  });

  api.delete("/projects/:id", async (c) => {
    const user = c.get("user");
    const projectId = Number(c.req.param("id"));
    if (!(await projectInChat(c, projectId))) return c.json({ error: "not_found" }, 404);
    if (!(await canEditProject(sql, projectId, user.id, isOwner(user)))) return c.json({ error: "forbidden" }, 403);
    await hideProject(sql, projectId, user.id);
    return c.json({ ok: true });
  });

  api.post("/projects/:id/vote", async (c) => {
    const body = z.object({ voted: z.boolean() }).safeParse(await c.req.json());
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const projectId = Number(c.req.param("id"));
    if (!(await projectInChat(c, projectId))) return c.json({ error: "not_found" }, 404);
    const result = await setVote(sql, projectId, c.get("user").id, body.data.voted);
    return result === "ok" ? c.json({ ok: true }) : c.json({ error: result }, 409);
  });

  api.get("/chronicle", async (c) => {
    const days = Math.min(Math.max(Number(c.req.query("days") ?? 7), 1), 60);
    const entries = await topChronicle(sql, c.get("chatId"), new Date(Date.now() - days * 86_400_000), topLimitFor(days));
    return c.json({ entries: entries.map((entry) => ({ ...entry, url: entry.msg_ids[0] ? linkFor(c, entry.msg_ids[0]) : null })) });
  });

  app.route("/api", api);

  const distRoot = path.resolve(deps.webDistDir);
  app.use("/app/*", serveStatic({ root: path.relative(process.cwd(), distRoot), rewriteRequestPath: (requestPath) => requestPath.replace(/^\/app/, "") }));
  const toApp = (requestUrl: string) => `/app/${new URL(requestUrl).search}`;
  app.get("/", (c) => c.redirect(toApp(c.req.url)));
  app.get("/app", (c) => c.redirect(toApp(c.req.url)));
  app.get("/app/*", async (c) => {
    try {
      return c.html(await readFile(path.join(distRoot, "index.html"), "utf8"));
    } catch {
      return c.text("The Mini App isn't built yet: npm run build:web", 503);
    }
  });

  return app;
}
