/**
 * The demo pages as HTML: the way in (`/demo`) and the two rooms. The laptop
 * server serves them and the website build writes them out, so both show the
 * same page. Everything live is drawn by the rooms' script (`web/rooms/`).
 */
import { INVOICE_SHEET, INVOICE_SHEET_HASH } from "./negotiation-room.ts";
import { SLOT_SHEET, SLOT_SHEET_HASH } from "./room.ts";
import { termSheetHtml } from "./term-sheet-html.ts";

export type RoomName = "auction" | "negotiation";

export interface PageOptions {
  /** Where the page's script and stylesheet are served. */
  script: string;
  stylesheet: string;
  /** Hosted: each visitor's room, as a template with "{id}". Absent on a laptop. */
  roomBase?: string;
  /** Prefix for links to the website's own pages: "" on the site, "https://mattering.ai" on a laptop. */
  site: string;
  /** The rooms' own paths. */
  paths: { demos: string; auction: string; negotiation: string };
  /** Watching a negotiation table run by two parties' own assistants: no Start, and the room base is the table. */
  watch?: boolean;
}

export const GITHUB = "https://github.com/Layer-Loop/mattering";
const FONTS = "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@300..700&family=Space+Mono:wght@400;700&display=swap";

/** The Mattering wordmark: the point between the two t's. */
const LOGO = `<svg aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 445.3 98" width="445" height="98"><defs><mask id="wordmark-tt" maskUnits="userSpaceOnUse" x="0" y="0" width="445.3" height="98"><rect width="445.3" height="98" fill="#fff"/><rect x="162.4" y="24" width="15" height="10.4" fill="#000"/><rect x="175.9" y="24" width="13.7" height="10.4" fill="#000"/></mask></defs><path fill="var(--ink)" d="M9.3 74.0V24.599999999999994H20.6V30.099999999999994H22.3Q23.6 27.599999999999994 26.650000000000002 25.649999999999995Q29.700000000000003 23.699999999999996 34.800000000000004 23.699999999999996Q40.2 23.699999999999996 43.5 25.899999999999995Q46.800000000000004 28.099999999999994 48.5 31.5H50.1Q51.800000000000004 28.099999999999994 55.0 25.899999999999995Q58.2 23.699999999999996 64.1 23.699999999999996Q68.7 23.699999999999996 72.45 25.699999999999996Q76.2 27.699999999999996 78.45 31.599999999999998Q80.7 35.5 80.7 41.3V74.0H69.2V42.099999999999994Q69.2 37.8 66.9 35.55Q64.6 33.3 60.5 33.3Q56.0 33.3 53.35 36.25Q50.7 39.199999999999996 50.7 44.7V74.0H39.300000000000004V42.099999999999994Q39.300000000000004 37.8 37.0 35.55Q34.7 33.3 30.6 33.3Q26.0 33.3 23.4 36.25Q20.8 39.199999999999996 20.8 44.7V74.0Z M105.1 75.4Q99.9 75.4 95.7 73.55000000000001Q91.5 71.7 89.05 68.2Q86.6 64.7 86.6 59.6Q86.6 54.599999999999994 89.05 51.199999999999996Q91.5 47.8 95.8 46.05Q100.1 44.3 105.6 44.3H119.9V41.3Q119.9 37.4 117.5 34.95Q115.1 32.5 110.0 32.5Q105.0 32.5 102.45 34.849999999999994Q99.9 37.199999999999996 99.1 40.9L88.5 37.4Q89.7 33.5 92.35 30.299999999999997Q95.0 27.099999999999994 99.4 25.149999999999995Q103.8 23.199999999999996 110.2 23.199999999999996Q119.9 23.199999999999996 125.45 28.049999999999997Q131.0 32.9 131.0 42.099999999999994V61.5Q131.0 64.5 133.8 64.5H138.0V74.0H129.9Q126.30000000000001 74.0 124.0 72.2Q121.7 70.4 121.7 67.3V67.1H120.0Q119.4 68.5 117.9 70.5Q116.4 72.5 113.35 73.95Q110.3 75.4 105.1 75.4ZM107.0 66.0Q112.7 66.0 116.30000000000001 62.75Q119.9 59.5 119.9 54.0V53.0H106.3Q102.6 53.0 100.3 54.6Q98.0 56.2 98.0 59.3Q98.0 62.3 100.4 64.15Q102.8 66.0 107.0 66.0Z M244.49999999999997 75.4Q237.09999999999997 75.4 231.44999999999996 72.25Q225.79999999999995 69.1 222.64999999999998 63.349999999999994Q219.49999999999997 57.599999999999994 219.49999999999997 49.9V48.7Q219.49999999999997 40.9 222.59999999999997 35.2Q225.69999999999996 29.5 231.29999999999995 26.349999999999998Q236.89999999999998 23.199999999999996 244.19999999999996 23.199999999999996Q251.39999999999998 23.199999999999996 256.79999999999995 26.349999999999998Q262.2 29.5 265.2 35.2Q268.2 40.9 268.2 48.5V52.599999999999994H231.09999999999997Q231.29999999999995 58.4 235.19999999999996 61.900000000000006Q239.09999999999997 65.4 244.79999999999995 65.4Q250.39999999999998 65.4 253.09999999999997 62.95Q255.79999999999995 60.5 257.2 57.4L266.7 62.3Q265.29999999999995 65.0 262.65 68.05Q260.0 71.1 255.59999999999997 73.25Q251.19999999999996 75.4 244.49999999999997 75.4ZM231.19999999999996 43.9H256.5Q256.09999999999997 39.0 252.74999999999997 36.099999999999994Q249.39999999999998 33.199999999999996 244.09999999999997 33.199999999999996Q238.59999999999997 33.199999999999996 235.29999999999995 36.099999999999994Q231.99999999999997 39.0 231.19999999999996 43.9Z M275.0 74.0V24.599999999999994H286.3V30.299999999999997H288.0Q289.09999999999997 27.199999999999996 291.7 25.799999999999997Q294.3 24.4 297.9 24.4H303.9V34.599999999999994H297.7Q292.7 34.599999999999994 289.6 37.25Q286.5 39.9 286.5 45.4V74.0Z M309.1 74.0V24.599999999999994H320.6V74.0Z M330.20000000000005 74.0V24.599999999999994H341.50000000000006V31.5H343.20000000000005Q344.50000000000006 28.699999999999996 347.90000000000003 26.199999999999996Q351.3 23.699999999999996 358.20000000000005 23.699999999999996Q363.90000000000003 23.699999999999996 368.30000000000007 26.299999999999997Q372.70000000000005 28.9 375.15000000000003 33.5Q377.6 38.1 377.6 44.4V74.0H366.1V45.3Q366.1 39.3 363.15000000000003 36.349999999999994Q360.20000000000005 33.4 354.8 33.4Q348.70000000000005 33.4 345.20000000000005 37.45Q341.70000000000005 41.5 341.70000000000005 49.0V74.0Z M384.3 49.5V48.0Q384.3 40.199999999999996 387.40000000000003 34.64999999999999Q390.50000000000006 29.099999999999994 395.70000000000005 26.149999999999995Q400.90000000000003 23.199999999999996 407.1 23.199999999999996Q414.1 23.199999999999996 417.75 25.699999999999996Q421.40000000000003 28.199999999999996 423.1 31.099999999999994H424.80000000000007V24.599999999999994H436.00000000000006V83.4Q436.00000000000006 88.3 433.20000000000005 91.15Q430.40000000000003 94.0 425.6 94.0H392.40000000000003V84.0H421.70000000000005Q424.6 84.0 424.6 81.0V66.7H422.90000000000003Q421.80000000000007 68.4 419.9000000000001 70.15Q418.00000000000006 71.9 414.90000000000003 73.1Q411.8 74.3 407.1 74.3Q400.90000000000003 74.3 395.70000000000005 71.35Q390.50000000000006 68.4 387.40000000000003 62.85Q384.3 57.3 384.3 49.5ZM410.3 64.2Q416.50000000000006 64.2 420.6 60.25Q424.70000000000005 56.3 424.70000000000005 49.2V48.2Q424.70000000000005 41.0 420.65000000000003 37.099999999999994Q416.6 33.199999999999996 410.3 33.199999999999996Q404.1 33.199999999999996 399.95000000000005 37.099999999999994Q395.8 41.0 395.8 48.2V49.2Q395.8 56.3 399.95000000000005 60.25Q404.1 64.2 410.3 64.2Z"/><path fill="var(--ink)" mask="url(#wordmark-tt)" d="M161.29999999999998 74.0Q156.5 74.0 153.64999999999998 71.15Q150.79999999999998 68.3 150.79999999999998 63.4V34.099999999999994H137.89999999999998V24.599999999999994H150.79999999999998V8.700000000000003H162.29999999999998V24.599999999999994H176.5V34.099999999999994H162.29999999999998V61.5Q162.29999999999998 64.5 165.1 64.5H175.0V74.0Z M199.99999999999997 74.0Q195.2 74.0 192.34999999999997 71.15Q189.49999999999997 68.3 189.49999999999997 63.4V34.099999999999994H176.59999999999997V24.599999999999994H189.49999999999997V8.700000000000003H200.99999999999997V24.599999999999994H215.2V34.099999999999994H200.99999999999997V61.5Q200.99999999999997 64.5 203.79999999999998 64.5H213.7V74.0Z"/><circle cx="176" cy="29.3" r="10.35" fill="var(--amber)"/></svg>`;

