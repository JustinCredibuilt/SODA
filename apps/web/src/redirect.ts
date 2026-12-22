/**
 * Runs in blank.html, where Entra returns after sign-in: hands the response to the SODA window that
 * opened the popup (or the hidden frame that renews a sign-in) and closes. MSAL 5 doesn't read the
 * popup's address itself, so without this the popup just stays open.
 */
import { broadcastResponseToMainFrame } from "@azure/msal-browser/redirect-bridge";

const say = (text: string) => {
  document.title = "SODA";
  document.getElementById("msg")!.textContent = text;
};

broadcastResponseToMainFrame()
  // Normally closed by now; some browsers keep a window that visited another site.
  .then(() => setTimeout(() => say("Done. You can close this window and go back to SODA."), 1500))
  .catch(() => say("There's no sign-in to finish here. Close this window and press OK in SODA again."));
