import type { ReceiptPreviewLayout } from "@/lib/printReceipt";
import { buildAndroidReceiptEscPosRaster } from "@/lib/webBluetoothReceiptPrinter";

const BRIDGE_BASE_URL = "http://127.0.0.1:30458";

export type AndroidBridgePrinter = {
  name: string;
  address: string;
  paired: boolean;
  connected: boolean;
};

export type AndroidBridgeState = {
  running: boolean;
  connected: boolean;
  printerName: string;
  printerAddress: string;
  printers: AndroidBridgePrinter[];
};

function bridgeError(error: unknown): Error {
  if (error instanceof TypeError) {
    return new Error("Bridge Android tidak dapat dijangkau. Buka Portal Kasir RSI Printer Bridge, aktifkan layanan printer, lalu izinkan akses jaringan lokal untuk Chrome saat diminta.");
  }
  return error instanceof Error ? error : new Error("Printer Bridge Android tidak merespons.");
}

async function bridgeRequest(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  try {
    const response = await fetch(`${BRIDGE_BASE_URL}${path}`, {
      ...init,
      cache: "no-store",
      mode: "cors",
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok || payload.status === "error") {
      throw new Error(typeof payload.message === "string" ? payload.message : `Printer Bridge merespons HTTP ${response.status}.`);
    }
    return payload;
  } catch (error) {
    throw bridgeError(error);
  }
}

export async function readAndroidPrinterBridge(): Promise<AndroidBridgeState> {
  const health = await bridgeRequest("/health");
  const result = await bridgeRequest("/printers");
  const printers = Array.isArray(result.printers) ? result.printers as AndroidBridgePrinter[] : [];
  return {
    running: health.listening === true,
    connected: result.connected === true,
    printerName: typeof result.printerName === "string" ? result.printerName : "",
    printerAddress: typeof result.printerAddress === "string" ? result.printerAddress : "",
    printers,
  };
}

export async function connectAndroidBridgePrinter(address: string): Promise<{ printerName: string }> {
  const result = await bridgeRequest("/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
  });
  return { printerName: typeof result.printerName === "string" ? result.printerName : "Printer Bluetooth" };
}

export async function disconnectAndroidBridgePrinter(): Promise<void> {
  await bridgeRequest("/disconnect", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function printAndroidBridgeRaster(layout: ReceiptPreviewLayout): Promise<{ printerName: string }> {
  const bytes = buildAndroidReceiptEscPosRaster(layout);
  const result = await bridgeRequest("/print", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataBase64: toBase64(bytes) }),
  });
  return { printerName: typeof result.printerName === "string" ? result.printerName : "Printer Bluetooth" };
}

/**
 * Keep body and footer in one ordered Bridge request. The Android Bridge can
 * acknowledge separate requests before the printer has finished the first
 * stream, which caused the isolated footer job to be omitted on some devices.
 */
export async function printReceiptThroughAndroidBridge(layout: ReceiptPreviewLayout): Promise<{ printerName: string }> {
  return printAndroidBridgeRaster(layout);
}
