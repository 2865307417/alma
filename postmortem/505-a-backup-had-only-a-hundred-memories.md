# 505: A backup had only the newest hundred memories

2026-12-25 · found while answering X: @yipenglwxo · data export

## What happened

Someone asked whether the memories can be exported. They can, with Export
Data in Settings. Looking that up showed that the file holds the newest 100
and says nothing about the rest.

## Cause

The export asked for the memories with the function the Settings list uses,
and gave no limit. Without one that function returns a page of 100. The Go
port mirrored it, comment and all.

## Fix

Both servers ask for every memory. A test exports 130 and counts them.

## Lesson

A list function with a default page size is a trap for whoever needs all of
it. A backup is checked by counting, not by opening the file.

## Not covered

Backups made before this release lack the older memories. Export again.
