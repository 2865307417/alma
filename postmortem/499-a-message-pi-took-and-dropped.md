# 499: A message pi took and dropped

2026-12-25 · Discord: 8ugMak1r · herdr, pi

## What happened

"I type in the conversation, send, and look at something else. When I come
back it isn't working and the message isn't in the record either, but the up
arrow brings back what I typed." And: a new pi session opens its terminal, the
text is there, and it was never sent.

## Causes

Three, all reproduced with a real pi and a fake model server.

**pi before 0.78 drops a message it isn't ready for.** It takes the text out
of its input box, puts it in its history (the up arrow) and starts nothing:
while its extensions still load, before a turn it already took runs, and while
it waits to try a failed request again. Alma read the empty input box as
"sent". In the last case it was worse: the failed request started again, so pi
even looked at work on the message.

**A new pi swaps its input box.** Just after its first report pi replaces the
box, and a paste on its way goes with the old one. Alma waited for the
terminal to settle only while the terminal itself was young, not when pi was
started in one that was already there.

**An Enter that didn't land** was pressed again for the agents whose input box
Alma can read. pi's wasn't among them: pi 1.x draws its spinner inside the
line above the box, and the box was not recognized while it worked.

Found on the way: a send that failed put the text back only into an empty box.
With anything typed since, the message was gone, under an error saying "Send it
again".

## Fix

- The first message to a pi just started waits until its input box is there and
  nothing on the screen moves (8 s at most).
- After a send Alma looks for the message's own words in pi's terminal. An old
  pi that shows none of them gets the message once more, after a retry it is
  waiting for has begun. If that doesn't show either, the send fails and says
  so. A pi of unknown version is never sent a message twice: Alma only says it
  didn't go.
- pi 0.78 and later keeps such a message itself, so nothing is checked or sent
  again there. The version is read from what pi prints as it starts.
- Enter is pressed again when pi's box still holds the message.
- On the desktop a message that didn't go returns to the box, above what was
  typed since.

## Checks

Alma's own send code against pi 0.70.2 and 1.11.0, four cases each (just
started, idle, extensions still loading, waiting to try again): every message
is in the conversation exactly once. Before the fix 0.70.2 lost it in the last
two.

Not covered: the older herdr backend gets the repeated Enter only. The phones
still put a failed message back only into an empty box.

## Lessons

- An empty input box says the text left the box, not that anyone has it. Look
  for the message where a message ends up.
- "It started working" is no proof either, when something else could have
  started it.
- Sending again needs proof that the first one is gone. Without it, say so and
  leave the choice to the person.
