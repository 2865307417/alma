# 501: A message to Codex restarted a goal that had been stopped

2026-12-25 · X: @Tomyu_2034 · herdr, Codex

## What happened

"I use Codex's /goal in herdr. After I stopped the goal I keep using the same
session from Alma, and sending a message starts the goal again by itself."

## Cause

Codex (0.180) asks a question when a session with a stopped goal is opened
again: "Resume paused goal?", a small list with "Resume goal" already
selected. It is drawn 0.4 s after the start (1.1 s with its daemon running),
over the input box.

Alma wakes a sleeping Codex to deliver a message: it starts `codex resume`,
waits for the input box, pastes the text and presses Enter. The question had
the keyboard by then. The paste went nowhere and the Enter chose "Resume
goal". So the goal ran again and the message was gone, which the chat could
not tell: Codex was at work, as it would be on the message.

Reproduced with a real Codex, a throwaway home and a fake model server, three
runs: Enter on the question makes the goal active and no request holds the
message; Esc first leaves the goal paused and the message is answered.

## Fix

- Before typing into a Codex, Alma looks for that question on its screen and
  closes it with one Esc, which is Codex's own "leave it paused".
- A Codex Alma has just started on a session whose goal is stopped is watched
  for the question for up to 5 s (1.5 s where Alma can't read the goal, on
  another computer) before the message goes in.
- The same check runs before `agent.prompt` on an older herdr, which types by
  itself.
- Go and Node, as every herdr rule.

A goal the user wants back is still one `/goal resume` away; only a message
never means that.

## Lesson

An agent that is started to receive a message may open with a question of its
own. "The process is up" and "the input box was drawn once" don't say who has
the keyboard: read the screen before a key that confirms something. The Enter
that sends a message is also the Enter that accepts whatever is selected.

## Not covered

The keys were proven against a real Codex and the code against its recorded
screens; the two were not run together through a packaged Alma.
