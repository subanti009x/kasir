/**
 * printReceipt.ts
 * ─────────────────────────────────────────────────────────
 * Generates a thermal-receipt–formatted HTML document inside
 * a hidden iframe, then calls window.print() on that iframe
 * so only the receipt is sent to the printer.
 *
 * Works with any printer the OS recognises (USB/network
 * thermal printers like Epson TM-T82, Star TSP, Xprinter, etc.)
 * Targets 80 mm paper width by default.
 */

export interface ReceiptData {
  receiptId: string;
  createdAt: string;
  items: {
    id: string;
    quantity: number;
    subtotal: number;
    unitName?: string;
    product?: { name?: string; sku?: string };
  }[];
  subtotal: number;
  discount?: number;
  tax: number;
  total: number;
  amountPaid: number;
  changeDue: number;
  paymentMethod: string;
  payments?: { id: string; method: string; amount: number }[];
  cashier?: { name?: string };
}

export interface StoreInfo {
  name?: string;
  address?: string;
  phone?: string;
  logo?: string;
}

export interface ReceiptPrintSettings {
  paperWidthMm: number;
  marginMm: number;
  scalePercent: number;
}

export const RECEIPT_PRINT_SETTINGS_KEY = "portal-kasir-receipt-print-settings";
export const DEFAULT_RECEIPT_PRINT_SETTINGS: ReceiptPrintSettings = {
  paperWidthMm: 80,
  marginMm: 2,
  scalePercent: 100,
};

export function readReceiptPrintSettings(): ReceiptPrintSettings {
  if (typeof window === "undefined") return DEFAULT_RECEIPT_PRINT_SETTINGS;
  try {
    const saved = JSON.parse(window.localStorage.getItem(RECEIPT_PRINT_SETTINGS_KEY) || "null");
    if (!saved) return DEFAULT_RECEIPT_PRINT_SETTINGS;
    const clamp = (value: unknown, fallback: number, min: number, max: number) => {
      const numeric = Number(value);
      return Number.isFinite(numeric) ? Math.min(max, Math.max(min, numeric)) : fallback;
    };
    return {
      paperWidthMm: clamp(saved.paperWidthMm, 80, 40, 120),
      marginMm: clamp(saved.marginMm, 2, 0, 10),
      scalePercent: clamp(saved.scalePercent, 100, 70, 130),
    };
  } catch {
    return DEFAULT_RECEIPT_PRINT_SETTINGS;
  }
}

function esc(text: string | undefined | null): string {
  if (!text) return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtCurrency(n: number): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    minimumFractionDigits: 0,
  }).format(n);
}

