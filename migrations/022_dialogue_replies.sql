-- The message a line of an owner's private chat replies to: «ок» under a request says what it agrees to, however many
-- lines came in between (src/worker/business-reminders.ts).
ALTER TABLE business_dialogue ADD COLUMN reply_to_msg_id bigint;
