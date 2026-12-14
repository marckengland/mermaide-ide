import { toDataURL } from "qrcode";
import { companionMarkup } from "../../src/companion/markup.ts";

export async function verifyCompanion({ browser, themes, check, axe }) {
  const qr = await toDataURL("Isolated test QR; no pairing credential");
  for (const [theme, variables] of Object.entries(themes)) {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, reducedMotion: "reduce" });
    try {
      const page = await context.newPage(), problems = [], requests = [];
      page.on("pageerror", error => problems.push(error.message));
      page.on("request", request => { if (!request.url().startsWith("data:")) requests.push(request.url()); });
      const html = companionMarkup({ qr, qrLabel: "Private pairing QR", title: "Pair a phone", relay: "https://relay.example", relayLabel: "Relay", expiryLabel: "Expires", expiry: "12:00", instructions: "Scan with Mermaide Companion, then compare fingerprints in the desktop confirmation dialog. Keep this QR private.", alternative: "Without a camera, run Mermaide: Copy Phone Pairing Code and paste it into the phone app.", status: "Waiting for the phone. Closing this panel cancels an unconfirmed pairing." });
      const css = Object.entries({ ...variables, "--vscode-font-family": "system-ui, sans-serif", "--vscode-font-size": "13px" }).map(([key, value]) => `${key}:${value}`).join(";");
      await page.setContent(html.replace("</head>", `<style>:root{${css}}</style></head>`));
      await page.getByRole("img", { name: "Private pairing QR" }).count();
      const violations = await axe(page);
      check(violations.length === 0, `phone pairing (${theme}) has no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      check(await page.getByRole("heading", { name: "Pair a phone", level: 1 }).count() === 1, `phone pairing (${theme}) has a clear heading`);
      check(await page.getByRole("status").count() === 1, `phone pairing (${theme}) exposes waiting state to assistive technology`);
      check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `phone pairing (${theme}) fits a narrow viewport`);
      check(requests.length === 0 && problems.length === 0, `phone pairing (${theme}) makes no external requests and runs without browser errors`);
    } finally { await context.close(); }
  }
}
