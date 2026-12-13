// Chrome serializes this function; keep it independent of module scope.
export function injectIntoMatchingDocument(code: string, expectedUrl: string): boolean {
  // Check in the isolated world so page scripts cannot replace DOM APIs used here.
  // No asynchronous work may occur between this check and appending the script.
  if (location.href !== expectedUrl) {
    return false;
  }
  const script = document.createElement("script");
  script.textContent = code;
  const parent = document.documentElement || document.head || document.body;
  if (!parent) {
    throw new Error("Document is not ready for script injection.");
  }
  parent.appendChild(script);
  script.remove();
  return true;
}
