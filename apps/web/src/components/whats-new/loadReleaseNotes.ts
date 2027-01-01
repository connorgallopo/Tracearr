/** The dialog and the notes of every release, fetched when somebody is about to read them. */
export const loadReleaseNotes = () => import('./releaseNotesDialog');

export type ReleaseNotesCode = Awaited<ReturnType<typeof loadReleaseNotes>>;