function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString("id-ID", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function buildReceiptHTML(receipt: ReceiptData, store: StoreInfo, printSettings: ReceiptPrintSettings): string {
  const paperWidthMm = printSettings.paperWidthMm;
  const marginMm = printSettings.marginMm;
  const scale = printSettings.scalePercent / 100;
  const itemRows = receipt.items
    .map(
      (item) => `
      <tr>
        <td class="item-name" colspan="3">${esc(item.product?.name || "Item")}${item.unitName ? ` (${esc(item.unitName)})` : ""}</td>
      </tr>
      <tr>
        <td class="item-detail">${item.quantity} x ${fmtCurrency(item.subtotal / (item.quantity || 1))}</td>
        <td></td>
        <td class="item-price">${fmtCurrency(item.subtotal)}</td>
      </tr>`,
    )
    .join("");

  const paymentRows = receipt.payments?.length
    ? receipt.payments
        .map(
          (p) =>
            `<tr><td colspan="2">${esc(p.method)}</td><td class="val">${fmtCurrency(p.amount)}</td></tr>`,
        )
        .join("")
    : `<tr><td colspan="2">${esc(receipt.paymentMethod)}</td><td class="val">${fmtCurrency(receipt.amountPaid)}</td></tr>`;

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8"/>
<title>Receipt ${esc(receipt.receiptId)}</title>
<style id="receipt-page-size">@page { size: ${paperWidthMm}mm 300mm; margin: 0; }</style>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: ${paperWidthMm}mm;
    font-family: 'Courier New', Courier, monospace;
    font-size: ${12 * scale}px;
    line-height: 1.4;
    color: #000;
    padding: ${marginMm}mm;
  }
  .center { text-align: center; }
  .store-name {
    font-size: ${16 * scale}px;
    font-weight: bold;
    margin-bottom: 2px;
  }
  .store-info {
    font-size: ${11 * scale}px;
    color: #000;
    margin-bottom: 2px;
  }
  .divider {
    border: none;
    border-top: 1px dashed #000;
    margin: 6px 0;
  }
  .receipt-id {
    font-weight: bold;
    font-size: ${13 * scale}px;
  }
  .meta {
    font-size: ${11 * scale}px;
    color: #000;
  }
  table {
    width: 100%;
    border-collapse: collapse;
  }
  .item-name {
    font-weight: bold;
    padding-top: 4px;
    font-size: ${12 * scale}px;
  }
  .item-detail {
    font-size: ${11 * scale}px;
    color: #000;
    padding-left: 8px;
  }
  .item-price {
    text-align: right;
    font-size: ${12 * scale}px;
    white-space: nowrap;
  }
  .totals td {
    padding: ${2 * scale}px 0;
    font-size: ${12 * scale}px;
  }
  .totals .label { text-align: left; }
  .totals .val { text-align: right; white-space: nowrap; }
  .totals .grand { font-size: ${15 * scale}px; font-weight: bold; border-top: 1px dashed #000; padding-top: ${4 * scale}px; }
  .payment-section td {
    font-size: ${11 * scale}px;
    padding: ${1 * scale}px 0;
  }
  .payment-section .val { text-align: right; }
  .footer {
    text-align: center;
    font-size: ${11 * scale}px;
    margin-top: ${8 * scale}px;
    color: #000;
  }
  .footer .thank-you {
    font-size: ${13 * scale}px;
    font-weight: bold;
    color: #000;
    margin-bottom: 2px;
  }
</style>
</head>
<body>
  <!-- Store Header -->
  <div class="center">
    <div class="store-name">${esc(store.name || "Store")}</div>
    ${store.address ? `<div class="store-info">${esc(store.address)}</div>` : ""}
    ${store.phone ? `<div class="store-info">Tel: ${esc(store.phone)}</div>` : ""}
  </div>

  <hr class="divider"/>

  <!-- Receipt Meta -->
  <div>
    <div class="receipt-id">${esc(receipt.receiptId)}</div>
    <div class="meta">${fmtDate(receipt.createdAt)}</div>
    ${receipt.cashier?.name ? `<div class="meta">Kasir: ${esc(receipt.cashier.name)}</div>` : ""}
  </div>

  <hr class="divider"/>

  <!-- Items -->
  <table>
    ${itemRows}
  </table>

  <hr class="divider"/>

  <!-- Totals -->
  <table class="totals">
    <tr>
      <td class="label" colspan="2">Subtotal</td>
      <td class="val">${fmtCurrency(receipt.subtotal)}</td>
    </tr>
    ${receipt.discount ? `<tr><td class="label" colspan="2">Diskon</td><td class="val">-${fmtCurrency(receipt.discount)}</td></tr>` : ""}
    <tr>
      <td class="label" colspan="2">Pajak</td>
      <td class="val">${fmtCurrency(receipt.tax)}</td>
    </tr>
    <tr>
      <td class="grand" colspan="2">TOTAL</td>
      <td class="grand val">${fmtCurrency(receipt.total)}</td>
    </tr>
  </table>

  <hr class="divider"/>

  <!-- Payment -->
  <table class="payment-section">
    ${paymentRows}
    <tr>
      <td colspan="2"><strong>Bayar</strong></td>
      <td class="val"><strong>${fmtCurrency(receipt.amountPaid)}</strong></td>
    </tr>
    <tr>
      <td colspan="2">Kembali</td>
      <td class="val">${fmtCurrency(receipt.changeDue)}</td>
    </tr>
  </table>

  <hr class="divider"/>

  <!-- Footer -->
  <div class="footer">
    <div class="thank-you">Terima Kasih!</div>
    <div>Barang yang sudah dibeli</div>
    <div>tidak dapat dikembalikan</div>
  </div>
  <script>
    function fitReceiptPage() {
      const heightMm = Math.ceil(Math.max(document.body.scrollHeight, document.documentElement.scrollHeight) * 25.4 / 96 + 4);
      document.getElementById("receipt-page-size").textContent = "@page { size: ${paperWidthMm}mm " + heightMm + "mm; margin: 0; }";
    }
    window.addEventListener("load", fitReceiptPage);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitReceiptPage);
  </script>
</body>
</html>`;
}

export type ReceiptPreviewLine = {
  text: string;
  rightText?: string;
  align?: "left" | "center" | "right";
  bold?: boolean;
  divider?: boolean;
  size?: number;
  heightMm: number;
};

export type ReceiptPreviewLayout = {
  paperWidthMm: number;
  paperHeightMm: number;
  paddingMm: number;
  paddingLeftMm?: number;
  paddingRightMm?: number;
  paddingTopMm?: number;
  paddingBottomMm?: number;
  cutGapMm: number;
  lines: ReceiptPreviewLine[];
};

/** A separate immutable layout for browser/system printing. */
export function buildWebsiteReceiptPrintLayout(layout: ReceiptPreviewLayout): ReceiptPreviewLayout {
  return { ...layout, lines: layout.lines.map((line) => ({ ...line })) };
}

/** Android Bridge keeps its own compact one-row footer, separate from website printing. */
export function buildAndroidReceiptPrintLayout(layout: ReceiptPreviewLayout): ReceiptPreviewLayout {
  const labelIndex = layout.lines.findIndex((line) => line.text === "Link:");
  const urlIndex = layout.lines.findIndex((line) => line.text === "bit.ly/portal-kasir-rsi");
  if (labelIndex < 0 || urlIndex < 0) return { ...layout, lines: layout.lines.map((line) => ({ ...line })) };

  const firstFooterIndex = Math.min(labelIndex, urlIndex);
  const footerSource = layout.lines[urlIndex];
  const footerSize = Math.min(7.5, footerSource.size || 8);
  const removedFooterHeightMm = layout.lines[labelIndex].heightMm + footerSource.heightMm;
  const footer: ReceiptPreviewLine = {
    ...footerSource,
    text: "Link: bit.ly/portal-kasir-rsi",
    align: "center",
    size: footerSize,
    heightMm: Math.max(4.8, footerSource.heightMm),
  };
  const lines = layout.lines.filter((_, index) => index !== labelIndex && index !== urlIndex);
  lines.splice(Math.min(firstFooterIndex, lines.length), 0, footer);
  return {
    ...layout,
    paperHeightMm: Math.max(30, layout.paperHeightMm - removedFooterHeightMm + footer.heightMm),
    lines,
  };
}

/** Windows uses the physical roll width while keeping text inside the printer's reported printable area. */
export function buildWindowsReceiptPreviewLayout(
  receipt: ReceiptData,
  store: StoreInfo,
  paperWidthMm: number,
  printableWidthMm: number,
  receiptFormat: "DEFAULT" | "FAJAR_CLIENT" = "DEFAULT",
  unprintableLeftMm = 0,
  unprintableRightMm = 0,
  unprintableTopMm = 0,
  unprintableBottomMm = 0,
): ReceiptPreviewLayout {
  const safePaperWidthMm = Math.max(32, paperWidthMm);
  const safeDriverWidthMm = Math.max(24, Math.min(safePaperWidthMm, printableWidthMm));
  // Some thermal drivers report their printable edge a few dots wider than
  // the actual head. Keep a small per-side guard so right-aligned text stays
  // clear of the cutter edge on different driver models.
  const driverGuardMm = Math.min(1, Math.max(0, (safeDriverWidthMm - 24) / 2));
  const safePrintableWidthMm = safeDriverWidthMm - driverGuardMm * 2;
  const base = buildReceiptPreviewLayout(receipt, store, safePrintableWidthMm, receiptFormat, undefined, 0.52);
  const paddingLeftMm = Math.max(0, unprintableLeftMm) + base.paddingMm + driverGuardMm;
  const paddingRightMm = Math.max(0, unprintableRightMm) + base.paddingMm + driverGuardMm;
  const paddingTopMm = Math.max(0, unprintableTopMm) + base.paddingMm;
  const paddingBottomMm = base.cutGapMm + Math.max(0, unprintableBottomMm);
  const lineHeightMm = base.lines.reduce((height, line) => height + line.heightMm, 0);

  return {
    ...base,
    paperWidthMm: safePaperWidthMm,
    paperHeightMm: Math.max(30, lineHeightMm + paddingTopMm + paddingBottomMm),
    paddingLeftMm,
    paddingRightMm,
    paddingTopMm,
    paddingBottomMm,
  };
}

/** Render the same line layout in a normal HTML document for mobile system printing. */
export function buildReceiptPrintHTML(
  layout: ReceiptPreviewLayout,
  receiptFormat: "DEFAULT" | "FAJAR_CLIENT",
  title: string,
): string {
  const isFajar = receiptFormat === "FAJAR_CLIENT";
  const baseFontSize = isFajar
    ? (layout.paperWidthMm <= 62 ? 8.5 : 10.5)
    : (layout.paperWidthMm <= 62 ? 8 : 9);
  const rows = layout.lines.map((line) => {
    const fontSize = line.size || baseFontSize;
    const content = line.divider
      ? `<span class="divider"></span>`
      : line.rightText !== undefined
        ? `<span class="pair"><span>${esc(line.text)}</span><span>${esc(line.rightText)}</span></span>`
        : `<span class="text" style="text-align:${line.align || "left"}">${esc(line.text)}</span>`;
    const fontWeight = line.bold ? 700 : 400;
    return `<div class="row${line.divider ? " divider-row" : ""}" style="height:${line.heightMm}mm;font-size:${fontSize}pt;font-weight:${fontWeight}">${content}</div>`;
  }).join("");

  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  @page { size: ${layout.paperWidthMm}mm ${layout.paperHeightMm}mm; margin: 0; }
  * { box-sizing: border-box; }
  html, body { width: ${layout.paperWidthMm}mm; min-height: ${layout.paperHeightMm}mm; margin: 0; padding: 0; }
  body { color: #000; background: #fff; font-family: "Courier New", Courier, monospace; }
  .receipt { width: 100%; min-height: ${layout.paperHeightMm}mm; padding: ${layout.paddingMm}mm; overflow: hidden; }
  .row { display: flex; width: 100%; align-items: center; overflow: hidden; line-height: 1; white-space: pre; font-weight: 400; }
  .text, .pair { display: block; width: 100%; overflow: hidden; }
  .pair { display: flex; justify-content: space-between; gap: 1mm; }
  .divider-row { align-items: center; }
  .divider { display: block; width: 100%; border-top: 0.16mm dashed #000; }
  .screen-hint { padding: 12px; color: #475569; font: 14px/1.5 Arial, sans-serif; }
  @media print {
    html, body { margin: 0 !important; padding: 0 !important; }
    .receipt { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .screen-hint { display: none !important; }
  }
</style>
</head>
<body>
  <p class="screen-hint">Jika dialog cetak tidak terbuka otomatis, pilih Cetak dari menu browser.</p>
  <main class="receipt">${rows}</main>
</body>
</html>`;
}

