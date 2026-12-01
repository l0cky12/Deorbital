-- The skills a bot has switched on. A set: one row per enabled skill, by folder name. The skills
-- themselves live on disk in the shared skills folder, so a name here may outlive its folder; a bot
-- simply is not offered a skill that is gone.
CREATE TABLE bot_skills (
  owner_id TEXT NOT NULL REFERENCES users(id),
  bot_id   TEXT NOT NULL,
  skill    TEXT NOT NULL CHECK (length(skill) > 0),
  PRIMARY KEY (bot_id, skill),
  FOREIGN KEY (bot_id, owner_id) REFERENCES bots (id, owner_id) ON DELETE CASCADE
);
