const salesforceDomains = ["salesforce.com", "force.com", "salesforce.mil", "cloudforce.com"];

export function salesforceUrl(value: string, originOnly = false): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
      !salesforceDomains.some((domain) => url.hostname.endsWith(`.${domain}`)) ||
      (originOnly && (url.pathname !== "/" || url.search))) {
    throw new Error("Invalid Salesforce HTTPS URL");
  }
  return url;
}
