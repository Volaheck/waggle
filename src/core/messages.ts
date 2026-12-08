import type { Queryable, Sql } from "./db.js";

export interface IncomingMessage {
  chatId: number;
  msgId: number;
  userId: number | null;
  sentAt: Date;
  text: string;
  replyToMsgId: number | null;
  /** The message answers one the bot itself posted (a card, the top, the chronicle); the bot never sees its own messages. */
  replyToBot?: boolean;
  isForward: boolean;
  forwardSource: string | null;
  mediaType: string | null;
  /** The forum topic the message was posted in. */
  threadId?: number | null;
  /** The picture it carries, as Telegram's file id (src/core/pictures.ts), and whether that only stands in for the thing. */
  image?: { fileId: string; preview: boolean } | null;
  /** The album it is a part of. */
  mediaGroupId?: string | null;
}

export interface StoredMessage {
  chat_id: number;
  msg_id: number;
  user_id: number | null;
  sent_at: Date;
  text: string;
  reply_to_msg_id: number | null;
  reply_to_bot?: boolean;
  is_forward: boolean;
  forward_source: string | null;
  media_type: string | null;
  /** Posted by the bot itself (user_id is NULL). */
  from_bot?: boolean;
}

/** Returns false when the message was stored already (Telegram delivered the update again). */
export async function saveMessage(sql: Sql, message: IncomingMessage): Promise<boolean> {
  const inserted = await sql`
    INSERT INTO messages (chat_id, msg_id, user_id, sent_at, text, reply_to_msg_id, reply_to_bot, is_forward, forward_source, media_type, thread_id,
                          image_file_id, image_preview, media_group_id)
    VALUES (${message.chatId}, ${message.msgId}, ${message.userId}, ${message.sentAt}, ${message.text},
            ${message.replyToMsgId}, ${message.replyToBot ?? false}, ${message.isForward}, ${message.forwardSource}, ${message.mediaType},
            ${message.threadId ?? null}, ${message.image?.fileId ?? null}, ${message.image?.preview ?? false}, ${message.mediaGroupId ?? null})
    ON CONFLICT (chat_id, msg_id) DO NOTHING`;
  if (message.userId !== null) {
    await sql`
      INSERT INTO members (chat_id, user_id, first_seen_at, last_message_at)
      VALUES (${message.chatId}, ${message.userId}, ${message.sentAt}, ${message.sentAt})
      ON CONFLICT (chat_id, user_id) DO UPDATE
      SET last_message_at = greatest(coalesce(members.last_message_at, excluded.last_message_at), excluded.last_message_at),
          first_seen_at = least(coalesce(members.first_seen_at, excluded.first_seen_at), excluded.first_seen_at),
          left_at = NULL`;
  }
  return inserted.count > 0;
}

export interface OutgoingMessage {
  chatId: number;
  msgId: number;
  sentAt: Date;
  text: string;
  replyToMsgId: number | null;
  threadId?: number | null;
  /** A file the bot sent (an answer's code), as members' media is marked. */
  mediaType?: string | null;
}

/**
 * Telegram never sends the bot its own messages, so what it posts in an approved group is stored here, without an
 * author. The chronicler goes through these rows like any others (as context it never takes facts from), and the
 * usual retention clears their texts.
 */
export async function saveBotMessage(sql: Queryable, message: OutgoingMessage): Promise<boolean> {
  const inserted = await sql`
    INSERT INTO messages (chat_id, msg_id, user_id, sent_at, text, reply_to_msg_id, from_bot, thread_id, media_type)
    SELECT ${message.chatId}, ${message.msgId}, NULL, ${message.sentAt}, ${message.text}, ${message.replyToMsgId}, true, ${message.threadId ?? null}, ${message.mediaType ?? null}
    WHERE EXISTS (SELECT 1 FROM chats WHERE id = ${message.chatId} AND status = 'approved')
    ON CONFLICT (chat_id, msg_id) DO NOTHING`;
  return inserted.count > 0;
}

export async function updateBotMessage(sql: Queryable, chatId: number, msgId: number, text: string, editedAt: Date): Promise<void> {
  await sql`UPDATE messages SET text = ${text}, edited_at = ${editedAt} WHERE chat_id = ${chatId} AND msg_id = ${msgId} AND from_bot`;
}

