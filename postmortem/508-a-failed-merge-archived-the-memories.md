# 508: A memory merge that couldn't be written archived the memories anyway

2026-12-25 · Discord: Been · server, memory, data loss

## What happened

At night Memory Sleep asks a model to rewrite a group of related memories as
one or two better ones. When storing the new ones failed, the old ones were
archived all the same. What they said was then in no active memory, and Alma
no longer knew it.

## Causes

The merge wrote each new memory by itself, logged an error and went on. The
archiving after it didn't look at how many had been written. A comment in the
Node code said why: losing one merged record is better than undoing the group.
But what is lost there isn't the merged record, it is the memories it was
written from.

A write fails for good reasons. One is a changed embedding model: the vector
table keeps the size of the first one ("Expected 1536 dimensions but received
4"). It then fails for every group, every night.

## Fix

- All new memories of a group are written in one transaction, after their
  vectors were made. If one can't be, none is, and the old ones stay active.
- The Node twin takes back what it wrote and leaves the group as it was.

Memories archived this way before are in the memory archive for 30 days and can be
restored from there.

## Lessons

- Replace is write, check, then remove. A step that removes needs to know that
  the step before it worked.
- "Partial is better than nothing" has to say what the missing part is.
