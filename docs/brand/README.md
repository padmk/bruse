# Bruse artwork

The pink hat identifies the crew working behind the browser tabs. Keep the tilt of the brim, cream face and broad smile recognizable at the size people actually use.

![The Bruse mascot when ready, working, waiting for you, paused and offline](states.png)

## Which face to show

| Expression | When it appears | What the user can check |
| --- | --- | --- |
| Smile | The hub is connected, or no agent session has started yet | **Connected** or **Idle** in the header |
| Looking to the side | An agent owns an open tab | The expression indicates ownership. The agent may be idle. |
| Waving | A tab needs a person, or another browser or profile holds the connection | **Waiting for you**, the reason, the site and the tab action, or **Waiting** in the header |
| Eyes closed | The user has paused agents | **Paused** and **Resume agents** |
| Surprised | Pairing failed | **Pairing failed** and the command to run |

Pause takes priority. Pending requests stay visible during a pause. The toolbar uses the small icon with a numeric badge for requests or a pause mark. Never rely on colour or the expression alone.

## Artwork and size

- Use [toolbar.svg](toolbar.svg) at 16 and 32 pixels. The larger eyes and simpler silhouette are drawn on a 16-unit grid.
- Use [mascot.svg](../../browser/extension/icons/mascot.svg) for the popup and the 48 and 128 pixel icons. Select a face with the fragment `#ready`, `#working`, `#waiting`, `#paused` or `#offline`.
- After changing either SVG, run `node scripts/icons.mjs` with the [test browser](../development.md#tests) installed. Inspect all four outputs on dark and light backgrounds. The extension loads the checked-in assets directly.
- Keep the [wordmark](../../browser/extension/icons/wordmark.png) at its original proportions. The popup uses its alpha channel as a mask. Use the [stage illustration](../social/social-preview-1280x640.jpg) for the repository header and link previews.

## Colour and type

| Role | Light | Dark |
| --- | --- | --- |
| Background | `#fffaf4` | `#21181b` |
| Text | `#301820` | `#fff5e7` |
| Wordmark | `#650d26` | `#fff0cc` |
| Primary action | `#720f2c` | `#ffd05a` |
| Waiting area | `#ffe8e5` | `#43242c` |
| Connection | `#137050` | `#78d5a5` |

Reserve the pink hat for the character. In the popup, use system type at 13 px for body text and 14 px for actions and section titles. Keep the wordmark in the header and the theatrical illustration on presentation surfaces.

## Screenshots and demo

Capture the popup in a separate test profile at 2× density with a sample shared tab and a sign-in request. Include only test origins and titles. Refresh both [light](../images/popup-light.png) and [dark](../images/popup-dark.png) versions together. Keep the [demo](../images/handoff.gif) behind a disclosure so the reader chooses whether to see motion.
