-- The tools a bot may use, as a JSON list of tool names (the names in src/bots/tools.ts), or NULL for every tool. NULL is what every bot has
-- until its owner switches a tool off, so a bot made before this column behaves as it did. An empty list '[]' means no tools at all.
-- bot_tools is a separate, older list the toolbox does not read.
ALTER TABLE bots ADD COLUMN tool_scope TEXT;