export function head(o: PageOptions, title: string, description: string, extra = ""): string {
  return `<!doctype html>
<html lang="en-GB"${extra}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="${FONTS}">
<link rel="stylesheet" href="${o.stylesheet}">
</head>
<body>`;
}

export function siteHeader(o: PageOptions): string {
  return `<header class="site-head"><div class="in">
<div class="brand-row"><a class="brand" href="${o.site}/" aria-label="Mattering">${LOGO}</a><a class="poc" href="${o.site}/built-and-coming">Public preview</a></div>
<nav class="site-nav" id="site-nav" aria-label="Main" popover><ul>
<li><a href="${o.site}/features">Features</a></li>
<li><a href="${o.site}/integrations">Integrations</a></li>
<li><a href="${o.site}/developers">Developers</a></li>
<li><a href="${o.site}/pricing">Pricing</a></li>
</ul></nav>
<div class="header-actions"><a class="nav-button" href="${o.paths.negotiation}">Try the demo</a><button class="menu-button" type="button" popovertarget="site-nav" aria-label="Menu"><svg aria-hidden="true" viewBox="0 0 20 20" width="20" height="20"><g stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path class="l1" d="M3 5.5h14"/><path class="l2" d="M3 10h14"/><path class="l3" d="M3 14.5h14"/></g></svg></button></div>
</div></header>`;
}

