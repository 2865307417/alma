# 512: A model that was still reading looked dead

2026-12-25 · X: @ho_bevan · desktop chat

## What happened

After a message was sent, the chat showed "Thinking..." and nothing else until
the first word came. With a model on the person's own computer that can take
minutes, because the model first reads the whole prompt. The line looked the
same after five seconds and after five minutes, so nobody could tell a slow
model from a stuck one.

## Causes

- The line had one text and no clock.
- Ollama's API reports nothing while the prompt is read, so there is no real
  progress to show.
- A clock would have had no start. The window keeps when a turn began
  (`ux50Since`), and set it when the server's echo turned the chat to
  "generating". A message sent from the same window marks the chat generating at
  once, before the echo, so the echo found nothing to begin and the start was
  never kept. The sidebar's hover card left out "Working for …" for the same
  reason.

## Fix

- After ten quiet seconds the line goes on: "Thinking...  24s · ~21.8K tokens of
  context", and counts each second. It goes away with the first word.
- The size is asked for once per turn at that moment. The one kept before is from
  before the message, and a new chat has none until its first turn is over.
- A send from this window keeps its start, and a send that never left takes it
  back.

## Lesson

A state that is set early, for speed, has to set everything that the late path
would have set with it.

## Not covered

- It is no progress bar. The size is an estimate of what the model has to read,
  not how much it has read.
- The phones still show only the plain line.
