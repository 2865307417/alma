---
description: What Alma's browser extension reads, where it goes, and what is never collected.
---

# Browser Extension Privacy Policy

Effective December 25, 2026. This policy covers **Alma Browser**, the extension for Google Chrome, Microsoft Edge and other browsers built on Chromium.

The short version: the extension works for the Alma app on your own computer, only when you ask Alma to do something in your browser. It has no server of its own and no analytics, and it sends nothing to the people who make Alma.

## What it does

The extension lets Alma, an app you install on your computer, do the browser work you ask for: open pages, read them, click, type and take pictures of them. It does this in a tab group of its own. It connects only to Alma on the same computer (`127.0.0.1`).

## What it handles

While Alma carries out what you asked for, the extension can read, in the tabs it works in:

- **page content**: text, links, form fields, pictures of the page and what the page writes to its console. On a site you are signed in to, this can include personal information, messages, and bills or payments shown on that page;
- **addresses and titles** of tabs, so Alma can tell which tab is which.

It has no access to the browser's history or to your saved passwords, and it doesn't read a page Alma isn't working in. When you point Alma at one of your own tabs, it opens that address again in its own group.

On your phone, Alma's Remote Browser shows you a tab you picked, and passes on what you tap and type there.

## Where it goes

1. **To Alma on your computer.** What the extension reads goes to the Alma app over a connection that stays inside your computer. Alma keeps your chats, with what was read for them, on that computer.
2. **To the AI model you chose.** To answer you, Alma sends the parts of a page a task needs to the AI provider you set up in Alma (for example OpenAI, Anthropic or Google, or a model running on your own computer). That provider's privacy policy applies to what it receives.
3. **To your own devices**, if you pair a phone or another computer with Alma. The connection is direct or goes through Alma's relay, end-to-end encrypted by default. Cloud Sync, if you turn it on, writes to a folder you choose.

It goes nowhere else. We don't receive it, sell it or share it, and we don't use it for advertising, for credit decisions or to train models.

## What it stores in the browser

The extension keeps in the browser's extension storage: the port Alma listens on, the token that lets it connect to Alma, and a random identifier for this copy of the extension. Until the browser closes it also remembers which tabs and groups are Alma's and whether it is connected. Removing the extension deletes all of it.

## Permissions

| Permission | Why |
| --- | --- |
| Debugger | To read a page, click and type in the tabs Alma works in. The browser shows a bar while this is on. |
| Tabs and tab groups | To open Alma's tabs in a group of their own and leave yours alone. |
| Storage | To remember the things above. |
| Alarms | To connect again when Alma or the browser was restarted. |
| `127.0.0.1` and `localhost` | To reach the Alma app on this computer. |

## Your control

- Close the Alma tab group, or press **Cancel** on the browser's bar, to stop what it is doing.
- Turn off or remove the extension on the browser's extensions page at any time.
- Delete a chat in Alma to delete the page content in it. Files Alma saved for you stay until you delete them.

## Limited use

The use of information received from Google APIs will adhere to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq), including the Limited Use requirements.

## The Alma app

The app itself can send anonymous usage statistics, such as which features and models are used. They never contain chats or page content. Turn them off in **Settings → Privacy**.

## Changes and questions

If this policy changes, the new version appears on this page with a new date. Ask questions on [GitHub](https://github.com/yetone/alma/issues) or [Discord](https://discord.gg/h5brCvjVDM).
