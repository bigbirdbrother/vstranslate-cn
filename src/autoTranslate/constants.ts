/**
 * Constants of the auto-translation pipeline.
 *
 * This module must not import vscode — the controller depends on it and has
 * to stay unit-testable without a vscode mock.
 */

/** Number of line entries translated in one request (one chunk). */
export const CHUNK_SIZE = 30;

/** Delay after the last edit before the document is translated again. */
export const EDIT_DEBOUNCE_MS = 1500;
