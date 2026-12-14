// Consent page for the Claude connector. Claude sends the owner here from /mcp/oauth/authorize with a one-time
// request ID. The owner signs in with Google and allows or declines; the server (functions/mcp-oauth.ts) checks
// everything again and says where to send the browser next. This page never sees a Claude token.
import { auth } from "./firebase-client.js";
import { GoogleAuthProvider, onAuthStateChanged, reauthenticateWithPopup, signInWithPopup, signOut } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";

const byId = id => document.getElementById(id);
const status = byId("status");
const consent = byId("consent");
const signInButton = byId("sign-in");
const signOutButton = byId("sign-out");
const allowButton = byId("allow");
const denyButton = byId("deny");
const requestId = new URLSearchParams(location.search).get("request") || "";
// Allowing needs a sign-in from the last few minutes; the server allows 10.
const FRESH_MS = 8 * 60 * 1000;

const messages = {
  sign_in_required: "Sign in with Google to continue.",
  google_sign_in_required: "Sign in with your Google account to continue.",
  not_owner: "This account can’t connect Claude to the business data. Sign in with the owner account.",
  sign_in_again: "For safety, sign in again to approve.",
  request_expired: "This request expired or was already answered. Go back to Claude and click Connect again.",
  connector_off: "The Claude connector isn’t turned on for this site.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};
const say = (text, isError = false) => {
  status.hidden = false;
  status.textContent = text;
  status.classList.toggle("is-error", isError);
};

const provider = () => {
  const google = new GoogleAuthProvider();
  google.setCustomParameters({ prompt: "select_account" });
  return google;
};

async function call(body) {
  const user = auth.currentUser;
  if (!user) throw Object.assign(new Error("sign_in_required"), { code: "sign_in_required" });
  const response = await fetch("/mcp/oauth/consent", {
    method: "POST", credentials: "omit", cache: "no-store",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await user.getIdToken(true)}` },
    body: JSON.stringify({ request: requestId, ...body }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || "failed"), { code: data.error || "failed" });
  return data;
}

const explain = error => messages[error?.code] || "Something went wrong. Go back to Claude and try connecting again.";

async function show() {
  consent.hidden = true;
  say("Loading the request…");
  try {
    const details = await call({});
    byId("app-name").textContent = details.app;
    byId("account").textContent = details.account;
    byId("returns-to").textContent = details.returnsTo;
    byId("session-days").textContent = `${details.sessionDays} days`;
    byId("contact-note").textContent = details.contactDetails ? ", phone and email" : "";
    // Each kind of change is a separate permission, asked for only when Claude requests it.
    const changes = Array.isArray(details.changes) ? details.changes : [];
    const writes = changes.length > 0;
    byId("change-list").replaceChildren(...changes.map(label => Object.assign(document.createElement("li"), { textContent: label })));
    byId("changes").hidden = !writes;
    if (writes) byId("access-line").textContent = "access to your business data";
    byId("fine-print").textContent = writes
      ? "Apart from the changes above, each one approved by you first, Claude can’t change, cancel, send or delete anything. Nothing is ever sent to your customers. No street addresses, card numbers or sign-in details are shared."
      : "Claude can’t change, book, send or delete anything. No street addresses, card numbers or sign-in details are shared.";
    allowButton.textContent = writes ? "Allow access" : "Allow read-only access";
    status.hidden = true;
    consent.hidden = false;
  } catch (error) {
    say(explain(error), true);
    if (error.code === "not_owner") signOutButton.hidden = false;
  }
}

async function answer(decision) {
  allowButton.disabled = denyButton.disabled = true;
  try {
    if (decision === "allow") {
      const token = await auth.currentUser.getIdTokenResult();
      if (Date.now() - Date.parse(token.authTime) > FRESH_MS) {
        say("Confirm it’s you…");
        await reauthenticateWithPopup(auth.currentUser, provider());
      }
    }
    say(decision === "allow" ? "Connecting…" : "Cancelling…");
    const { redirect } = await call({ decision });
    consent.hidden = true;
    say(decision === "allow" ? "Done. Taking you back to Claude…" : "Cancelled. Taking you back to Claude…");
    location.replace(redirect);
  } catch (error) {
    say(error?.code === "auth/popup-closed-by-user" ? "Sign-in was closed. Try again." : explain(error), true);
    allowButton.disabled = denyButton.disabled = false;
  }
}

if (!/^[A-Za-z0-9_-]{32}$/.test(requestId)) {
  say("This link is missing its request. Go back to Claude and click Connect again.", true);
} else {
  signInButton.onclick = async () => {
    try { await signInWithPopup(auth, provider()); }
    catch { say("Couldn’t sign in. Try again.", true); }
  };
  signOutButton.onclick = () => signOut(auth);
  allowButton.onclick = () => answer("allow");
  denyButton.onclick = () => answer("deny");
  onAuthStateChanged(auth, user => {
    signInButton.hidden = !!user;
    signOutButton.hidden = true;
    if (!user) { consent.hidden = true; say("Sign in with the owner’s Google account to review this request."); return; }
    show();
  });
}
