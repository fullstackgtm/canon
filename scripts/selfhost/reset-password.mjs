// Prints a one-use link to choose a new password, for whoever runs this install. Run it inside the container:
//   docker compose exec canoncrm node scripts/selfhost/reset-password.mjs [email]
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { siteOrigin } from "./platform.mjs";

const list = (admins) => admins.map(({ email, name, signsIn }) => `  ${email}  ${name}${signsIn ? "" : " (never signed in: gets an invitation link)"}`).join("\n");

try {
  const email = process.argv[2];
  const site = siteOrigin(process.env);
  const token = randomBytes(32).toString("base64url");
  // Only the token's hash is stored. The admin key stays in the container.
  const response = await fetch("http://127.0.0.1:3210/api/mutation", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Convex ${readFileSync("/data/credentials/admin_key", "utf8").trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "localAuth:recover", args: { ...(email ? { email } : {}), tokenHash: createHash("sha256").update(token).digest("hex") }, format: "json" }),
  });
  const result = await response.json();
  if (result.status !== "success") throw new Error(typeof result.errorData === "string" ? result.errorData : `Canon refused the request (${response.status}). Read its log.`);
  const made = result.value;
  if (made.link) {
    console.log(`Open this link to choose ${made.link === "password" ? "a new" : "the first"} password for ${made.name} (${made.email}):

${site}${made.link === "password" ? "/sign-in#reset=" : "/sign-up#invite="}${token}

It works once, for one hour. Running this again replaces it.`);
  } else {
    console.error(`${email ? `Nobody active signs in with ${email}.` : made.admins.length ? "Choose whose password to reset." : "This workspace has no active admin."}${made.admins.length ? ` The admins are:\n\n${list(made.admins)}\n\nRun this again with one of these emails after the command.` : ""}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.cause?.code === "ECONNREFUSED" || error.code === "ENOENT" ? "Canon isn't running here yet. Run this inside the container once it is healthy." : error.message);
  process.exitCode = 1;
}
