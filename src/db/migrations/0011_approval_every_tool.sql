-- 1 when the run asked a person before every tool (a woken run, a handoff helper), so a saved `allow` rule
-- would not have spared this request. The approval card reads it to decide whether to offer Always allow.
ALTER TABLE approvals ADD COLUMN approve_every_tool INTEGER NOT NULL DEFAULT 0 CHECK (approve_every_tool IN (0, 1));
