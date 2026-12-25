# 506: One huge message ended the server every few minutes

2026-12-25 · Discord: 陈硕_Kaige · server, database

## What happened

"Reconnecting", "socket not connected", 127.0.0.1:23001 refused, running tasks
cut off. The log had `panic: sqlite3: out of memory` right before each exit
(status 2), with the chat archiver on the stack. Alma started the server again
30 seconds later and it ended again about two minutes after that, for as long
as the app was open. Memory pressure was green and the disk had room.

## Causes

**SQLite here runs inside a fixed amount of memory.** The Go driver is SQLite
compiled to Wasm, and one connection may grow to 256 MB, however much the
computer has.

**One message can need all of it.** The archiver writes each changed chat to a
text file and lets SQLite take the text out of the messages' JSON, sorted by
time. SQLite then holds the message several times: the row, the sorter's copy,
the parsed JSON, the parts. Measured with one message in a chat:

| message | archive query |
| --- | --- |
| 16, 24, 32 MB | fine, 30–57 ms |
| 48, 64, 96 MB | out of memory |

Thousands of ordinary messages were never a problem: 3000 of 200 KB took under
a second.

**The driver panics on it.** Any other SQLite error comes back as an error;
running out of memory is a Go panic. In the archiver's own goroutine nothing
catches that, so the whole server ends.

**And it came back every time.** The archiver starts two minutes after the
server and remembers how far it got only after a whole pass. The pass never
ended, so each start met the same chat again.

The list of a chat's turns asked SQLite in the same way and had the same limit.

## Fix

- Running out of memory is an error of that one statement
  (`store.ErrOutOfMemory`). Its connection is dropped, since only closing it
  gives the memory back; the next statement gets a fresh one. Other panics are
  not touched.
- A connection may grow to 512 MB. It is taken only when a query needs it.
- The archiver and the list of turns no longer hand SQLite a message over
  8 MB (`store.BigMessage`): the query only names its row, and Go reads that
  one alone and takes the text out itself.

Nothing in the chats was lost: the archive is a text copy next to them.

## Checks

A chat with a 60 MB tool output is archived with its text, a chat with such a
message lists its turns, and a statement that runs out of memory gives an error
and leaves a database that works. The archive test on the code before this
change ends the test process with the panic from the report.

## Lessons

- A library that panics where others return an error needs that turned into an
  error at the one place all calls go through, not at each caller.
- A background pass that saves its place only at the end meets its worst item
  again on every start. What it does with that item decides whether the app
  runs at all.
- `json_valid(x) AND json_extract(x, …)` checks both sides when it is a value
  and not a condition: a broken row still fails. Nest it in a `CASE WHEN`.
