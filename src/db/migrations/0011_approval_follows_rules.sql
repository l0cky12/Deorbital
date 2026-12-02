-- 1 when the run that asked follows the bot's tool rules, so a saved `allow` rule would stop the next ask.
-- 0 for runs that ask before every tool (a woken run, a handoff helper) and for requests saved before this
-- column existed. Only a 1 lets the approval card offer Always allow.
ALTER TABLE approvals ADD COLUMN follows_rules INTEGER NOT NULL DEFAULT 0 CHECK (follows_rules IN (0, 1));