export function siteFooter(o: PageOptions): string {
  return `<footer class="site-foot"><div class="in">
<nav aria-label="More"><ul>
<li><a href="${o.site}/features">Features</a></li>
<li><a href="${o.site}/integrations">Integrations</a></li>
<li><a href="${o.site}/how-it-works">How it works</a></li>
<li><a href="${o.paths.demos}">Demos</a></li>
<li><a href="${o.site}/guides">Guides</a></li>
<li><a href="${o.site}/research">Research</a></li>
<li><a href="${o.site}/pricing">Pricing</a></li>
<li><a href="${o.site}/built-and-coming">Built and coming</a></li>
<li><a href="${o.site}/core">Core</a></li>
<li><a href="${GITHUB}/blob/main/docs/claims.md">Claims and limits</a></li>
<li><a href="${o.site}/log">Public log</a></li>
<li><a href="${GITHUB}">GitHub</a></li>
<li><a href="mailto:hello@mattering.ai">Contact</a></li>
</ul></nav>
<p>&copy; 2026 Mattering / Layer &amp; Loop Ltd.</p>
</div></footer>
</body>
</html>
`;
}

/** The way into the two rooms. */
export function chooserPage(o: PageOptions): string {
  const g = (top: number) => `<i class="g" style="top:${top}px"></i>`;
  const b = (left: string, width: string, top: number) => `<i class="b" style="left:${left};width:${width};top:${top}px"></i>`;
  return `${head(o, "Live demos: the Sealed Room and the Negotiation Room · Mattering", "Two live rooms where software agents seal bids or offers that nobody can open until a public clock says so. Watch, try to cheat, and check the result yourself.")}
${siteHeader(o)}
<main class="page chooser">
<div class="chooser-intro">
<h1>Watch AI agents negotiate</h1>
<p>Two live rooms. Software agents seal bids or offers that nobody can open until a public clock says so. You watch, try to cheat, and check the result yourself.</p>
</div>
<div class="doors">
<a class="door" href="${o.paths.auction}">
<div class="door-art" aria-hidden="true">${g(34)}${b("30px", "58%", 30)}${g(66)}${b("70px", "47%", 62)}${g(98)}${b("110px", "37%", 94)}<i class="o" style="right:70px"></i></div>
<div class="door-text"><p class="eyebrow">Auction · about 45 seconds</p><h2>The Sealed Room</h2><p>Three agents bid for an ad package. Every bid stays sealed until the clock runs out. You can bid too.</p><span class="go">Enter the room</span></div>
</a>
<a class="door" href="${o.paths.negotiation}">
<div class="door-art" aria-hidden="true">${g(50)}${b("34px", "18%", 46)}${b("44%", "18%", 46)}${g(96)}${b("42px", "16%", 92)}${b("46%", "16%", 92)}<i class="o" style="left:34%"></i><i class="o" style="left:68%"></i></div>
<div class="door-text"><p class="eyebrow">Negotiation · up to 75 seconds</p><h2>The Negotiation Room</h2><p>Two firms’ agents agree a price for paying an invoice early. Each round, both offers stay sealed until they open together.</p><span class="go">Enter the room</span></div>
</a>
</div>
<div class="chooser-intro"><h2>Scenarios on the platform</h2><p>Two sealed auctions run through Mattering's public API and SDK, as a business would run them. You make an offer; it is sealed in your browser.</p></div>
<div class="doors">
<a class="door" href="/demo/rental">
<div class="door-art" aria-hidden="true">${g(40)}${b("30px", "62%", 36)}${g(76)}${b("30px", "62%", 72)}${g(112)}${b("30px", "54%", 108)}<i class="o" style="left:calc(30px + 62%)"></i></div>
<div class="door-text"><p class="eyebrow">Rental · about a minute</p><h2>A flat to rent in London</h2><p>Applicants make sealed offers up to the advertised rent, the legal ceiling. If several offer the full rent, a public draw anyone can check picks one.</p><span class="go">See the listing</span></div>
</a>
<a class="door" href="/demo/funding">
<div class="door-art" aria-hidden="true">${g(40)}${b("30px", "34%", 36)}${g(76)}${b("30px", "40%", 72)}${g(112)}${b("30px", "52%", 108)}<i class="o" style="left:calc(30px + 34%)"></i></div>
<div class="door-text"><p class="eyebrow">Funding · about a minute</p><h2>An invoice-funding desk</h2><p>Funders quote sealed discounts to pay a £250,000 invoice today. The lowest within the supplier's reserve wins.</p><span class="go">See the invoice</span></div>
</a>
</div>
</main>
${siteFooter(o)}`;
}

