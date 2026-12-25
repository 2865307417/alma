# 495: The size stopped at the page

2026-12-25 · Discord: fan · Android

## What happened

"On the phone neither the font nor the colours do anything, the buttons are
just decoration." And, in Alma's own chat: "her bubble blinks once, like a
stutter."

## Causes

**Text size.** The size was put on the page by replacing `LocalDensity` at the
root. Sheets, menus, alerts and full-screen covers each get their own Compose
view, and a Compose view provides `LocalDensity` again, from the phone. So the
size changed the page and nothing on top of it. Settings itself is a sheet:
the person changed the size and saw nothing move.

**Terminal colours.** Settings → Terminal → Color Scheme and Font. Only the
Terminal tab read them. An agent's screen, the terminal most people look at,
painted with the app's own colours, and took a new font only when opened again.

**The blink.** The dots sit in the list's last row, the bubble is a row above
it. When the words came, the dots went in one frame, the next two frames held
nothing, and the bubble then faded in from zero.

Found on the way: Back on a settings page two levels down closed all of
Settings when the sheet was in its own window (hardware keyboard, TalkBack).
Material's sheet registers its Back before anything inside it can.

## Fix

- `AtTextSize` wraps the content of every layer, sheet, menu, alert and cover.
  It counts from the phone's own font scale, so nesting never scales twice.
- `screenColors()`: the agent's screen takes the chosen scheme, up to the
  screen's edges, and the status bar's glyphs follow the scheme's ground. Font
  and scheme reach a screen that is already open.
- The bubble is there from its first frame, with the room of its first line.
  The dots go on being drawn inside it where they were, and fade as the words
  come in. The list is pinned in the same frame.
- The sheet's window no longer takes Back; our own handler does, registered
  first, so pages inside answer before it.

## Lessons

- Of the composition locals, `LocalDensity` is the one that does not cross
  into a new window or view. A setting carried by it has to be put on again in
  each of them.
- A setting is done when every surface it names follows it. Look for the
  surfaces by what they show (a terminal), not by the class that reads the key.
- Two rows that hand over to each other need one frame in which both agree.
  Look at such a change frame by frame; at full speed it is only "a stutter".

Not covered: the system's date pickers, and the full-screen diagram view.
