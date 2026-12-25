# 509: A swarm kept saying it needs you after it was answered

2026-12-25 · Discord: 8ugMak1r · swarm, server, desktop, iOS, Android

## What happened

The swarm's capsule showed "Needs you" while nobody was waiting for the
person. It stayed until the swarm was done.

## Causes

Each client worked it out for itself, from the board alone: every post naming
`@you` since the person last posted there counted as an open question. But the
person mostly answers somewhere else, in the chat of the coordinator or of the
member that asked. Nothing on the board tells of that, so the mark stayed. A
report that happened to name the person counted too, and so did a question whose
member had long gone on by itself.

Also, a member that had reached its usage limit or was cut off has the state
"blocked", which the clients show as "Needs you". No answer helps there.

## Fix

The server says which posts are still open, `swarm.asks` in the snapshot, and
the clients count those (`OpenAsks`). A post is an open question when it names
the person, is no report, and none of this has happened since:

- the person posted on the board;
- the person wrote to the member or to the coordinator in its chat. The service
  sees a turn begin that it didn't start itself, or one go on after a question,
  and notes what was on the board by then (`noteAnswer`, `Member.Answered`);
- the member went on working, or somebody else wrote to it;
- the member or the swarm ended.

A member at its usage limit or cut off is shown as stopped.

A client newer than its server gets no `asks` and counts as before. A phone
older than its server still counts the posts.

## Lesson

A mark that asks for the person has to go out wherever they can answer. If a
client can only see one of those places, the server should decide.
