/** Reading the files and stdin a command-line field names. Plain JavaScript: apos-client.mjs runs it without tsx. */
import { readFileSync, statSync } from "node:fs";

export const readStdin = () => readFileSync(0, "utf8");

/** @param {string} path */
export function readArgFile(path) {
  const cant = (/** @type {any} */ e) => new Error(`can't read ${path} (${e?.code ?? e})`);
  let isFile;
  try {
    isFile = statSync(path).isFile();
  } catch (e) {
    throw cant(e);
  }
  // A pipe or device would block with no writer, or read as an empty body.
  if (!isFile) throw new Error(`${path} is not a regular file (pipe content in with field=@-)`);
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    throw cant(e);
  }
}
