# 500: A bot called by a teammate stayed silent

2026-12-25 · Discord: 老李 · bot rooms

## What happened

"Sometimes a bot @s another bot and that one doesn't wake up."

## Cause

Every message in a room wakes every member, and a member then asks whether to
think at all. A message from the owner always passes. One from a teammate went
to the small model, "@name" or not, and that call could be lost three ways:

- the small model took it for chatter between bots and said no;
- no small model was set and the bot's own model gave no verdict, which counts
  as no;
- the owner had been away for ten minutes and there were more posts than
  members who had posted: nobody was asked, everyone stayed quiet.

The room's log named the reason, the room itself showed nothing.

## Fix

A teammate's "@name" wakes the one it names, without asking. The bot is told
who called it, and that a thanks or a wrap-up needs no reply. Two bots calling
each other still stop at the room's cap of 20 bot messages since the owner's
last word. "@all" from a bot goes to the small model as before.

## Lesson

A gate against noise must let through what is addressed to someone. The name
is in the text; a model's guess about it can only be worse.
