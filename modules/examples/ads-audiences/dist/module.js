var PLATFORMS = ["google", "meta", "linkedin", "x"];
function normalizeEmail(value, platform) {
  if (typeof value !== "string") return "";
  const email = value.toLowerCase().replace(/\s/g, "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return "";
  const [local, domain] = email.split("@");
  return platform === "google" && (domain === "gmail.com" || domain === "googlemail.com") ? `${local.replaceAll(".", "")}@${domain}` : email;
}
function normalizePhone(value) {
  if (typeof value !== "string") return "";
  const phone = value.trim().replace(/[\s().-]/g, "");
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) return "";
  return phone;
}
async function sha256(value) {
  if (!value) return "";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
var MAX_ROWS = 5e3;
var extras = (value) => Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
async function exportRows(people, platform, personal) {
  const rows = [];
  let usable = 0;
  const seen = /* @__PURE__ */ new Set();
  for (const person of people) {
    const emails = [...new Set([person.email, ...personal ? extras(person.additionalEmails) : []].map((e) => normalizeEmail(e, platform)).filter(Boolean))];
    const phones = platform === "google" || platform === "meta" ? [...new Set([person.phone, ...personal ? extras(person.additionalPhones) : []].map((p) => normalizePhone(p)).filter(Boolean))] : [];
    if (!emails.length && !phones.length) continue;
    usable++;
    for (let i = 0; i < Math.max(emails.length, phones.length); i++) {
      const email = await sha256(emails[i] ?? ""), phone = await sha256(platform === "meta" ? (phones[i] ?? "").replace(/^\+/, "") : phones[i] ?? "");
      const key = `${email}:${phone}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (rows.length >= MAX_ROWS) throw new Error(`This file would have more than ${MAX_ROWS.toLocaleString("en-US")} rows. Split the audience, or leave out personal identifiers.`);
      rows.push({ email, phone, empty: "" });
    }
  }
  return { rows, usable, skipped: people.length - usable };
}

var calls = {
  audiences(_ctx, reads) {
    return { value: { audiences: reads.audiences.map((d) => ({ key: d.id, name: d.name })) } };
  },
  async counts(ctx, reads) {
    const people = reads.people;
    const rows = [];
    for (const platform of PLATFORMS) {
      const result = await exportRows(people, platform, ctx.args.personal === true);
      rows.push({ platform, people: people.length, usable: result.usable, skipped: result.skipped });
    }
    return { value: { rows } };
  },
  ...Object.fromEntries(PLATFORMS.map((platform) => [platform, async (ctx, reads) => {
    const result = await exportRows(reads.people, platform, ctx.args.personal === true);
    return { value: result };
  }]))
};
export {
  calls
};
