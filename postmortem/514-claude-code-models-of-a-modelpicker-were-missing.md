# 514: The models of Claude Code's `modelPicker` setting were missing

**Date**: 2026-12-25
**Reported by**: runtu (Discord): 25 models set up in Claude Code's `modelPicker.options`, none of them in Alma's model menu.

## What people saw

Claude Code's own `/model` listed the models of the `modelPicker` setting. Alma's menu for the same computer, for a new chat and in a running one, listed Claude Code's aliases and nothing of theirs.

## Cause

`claude` has no command that prints its models, so Alma puts the list together from Claude Code's settings (`ClaudeModels` in `server-go/internal/herdr/agent_current.go`, `claudeModels` in `electron/herdr/agent-models.ts`): the aliases, what `ANTHROPIC_DEFAULT_*_MODEL` points them at, `model`, `availableModels` and a few variables. `modelPicker` came with Claude Code 2.1.242, and nobody added it.

## Fix

The server reads `modelPicker` as Claude Code does:

- its rows come right after the aliases, with their `label` and `description`; a model that is listed already is listed once;
- `replaceBuiltInOptions: true` leaves only its rows, unless none of them has a `model`;
- the whole setting comes from the highest layer that has one, managed over the user's. A project's settings can't set it.

A running chat's menu is the server's list completed by the client. Two things there would have spoilt it, on desktop, iOS and Android alike:

- a list that replaces the aliases got the other configured models appended again. They are now added only to a list that has Claude Code's own aliases;
- an alias the server had already named ("Sonnet · glm-4.6", since December 20) was named a second time. The server's name is now left alone.

## Not covered

- `behavesAs` isn't read; it doesn't change what is listed.
- A `--settings` file given to one session on its command line isn't read for this.

## Lesson

A list put together from another program's settings goes stale each time that program gains a setting. When a release of an agent mentions models or `/model`, compare its menu with Alma's.