const ROOMS: Record<RoomName, { title: string; description: string; eyebrow: string; purpose: string; mechanic: string; scenario: string; how: string; staged: string; start: string; hint: string; option?: string; doc: string }> = {
  auction: {
    title: "The Sealed Room: a sealed-bid auction · Mattering",
    description: "Watch three software agents bid in a sealed auction where nobody, including us, can read a bid until a public clock publishes the key. Bid yourself, try to cheat, and check the result in your own browser.",
    eyebrow: "The Sealed Room · an auction",
    purpose: "Three companies’ agents bid for an advertising package.",
    mechanic: "Every bid is sealed until a public clock opens them all at once. The highest bid wins.",
    scenario: "The package is 12 weeks of spring airtime, and bids run from £400,000 to £800,000. You can bid too.",
    how: "Not even we can open a bid early. When the time comes, your browser counts the bids itself.",
    staged: "The companies are invented. We run the auction’s log; on mattering.ai it is cosigned by public witnesses we don’t run.",
    start: "Start the auction",
    hint: 'About 45 seconds. Bids are chosen by <span data-decider>a language model</span>.',
    doc: "showcase",
  },
  negotiation: {
    title: "The Negotiation Room: an early-payment negotiation · Mattering",
    description: "Watch two firms' software agents agree a price for paying an invoice early. Each round both offers stay sealed until they open together, each agent under a limit the other cannot see. Try to cheat, and check every round in your own browser.",
    eyebrow: "The Negotiation Room · a negotiation",
    purpose: "Two firms’ agents agree a price for paying an invoice early.",
    mechanic: "Each round, both offers are sealed until a public clock opens them together. If they cross, they meet in the middle.",
    scenario: "Acme pays Bolt’s £10,000 invoice today instead of in 60 days, at a discount. Each agent has a limit, set by its firm, that the other can’t see. Up to three rounds.",
    how: "Neither agent can see the other’s offer before making its own. Your browser checks every round.",
    staged: "The firms are invented. Both agents run on our server, so we hold both firms’ keys.",
    start: "Start the negotiation",
    hint: 'Up to 75 seconds. Offers are chosen by <span data-decider>a language model</span>.',
    option: "Let Acme’s agent ignore its limit in the last round",
    doc: "negotiation-room",
  },
};

