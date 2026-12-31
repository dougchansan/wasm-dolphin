# In-game saves

GameCube memory card saves and Wii saves are kept in the browser. They survive
a refresh, closing the browser and changing discs.

## Good to know

- Saves belong to one browser on one computer, and to the address the page was
  opened from: `localhost:8080` and `127.0.0.1:8080` do not share them. Private
  windows forget them when closed.
- Clearing the browser's site data deletes them. There is no export yet.
- A save is stored about two seconds after the game finishes writing it. The
  status line then shows "Game saved in this browser". Don't close the page
  before that. Changing discs waits for it.
- If the same game is open in two tabs, the last one to save wins.
- The save-state slot is separate and is still lost on a refresh or disc change.
- `nosaves=1` turns this off: nothing is restored or stored.

## How it works

The core's filesystem is in memory. `src/save-store.js` runs in the core's
worker and checks two folders every half second: `GC` (memory card files) and
`Wii` (the console's internal storage, apart from its temporary folders). Files
that changed, and have then been left alone for half a second, are copied to the
IndexedDB database `dolphin-saves` in one transaction. They are written back
before the core starts.

If the stored saves can't be read, nothing is stored for that session and the
status line says so. Otherwise the core would start blank and the blank files
would replace the real saves.

The validation tools pass `nosaves=1`, so that runs sharing a browser profile
all start from the same state.