type ReceiptLine = Omit<ReceiptPreviewLine, "heightMm">;

function pdfSafeText(value: string): string {
  return value.replace(/[\u00a0\u202f]/g, " ").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\x20-\x7E]/g, "?");
}

/** Build a real PDF receipt with a thermal-roll width and content-based height. */
export async function createReceiptPdf(
  receipt: ReceiptData,
  store: StoreInfo,
  detectedPaperWidthMm?: number,
  receiptFormat: "DEFAULT" | "FAJAR_CLIENT" = "DEFAULT",
  detectedPaperHeightMm?: number,
): Promise<Blob> {
  const { jsPDF } = await import("jspdf");
  const paperWidthMm = Number.isFinite(detectedPaperWidthMm)
    ? Math.min(120, Math.max(40, Number(detectedPaperWidthMm)))
    : readReceiptPrintSettings().paperWidthMm;
  const layout = buildWebsiteReceiptPrintLayout(
    buildReceiptPreviewLayout(receipt, store, paperWidthMm, receiptFormat, detectedPaperHeightMm),
  );
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: [layout.paperWidthMm, layout.paperHeightMm], compress: true });
  pdf.setTextColor(0, 0, 0);
  pdf.setFont("courier", "normal");
  const isFajar = receiptFormat === "FAJAR_CLIENT";
  const defaultFontSize = layout.paperWidthMm <= 62 ? 8 : 9;
  let y = isFajar ? layout.paddingMm : layout.paddingMm + defaultFontSize * 25.4 / 72;
  for (const line of layout.lines) {
    const size = line.size || defaultFontSize;
    const lineHeightMm = line.heightMm;
    if (line.divider) {
      pdf.setLineDashPattern(isFajar ? [0.8, 0.7] : [0.7, 0.6], 0);
      pdf.setLineWidth(isFajar ? 0.16 : 0.15);
      const dividerY = isFajar ? y + lineHeightMm * 0.55 : y - 1;
      pdf.line(layout.paddingMm, dividerY, layout.paperWidthMm - layout.paddingMm, dividerY);
      pdf.setLineDashPattern([], 0);
    } else if (line.text) {
      pdf.setFont("courier", line.bold ? "bold" : "normal");
      pdf.setFontSize(size);
      const baseline = isFajar ? y + lineHeightMm * 0.82 : y;
      if (line.rightText !== undefined) {
        pdf.text(line.text, layout.paddingMm, baseline, { maxWidth: (layout.paperWidthMm - layout.paddingMm * 2) / 2 });
        pdf.text(line.rightText, layout.paperWidthMm - layout.paddingMm, baseline, { align: "right", maxWidth: (layout.paperWidthMm - layout.paddingMm * 2) / 2 });
      } else {
        pdf.text(line.text, line.align === "center" ? layout.paperWidthMm / 2 : line.align === "right" ? layout.paperWidthMm - layout.paddingMm : layout.paddingMm, baseline, {
        align: line.align || "left",
          maxWidth: layout.paperWidthMm - layout.paddingMm * 2,
        });
      }
    }
    y += lineHeightMm;
  }
  return pdf.output("blob");
}

