# 492: The card had no first half

2026-12-25 · Discord: tangcuyu

## What happened

A project of another computer, opened through remote handoff. The reply uses
subagents. One card said "Thinking" and "Running" with no command, and never
went on; the other stayed empty. On the computer that ran the chat everything
was right.

## Cause

A subagent writes a message as a stream of numbered deltas: add part 3, append
to part 3. A client that opens the chat midway gets the deltas from the middle
on, and has to ask for what came before (`GET …/subagents/live`, a snapshot
with the number it stands at). Two faults, one on each side.

**The desktop took a delta it could not place.**

- An empty message accepted its first delta whatever its number, a rule made
  for a server that restarts its count. The number then stood at 42 with
  nothing before it. "Append to part 3" had no part 3, and was dropped.
- The snapshot came after that, at 41, and was skipped: older than 42. On this
  computer the answer takes a millisecond and usually wins. Over a relay it
  takes longer than the gap between two deltas, so it lost nearly always.
- When it did win, it replaced everything, including deltas that had arrived
  while it was on its way. That left a hole, and a hole held back every later
  delta. Nothing asked again: the throttle dropped the asks of the first two
  seconds instead of delaying one.

**The server did not know its own runs.** Go runs most turns, Node still
serves some. The live list came from Go only while Node was asleep. With Node
awake the question went to Node, which knows only the subagents it runs. So it
said that nothing was live, while Go was streaming.

## Fix

- `Accumulator.AwaitBase`: a run first heard of by a delta holds its deltas
  until the snapshot is there. Then it takes those behind the snapshot's
  number. A stream heard from its first delta needs no base.
- The snapshot is used whenever the run waits or has a hole, and deltas that
  arrived meanwhile are added to it.
- While a run is stuck, the client asks every two seconds, and shows the
  stored copy until then. That also covers an older server on the other side.
- A run that has ended stays ended: a snapshot or a stored row that was still
  on its way does not start it again.
- With Node awake, the server puts Go's runs before Node's in one list. A Node
  that does not answer within three seconds does not hold it up.

## What to remember

- "Newest wins" is right between two full copies. A delta is not a copy: a
  message built of deltas without their base has a high number and nothing
  in it.
- A race that is won on one computer is lost through a relay. Tests that join
  a stream midway must hold the snapshot back until more deltas have come.
- A throttle that drops the last ask leaves the screen wrong for good.
- When two processes share the work, a route that lists what runs has to ask
  both.
