-- A project's stars on GitHub, as of the daily reading (src/core/repos.ts).
ALTER TABLE project_repos ADD COLUMN stars integer;

-- A merge, a new name or the removal of a project its author asked for in the chat (src/bot/project-asks.ts): the bot
-- shows what it would do, and does it only on that author's tap, with the Mini App's own code and checks, under the
-- app's role; the self-edit role (008, 015) still never renames, merges or hides a project. `asks` is what was asked,
-- `done` what was done, with what each changed, for its Undo: a rename and a removal are undone, a merge is not.
CREATE TABLE project_asks (
  id             bigserial PRIMARY KEY,
  chat_id        bigint NOT NULL,
  user_id        integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tg_id          bigint NOT NULL,
  msg_id         bigint NOT NULL,
  asks           jsonb NOT NULL,
  done           jsonb,
  status         text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'applied', 'cancelled', 'undone')),
  receipt_msg_id bigint,
  created_at     timestamptz NOT NULL DEFAULT now(),
  decided_at     timestamptz
);
CREATE INDEX project_asks_chat ON project_asks (chat_id, created_at);
