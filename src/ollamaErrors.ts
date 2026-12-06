/**
 * Errors of the Ollama client, free of any vscode dependency.
 *
 * The auto-translation controller has to tell a connection failure (Ollama is
 * not running) from an ordinary failure (timeout, unparsable answer) — the
 * first aborts the whole queue, the second only skips one chunk. The client
 * itself depends on vscode, so the error type lives in its own module and can
 * be imported by the controller.
 */

/** The Ollama endpoint could not be reached. */
export class OllamaConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OllamaConnectionError";
  }
}
