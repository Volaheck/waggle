-- The picture a message carries, as Telegram's file id: the bot looks at it only when it takes part in a question
-- (src/core/pictures.ts), and never keeps the picture itself. `image_preview` marks a stand-in: the preview frame of a
-- video or a GIF, the thumbnail of an animated sticker or of an image file too big to look at whole. The id is cleared
-- with the message's text (retention, /forgetme). `media_group_id` ties the photos of one album together.
ALTER TABLE messages
  ADD COLUMN image_file_id  text,
  ADD COLUMN image_preview  boolean NOT NULL DEFAULT false,
  ADD COLUMN media_group_id text;
CREATE INDEX messages_media_group ON messages (chat_id, media_group_id) WHERE media_group_id IS NOT NULL;
