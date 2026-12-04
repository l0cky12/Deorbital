-- Computer use is gone. Drop its six tables, children before the tables they point at (bot_computer and
-- link_sequences point at devices). This deletes paired laptops, typeable secrets and stored screenshots for good.
DROP TABLE computer_secrets;
DROP TABLE computer_screenshots;
DROP TABLE bot_computer;
DROP TABLE link_sequences;
DROP TABLE pairing_codes;
DROP TABLE devices;

-- No tool answers to "computer" any more, so a grant or rule for it names nothing. `approvals.detail`
-- (added in 0020) stays: the approval history still reads it.
DELETE FROM bot_tools WHERE tool = 'computer';
DELETE FROM tool_rules WHERE tool = 'computer';
