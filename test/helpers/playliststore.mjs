// An in-memory stand-in for the app's playlist store (`playlistStore` in
// app/js/db.js). Records are copied in and out, as IndexedDB does, so a test
// can tell what was actually saved from what the live playlist looks like.

export function memoryPlaylistStore(records = []) {
  const playlists = new Map(records.map((r) => [r.id, structuredClone(r)]));
  return {
    /** id -> saved record */
    playlists,
    async getAll() {
      return [...playlists.values()].map((r) => structuredClone(r));
    },
    async put(record) {
      playlists.set(record.id, structuredClone(record));
    },
    async delete(id) {
      playlists.delete(id);
    },
  };
}