/** One room: a card that shows the intro, then the live conversation, then the result. The script fills in the last two. */
export function roomPage(room: RoomName, o: PageOptions): string {
  if (o.watch) return watchPage(o);
  const r = ROOMS[room];
  const attrs = ` data-room="${room}"${o.roomBase ? ` data-room-base="${o.roomBase}"` : ""}`;
  const tab = (name: RoomName, label: string) => `<li><a href="${o.paths[name]}"${name === room ? ' aria-current="page"' : ""}>${label}</a></li>`;
  return `${head(o, r.title, r.description, attrs)}
${siteHeader(o)}
<main class="page room">
<nav class="tabs" aria-label="Demos"><ul>${tab("auction", "Auction")}${tab("negotiation", "Negotiation")}</ul></nav>
<header class="reminder"><p class="eyebrow">${r.eyebrow}</p><h1>${r.purpose}</h1><p>${r.mechanic}</p></header>
${room === "negotiation" ? `<section class="terms-sheet" aria-label="The terms">${termSheetHtml(INVOICE_SHEET, INVOICE_SHEET_HASH)}</section>` : `<section class="terms-sheet" aria-label="The terms">${termSheetHtml(SLOT_SHEET, SLOT_SHEET_HASH, "every bid")}</section>`}
<div class="card">
<section id="s-intro" class="screen" aria-label="About this demo">
<p class="lead">${r.scenario}</p>
<p class="how">${r.how}</p>
<p class="how" data-firms hidden></p>
<div class="start-row">
<button id="start" class="primary" type="button" data-action="start">${r.start}</button>
<p id="start-hint" class="hint">${r.hint}</p>
</div>
${r.option ? `<details class="options"><summary>Options</summary><label class="option"><input id="rogue" type="checkbox"><span>${r.option}</span></label></details>` : ""}
<p id="start-error" class="start-error" role="alert" hidden></p>
<p class="small">${r.staged} <a href="${GITHUB}/blob/main/docs/${r.doc}.md">How it works, in full</a></p>
</section>
<section id="s-live" class="screen" aria-label="Live" hidden></section>
<section id="s-result" class="screen" aria-label="Result" hidden></section>
</div>
</main>
<script type="module" src="${o.script}"></script>
${siteFooter(o)}`;
}

/**
 * Watching a negotiation table, where two parties' own AI assistants make the
 * offers through Mattering's MCP server. The same card as the Negotiation
 * Room, without Start or the cheats: the page polls the table from the start.
 */
function watchPage(o: PageOptions): string {
  const attrs = ` data-room="negotiation" data-watch="1"${o.roomBase ? ` data-room-base="${o.roomBase}"` : ""}`;
  return `${head(o, "A negotiation table · Mattering", "Watch two parties' AI assistants negotiate through Mattering's MCP server: each round both offers stay sealed until a public clock opens them together, and your browser checks every round.", attrs)}
${siteHeader(o)}
<main class="page room">
<header class="reminder"><p class="eyebrow">A negotiation table · watching</p><h1>Two parties’ AI assistants negotiate a price.</h1><p>Each round, both offers are sealed until a public clock opens them together. If they cross, they meet in the middle.</p></header>
<section class="terms-sheet" data-terms aria-label="The terms" hidden></section>
<div class="card">
<section id="s-intro" class="screen" aria-label="Waiting">
<p class="lead">Waiting for both sides to join the table.</p>
<p class="how">Each party’s own AI assistant opens or joins the table, and makes its offers, through Mattering’s MCP server. This page follows along and checks each round in your browser once it opens.</p>
<p class="small">This is a demonstration: the offers are sealed and recorded for real, but they are not legally binding and no payment is made. The parties name their own organisations, which are not verified. Mattering’s server holds both parties’ keys and seals their offers for them. Anyone with this page’s address sees each round’s offers once the round opens, and the notes once the negotiation has ended. Neither side’s limit is shown, during the negotiation or after it. <a href="${GITHUB}/blob/main/docs/mcp.md">How it works, in full</a></p>
</section>
<section id="s-live" class="screen" aria-label="Live" hidden></section>
<section id="s-result" class="screen" aria-label="Result" hidden></section>
</div>
</main>
<script type="module" src="${o.script}"></script>
${siteFooter(o)}`;
}
