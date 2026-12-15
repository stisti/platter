# Glossary

Domain terms used in Platter's code, docs and reviews. One meaning per word.

**Library sync**: bringing the stored library in line with the drive, without
ever losing tracks to a vanished or wrong drive. One scan of the music folder
plus the rules around it: records are saved as they are read, removals happen
only after a complete scan (and an automatic scan that finds most of the
library missing removes nothing), covers of vanished albums are pruned only
after a complete scan, and a failure leaves the library as saved. Lives in
`app/js/sync.js` (`syncLibrary`); `app/js/scanner.js` is the folder walk it
runs. _Avoid_: rescan (that is the user's action that starts one), refresh.

**Library state**: the library the app is showing now, and the only way to
change it. It loads the saved library, runs Library sync, and applies changes
to single tracks (such as a song length learned by playing it). Each change
is saved through the track store, the in-memory index is rebuilt, and a
`change` event says why. Nothing else replaces the library or edits a track in
place. Lives in `app/js/librarystate.js` (`LibraryState`). _Avoid_: library
store (that is IndexedDB `tracks`), app.lib (a read of it).

**Rebuild the in-memory index**: run `buildLibrary` over the track records the
app already holds, to regroup albums, artists and genres and recount their
totals. Reads no music files and nothing back from IndexedDB; only Library
sync reads the drive. _Avoid_: rebuild the library, rescan.

**Library SQL**: SQL over the library, for the Query page. It keeps the SQL
copy fresh, holds the owner's setup SQL and saved queries, and reads a
result as songs (a `path` column), albums (`album_key`) or a plain table.
It watches Library state, playlists and covers for changes itself; nothing
tells it to refill. Lives in `app/js/librarysql.js` (`LibrarySql`, `app.sql`).
_Avoid_: query service, database (that is `LibraryDatabase` inside it).

**SQL copy**: the in-memory SQLite tables (`sqlrows.js` schema) filled from
the built library, playlists and covers, with the setup SQL run after each
fill. A throwaway copy: nothing in it is stored, and it is refilled lazily,
on the first query after something it was filled from changed.

**Playlist**: a named list of songs the owner keeps. Either a list of chosen
songs, by path, in the owner's order (the same song may be in it twice), or a
**Smart playlist**. _Avoid_: mix, list.

**Smart playlist**: a **Playlist** whose songs are whatever its saved query
returns from the **SQL copy** at the time, in the query's order. It has no
songs of its own, so none can be added, moved or removed. _Avoid_: dynamic
playlist, saved query (that is a Query page query kept by name).

**Playlist songs**: what a **Playlist** plays now: its songs that are in the
library, in order, and a count of those that are not ("not found"). The same
rule for both kinds. For a **Smart playlist** whose query cannot run, the
answer is none, and why. _Avoid_: playlist tracks (that is the SQL
table of chosen songs).