/** An edit may change the picture too (a photo replaced); `image` left out keeps the one stored. */
export async function updateEditedMessage(
  sql: Sql,
  chatId: number,
  msgId: number,
  text: string,
  editedAt: Date,
  image?: { fileId: string; preview: boolean } | null,
  mediaType?: string | null,
): Promise<void> {
  // An edit can swap the photo or the file a message carries; one that leaves them out keeps what there was.
  const keep = image === undefined;
  await sql`
    UPDATE messages SET text = ${text}, edited_at = ${editedAt}, extracted_at = NULL,
      image_file_id = CASE WHEN ${keep} THEN image_file_id ELSE ${image?.fileId ?? null} END,
      image_preview = CASE WHEN ${keep} THEN image_preview ELSE ${image?.preview ?? false} END,
      media_type = CASE WHEN ${mediaType === undefined} THEN media_type ELSE ${mediaType ?? null} END
    WHERE chat_id = ${chatId} AND msg_id = ${msgId}`;
}

/** A stored message's picture, as src/core/pictures.ts reads it. */
export interface StoredImage {
  msg_id: number;
  image_file_id: string;
  image_preview: boolean;
  media_type: string | null;
  user_id: number | null;
  display_name: string | null;
  media_group_id: string | null;
}

/** The pictures of these messages that are still stored, in message order. */
export async function storedImages(sql: Sql, chatId: number, msgIds: number[]): Promise<StoredImage[]> {
  if (msgIds.length === 0) return [];
  return sql<StoredImage[]>`
    SELECT m.msg_id, m.image_file_id, m.image_preview, m.media_type, m.user_id, u.display_name, m.media_group_id
    FROM messages m LEFT JOIN users u ON u.id = m.user_id
    WHERE m.chat_id = ${chatId} AND m.msg_id = ANY(${msgIds}::bigint[]) AND m.image_file_id IS NOT NULL
    ORDER BY m.msg_id`;
}

/** What is kept of a message's picture, and whether its author has left the bot's memory of this chat. */
export interface KeptPicture {
  image_file_id: string | null;
  image_preview: boolean;
  sent_at: Date;
  opted_out: boolean;
}

export async function keptPicture(sql: Sql, chatId: number, msgId: number): Promise<KeptPicture | undefined> {
  const [row] = await sql<KeptPicture[]>`
    SELECT m.image_file_id, m.image_preview, m.sent_at, coalesce(mb.opted_out, false) AS opted_out
    FROM messages m LEFT JOIN members mb ON mb.chat_id = m.chat_id AND mb.user_id = m.user_id
    WHERE m.chat_id = ${chatId} AND m.msg_id = ${msgId}`;
  return row;
}

/** The pictures of an album, in message order: Telegram sends each of its photos as a message of its own. */
export async function albumImages(sql: Sql, chatId: number, mediaGroupId: string, limit: number): Promise<StoredImage[]> {
  return sql<StoredImage[]>`
    SELECT m.msg_id, m.image_file_id, m.image_preview, m.media_type, m.user_id, u.display_name, m.media_group_id
    FROM messages m LEFT JOIN users u ON u.id = m.user_id
    WHERE m.chat_id = ${chatId} AND m.media_group_id = ${mediaGroupId} AND m.image_file_id IS NOT NULL
    ORDER BY m.msg_id LIMIT ${limit}`;
}

/**
 * Message texts are kept no longer than they are needed: a message older than `retentionDays` that the chronicler
 * has processed loses its text, the name of the source it was forwarded from and its picture's file id. The row stays (author, time, ids),
 * so links to the message and activity counts keep working. A message still waiting for the chronicler (a paused
 * chronicler, a used-up budget) keeps its text until it is processed. The log of the bot's interjections loses the
 * copies of its lines at the same age. Returns how many messages were cleared.
 */
export async function clearExpiredTexts(sql: Queryable, retentionDays: number): Promise<number> {
  const cleared = await sql`
    UPDATE messages SET text = '', forward_source = NULL, image_file_id = NULL
    WHERE extracted_at IS NOT NULL AND sent_at < now() - ${`${retentionDays} days`}::interval
      AND (text <> '' OR forward_source IS NOT NULL OR image_file_id IS NOT NULL)`;
  await sql`UPDATE interjections SET text = NULL WHERE text IS NOT NULL AND created_at < now() - ${`${retentionDays} days`}::interval`;
  return cleared.count;
}

export async function messagesAround(sql: Sql, chatId: number, msgIds: number[], radius: number): Promise<StoredMessage[]> {
  if (msgIds.length === 0) return [];
  return sql<StoredMessage[]>`
    SELECT DISTINCT m.chat_id, m.msg_id, m.user_id, m.sent_at, m.text, m.reply_to_msg_id, m.is_forward, m.forward_source, m.media_type
    FROM messages m
    JOIN unnest(${msgIds}::bigint[]) AS hit(id) ON m.msg_id BETWEEN hit.id - ${radius} AND hit.id + ${radius}
    WHERE m.chat_id = ${chatId}
    ORDER BY m.msg_id`;
}
