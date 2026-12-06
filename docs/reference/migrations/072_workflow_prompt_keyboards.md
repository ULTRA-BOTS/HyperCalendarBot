---
migration: 072_workflow_prompt_keyboards
rollback-compatible: yes
data-deletion: no
---

# Migration 072: question keyboards still on screen

`src/database/migrations.ts`, migration `072_workflow_prompt_keyboards`.

## Why

A rule's question (`ask_user` in a version 2 workflow) is sent with a reply keyboard. Telegram keeps a
reply keyboard until a message removes it. Only a closing answer removed it, so a question that expired
(5 min), was refused on resume or ended without an answer left the keyboard stuck under every later
message. The keyboard has to be remembered beyond the 5-minute session and across restarts.

## What it does

```sql
CREATE TABLE workflow_prompt_keyboards (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
INSERT OR IGNORE INTO workflow_prompt_keyboards (chat_id, user_id)
SELECT DISTINCT chat_id, user_id FROM user_action_log WHERE action_type = 'intent_match';
```

A row is written when a question with choices is sent and removed when its closing answer removes the
keyboard. When the user writes and no question waits for them, `IntentMatcherLayer` removes a marked
keyboard with a silent throwaway message that it deletes at once. The backfill marks every chat where a
rule ever answered, so keyboards left before this release are removed on the user's next message.

## Rollback

Additive table, nothing reads it in older code. An older binary ignores it; the table may stay or be
dropped with `DROP TABLE workflow_prompt_keyboards`.
