# Speed Match (hibernating)

Pulled out because of a Discord bug: after being dragged to another voice
channel, the webcam doesn't work on mobile until you leave and rejoin.

- `speed-match.parked.js`: every removed piece, numbered, with where it goes. Not runnable.
- `speed-match-setup-guide.md`: the old setup guide.

## Waking it up
Easiest: diff `index.js` against commit `a74047e` (the last one with Speed Match)
and copy the pieces back using the numbered labels. Don't revert the whole file,
or you lose everything changed since.

Your settings are still in MongoDB (`speed_match_config`). If `enabled` is true
there, a session resumes on startup.