export function buildReceiptPreviewLayout(
  receipt: ReceiptData,
  store: StoreInfo,
  paperWidthMm: number,
  receiptFormat: "DEFAULT" | "FAJAR_CLIENT" = "DEFAULT",
  detectedPaperHeightMm?: number,
  averageGlyphWidthEm = 0.6,
): ReceiptPreviewLayout {
  const isFajar = receiptFormat === "FAJAR_CLIENT";
  const paddingMm = isFajar ? (paperWidthMm <= 62 ? 3 : 4) : 3;
  const baseSize = isFajar ? (paperWidthMm <= 62 ? 8.5 : 10.5) : (paperWidthMm <= 62 ? 8 : 9);
  const printableWidthMm = paperWidthMm - paddingMm * 2;
  const maxColumns = Math.max(8, Math.floor(printableWidthMm / (baseSize * averageGlyphWidthEm * 25.4 / 72)));
  const lines: ReceiptLine[] = [];
  const addWrapped = (text: string | undefined, options: Pick<ReceiptLine, "align" | "bold" | "size"> = {}) => {
    const safe = pdfSafeText(text || "").trim();
    if (!safe) return;
    const size = options.size || baseSize;
    const columns = Math.max(8, Math.floor(printableWidthMm / (size * averageGlyphWidthEm * 25.4 / 72)));
    let current = "";
    for (const word of safe.split(/\s+/)) {
      let remaining = word;
      while (remaining.length > columns) {
        if (current) { lines.push({ text: current, ...options }); current = ""; }
        lines.push({ text: remaining.slice(0, columns), ...options });
        remaining = remaining.slice(columns);
      }
      if (current && current.length + remaining.length + 1 > columns) {
        lines.push({ text: current, ...options });
        current = remaining;
      } else {
        current = current ? `${current} ${remaining}` : remaining;
      }
    }
    if (current) lines.push({ text: current, ...options });
  };
  const divider = () => lines.push({ text: "-".repeat(maxColumns), divider: true, size: baseSize });
  const addPair = (label: string, value: string, options: Pick<ReceiptLine, "bold" | "size"> = {}) => {
    const safeLabel = pdfSafeText(label);
    const safeValue = pdfSafeText(value);
    const halfColumns = Math.floor(maxColumns / 2);
    if (safeLabel.length <= halfColumns && safeValue.length <= halfColumns) {
      lines.push({ text: safeLabel, rightText: safeValue, ...options });
    } else {
      addWrapped(safeLabel, options);
      lines.push({ text: safeValue, align: "right", ...options });
    }
  };

  let lineHeight: (line: ReceiptLine) => number;
  if (!isFajar) {
    const defaultLineHeight = baseSize * 0.48;
    const addDefaultWrapped = (text: string | undefined, align: ReceiptLine["align"] = "left", bold = false) => {
      const safe = pdfSafeText(text || "").trim();
      if (!safe) return;
      const words = safe.split(/\s+/);
      let current = "";
      for (const word of words) {
        let remaining = word;
        while (remaining.length > maxColumns) {
          if (current) { lines.push({ text: current, align, bold }); current = ""; }
          lines.push({ text: remaining.slice(0, maxColumns), align, bold });
          remaining = remaining.slice(maxColumns);
        }
        if (current && current.length + remaining.length + 1 > maxColumns) {
          lines.push({ text: current, align, bold });
          current = remaining;
        } else current = current ? `${current} ${remaining}` : remaining;
      }
      if (current) lines.push({ text: current, align, bold });
    };
    const addDefaultPair = (label: string, value: string, bold = false) => {
      const safeLabel = pdfSafeText(label);
      const safeValue = pdfSafeText(value);
      if (safeLabel.length + safeValue.length + 1 <= maxColumns) {
        lines.push({ text: `${safeLabel}${" ".repeat(maxColumns - safeLabel.length - safeValue.length)}${safeValue}`, bold });
      } else {
        lines.push({ text: safeLabel, bold });
        lines.push({ text: safeValue, align: "right", bold });
      }
    };
    const defaultDivider = () => lines.push({ text: "-".repeat(maxColumns), divider: true });
    addDefaultWrapped(store.name || "Toko", "center", true);
    addDefaultWrapped(store.address, "center");
    addDefaultWrapped(store.phone, "center");
    defaultDivider();
    addDefaultWrapped(receipt.receiptId, "left", true);
    addDefaultWrapped(fmtDate(receipt.createdAt));
    addDefaultWrapped(receipt.cashier?.name ? `Kasir: ${receipt.cashier.name}` : undefined);
    defaultDivider();
    for (const item of receipt.items) {
      addDefaultWrapped(`${item.product?.name || "Item"}${item.unitName ? ` (${item.unitName})` : ""}`, "left", true);
      const quantity = Number(item.quantity) || 0;
      const unitPrice = quantity ? item.subtotal / quantity : 0;
      const detail = `${quantity} x ${fmtCurrency(unitPrice)}`;
      const price = fmtCurrency(item.subtotal);
      if (detail.length + price.length + 1 <= maxColumns) {
        lines.push({ text: `${detail}${" ".repeat(maxColumns - detail.length - price.length)}${price}`, align: "left" });
      } else {
        lines.push({ text: detail });
        lines.push({ text: price, align: "right" });
      }
    }
    defaultDivider();
    addDefaultPair("Subtotal", fmtCurrency(receipt.subtotal));
    if (receipt.discount) addDefaultPair("Diskon", `-${fmtCurrency(receipt.discount)}`);
    addDefaultPair("Pajak", fmtCurrency(receipt.tax));
    defaultDivider();
    addDefaultPair("TOTAL", fmtCurrency(receipt.total), true);
    defaultDivider();
    const defaultPayments = receipt.payments?.length
      ? receipt.payments
      : [{ id: "payment", method: receipt.paymentMethod, amount: receipt.amountPaid }];
    for (const payment of defaultPayments) addDefaultPair(payment.method, fmtCurrency(payment.amount));
    addDefaultPair("Bayar", fmtCurrency(receipt.amountPaid), true);
    addDefaultPair("Kembali", fmtCurrency(receipt.changeDue));
    defaultDivider();
    addDefaultWrapped("Terima Kasih!", "center", true);
    addDefaultWrapped("Barang yang sudah dibeli", "center");
    addDefaultWrapped("tidak dapat dikembalikan", "center");
    lineHeight = () => defaultLineHeight;
  } else {
  const created = new Date(receipt.createdAt);
  const dateText = Number.isNaN(created.getTime())
    ? receipt.createdAt
    : new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Asia/Jakarta" }).format(created);
  const timeText = Number.isNaN(created.getTime())
    ? ""
    : new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZone: "Asia/Jakarta" }).format(created);
  const cashier = receipt.cashier?.name || "";
  const payments = receipt.payments?.length ? receipt.payments : [{ id: "payment", method: receipt.paymentMethod, amount: receipt.amountPaid }];
  const method = payments.map((payment) => {
    const value = payment.method?.trim() || "Cash";
    if (/^(cash|tunai)$/i.test(value)) return "Cash";
    if (/^qris$/i.test(value)) return "QRIS";
    return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
  }).filter(Boolean).join(" + ") || "Cash";
  const cashierMeta = dateText.length + cashier.length + 1 <= maxColumns;

  // These details belong to the Fajar-only receipt template, not the shared store receipt.
  addWrapped("Toko Fajar", { align: "center", bold: true, size: baseSize + 4 });
  addWrapped("M737+XG5, Panyingkiran Kidul, Kec. Cantigi, Kabupaten Indramayu, Jawa Barat 45258, Indonesia", { align: "center", size: Math.max(8, baseSize - 1) });
  addWrapped("+62 823 93495020", { align: "center", size: Math.max(8, baseSize - 1) });
  divider();
  if (cashierMeta) addPair(dateText, cashier, { size: baseSize });
  else {
    addWrapped(dateText, { size: baseSize });
    if (cashier) addWrapped(cashier, { align: "right", size: baseSize });
  }
  if (timeText) addWrapped(timeText, { size: baseSize });
  addWrapped(`No.${receipt.receiptId}`, { size: baseSize });
  divider();

  for (const item of receipt.items) {
    addWrapped(`${item.product?.name || "Item"}${item.unitName ? ` (${item.unitName})` : ""}`, { bold: true, size: baseSize + 0.5 });
    const quantity = Number(item.quantity) || 0;
    const unitPrice = quantity ? item.subtotal / quantity : 0;
    const quantityText = quantity.toLocaleString("id-ID", { maximumFractionDigits: 2 });
    const unitPriceText = unitPrice.toLocaleString("en-US", { maximumFractionDigits: 0 });
    addPair(`${quantityText} x ${unitPriceText}`, fmtCurrency(item.subtotal), { size: baseSize });
  }
  divider();
  addPair("Total", fmtCurrency(receipt.total), { size: baseSize + 0.5 });
  addPair(`Bayar (${method})`, fmtCurrency(receipt.amountPaid), { size: baseSize + 0.5 });
  addPair("Kembali", fmtCurrency(receipt.changeDue), { size: baseSize + 0.5 });
  // Keep the footer compact and slightly smaller so the URL fits reliably on
  // the 48 mm printable width of narrow thermal rolls.
  const footerSize = Math.min(baseSize, paperWidthMm <= 62 ? 8 : 9.5);
  addWrapped("Link:", { align: "center", size: footerSize });
  addWrapped("bit.ly/portal-kasir-rsi", { align: "center", size: footerSize });
    lineHeight = (line) => line.text === "bit.ly/portal-kasir-rsi"
      ? Math.max(4.4, (line.size || baseSize) * 0.55)
      : Math.max(4.2, (line.size || baseSize) * 0.48);
  }
  const lineContentHeightMm = lines.reduce((height, line) => height + lineHeight(line), 0);
  const cutGapMm = 3;
  // Size the receipt to its content. The selected roll's driver maximum must
  // not add hundreds of millimeters of blank paper to preview or PDF output.
  const topInsetMm = paddingMm + (isFajar ? 0 : baseSize * 25.4 / 72);
  const paperHeightMm = Math.max(30, lineContentHeightMm + topInsetMm + cutGapMm);
  return {
    paperWidthMm,
    paperHeightMm,
    paddingMm,
    cutGapMm,
    lines: lines.map((line) => ({ ...line, heightMm: lineHeight(line) })),
  };
}
