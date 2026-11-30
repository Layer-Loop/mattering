/**
 * A term sheet as the demo pages show it: the title, each term, any
 * attachments by name and SHA-256, and the sheet's fingerprint. Used on the
 * server (pages written with the terms already in them) and in the browser
 * (a watched table's terms, once the page has them). No DOM, no imports.
 */
const esc = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export interface ShownSheet {
  title: string;
  product?: { name: string; identifier?: string };
  quantity?: { amount: number; unit: string };
  specification?: string;
  delivery?: string;
  payment?: string;
  priceCovers?: string;
  other?: { label: string; text: string }[];
  attachments?: { name: string; sha256: string }[];
}

/** The inside of a `.terms-sheet` box. `what` names what each offer or bid is, as in "every offer". */
export function termSheetHtml(sheet: ShownSheet, hash: string, what = "every offer"): string {
  const rows: [string, string][] = [];
  if (sheet.product) rows.push(["Product", `${sheet.product.name}${sheet.product.identifier ? ` (${sheet.product.identifier})` : ""}`]);
  if (sheet.quantity) rows.push(["Quantity", `${sheet.quantity.amount} ${sheet.quantity.unit}`]);
  if (sheet.specification) rows.push(["Specification", sheet.specification]);
  if (sheet.delivery) rows.push(["Delivery", sheet.delivery]);
  if (sheet.payment) rows.push(["Payment", sheet.payment]);
  if (sheet.priceCovers) rows.push(["The price covers", sheet.priceCovers]);
  for (const o of sheet.other ?? []) rows.push([o.label, o.text]);
  for (const a of sheet.attachments ?? []) rows.push(["Attached", `${a.name} (SHA-256 ${a.sha256.slice(0, 16)}…)`]);
  return (
    `<h2>The terms</h2><p class="terms-title">${esc(sheet.title)}</p>` +
    (rows.length ? `<dl>${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>` : "") +
    `<p class="small">Fixed before anything was sealed: ${esc(what)} is signed against these exact terms. Fingerprint <span class="mono">${esc(hash.slice(0, 16))}…</span></p>`
  );
}
