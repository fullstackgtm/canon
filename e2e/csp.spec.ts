import { expect, test } from "@playwright/test";

test.use({ trace: "off", extraHTTPHeaders: { "x-canon-csp-trial": "1" } });

test("dashboard CSP trial checks that Next scripts carry the trial nonce and an inline handler runs and reports", async ({ page }) => {
  await page.addInitScript(() => {
    let reports = 0;
    window.addEventListener("securitypolicyviolation", (event) => {
      if (event.disposition === "report" && event.effectiveDirective.startsWith("script-src")) reports++;
    });
    Object.defineProperty(window, "scriptReportCount", { get: () => reports });
  });
  const response = await page.goto("/dashboard/accounts");
  const trial = await response?.headerValue("content-security-policy-report-only");
  const nonce = trial?.match(/'nonce-([^']+)'/)?.[1];
  expect(nonce).toBeTruthy();
  expect(await response?.headerValue("content-security-policy")).toContain("object-src 'none'");
  await expect(page.locator("tbody .record-name").first()).toBeVisible();
  const count = () => page.evaluate(() => Reflect.get(window, "scriptReportCount"));
  const baseline = await count();
  console.log("Dashboard script violations before control", baseline);
  expect(await page.evaluate((expected) => Array.from(document.scripts).some(
    (script) => script.textContent?.includes("self.__next_f") && script.nonce === expected,
  ), nonce)).toBe(true);

  await page.evaluate(() => {
    const button = document.createElement("button");
    button.setAttribute("onclick", "document.body.dataset.trialControl = 'ran'");
    button.click();
  });
  await expect(page.locator("body")).toHaveAttribute("data-trial-control", "ran");
  await expect.poll(count).toBeGreaterThan(baseline);
});
