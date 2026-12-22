// One change at a time. Playlists and Library SQL save a change before they
// show it, so that what is shown is what is stored; a change made while an
// earlier one is still being saved must wait for it, or it would start from
// the old list and undo it.

/**
 * A queue of its own: each function given to it runs once the ones before it
 * have finished, whether they worked or not. Answers what the function does.
 * @returns {<T>(work: () => T | Promise<T>) => Promise<T>}
 */
export function serial() {
  /** @type {Promise<unknown>} */
  let last = Promise.resolve();
  return (work) => {
    const run = last.then(work);
    last = run.catch(() => {});
    return run;
  };
}
