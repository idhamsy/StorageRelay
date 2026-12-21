/**
 * Links into the project's documentation (the app itself serves no docs), shared by the pages
 * that show them. Plain links: the CSP limits fetches, not navigation.
 */

/** The project's repository. */
export const REPO = "https://github.com/idhamsy/StorageRelay";

/** The Limits guide's section that explains every item message a run shows (shared/item-messages.ts). */
export const ITEM_MESSAGES_DOC = `${REPO}/blob/main/docs/limits.md#names-and-files-the-app-cannot-copy`;
