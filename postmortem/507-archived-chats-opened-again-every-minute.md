# 507: Chats archived for room were opened again every minute, then lost

2026-12-25 · Discord: Asty · server, herdr, Windows

## What happened

A Windows computer with about 230 chats, mostly asleep, was restarted for an
update. From then on the log had, once a minute:

```
228 sleeping chats keep a shell each: archived 32 sleeping chats to free their terminals
reopened 32 auto-archived chats, asleep
```

Tabs went from 232 to 141, 123, 117, while Archive stayed empty. In the end
two workspaces and five tabs were left. `/api/herdr/sleeping` still listed 228
chats, all with tabs that no longer existed, and waking one said not_found.
Opening the chats again by hand started the same thing over.

## Causes

**Two rules undid each other.** A sleeping chat keeps a shell, and Windows can
hold only so many, so since 12-21 (and by number since 12-24) the sweep
archives the oldest ones. It archived them with the reason "auto". That was
the word of the old idle sweep, removed on 11-29, and what that one archived
is opened again, asleep, every minute.

**An archived chat stayed on the sleeping list.** Closing a tab by hand takes
it off; archiving didn't. Opening an archived chat again first asks if it is
open already, and a sleeping tab with its session counts. The leftover entry
said yes. So the chat left Archive without a tab: it was in neither place.

**The list never shrank.** Node dropped sleeping chats whose tab had been gone
for five minutes. The Go server had that code and its tests, but nothing set
the hooks that call it. The gone chats still counted against the limit, so the
sweep kept looking for more to archive.

**Coming back had a time limit.** Terminals that ended together are opened
again four every five seconds, and given up after five minutes. 229 of them
need almost that long, and 244 is the most that fit.

## Fix

- Chats archived for room have a reason of their own, "room", and stay
  archived. What was archived as "auto" since 12-21 is read as "room".
- Archiving takes a chat off the sleeping list.
- A chat asleep in a tab that is gone doesn't count as open, nor as a terminal
  held.
- The hooks of the snapshot are set: sleeping chats whose tab has been closed
  for five minutes are dropped, but only for a herdr that answers. With it off,
  none of its tabs is in the snapshot.
- Where sleeping chats are archived for room, one whose tab was already gone
  when Alma started goes to Archive instead of being forgotten. This brings
  back the chats that were lost here. It also shows sleeping chats whose tab
  was closed in herdr itself while Alma was off.
- Lost terminals still waiting for their turn don't run out of time.

## Lessons

- A value kept in a file is a contract with every reader of it. Before writing
  an old value from a new place, search for who reads it.
- A hook that is nil in production and set in its test is a feature that isn't
  there. Test through the assembled runtime, not only the part.
- Two sweeps over the same things need one test that runs both, twice.
