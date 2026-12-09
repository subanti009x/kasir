"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Bluetooth, CheckCircle2, Download, Loader2, Printer, RefreshCw, X } from "lucide-react";
import { buildAndroidReceiptPrintLayout, buildReceiptPreviewLayout, buildReceiptPrintHTML, buildWebsiteReceiptPrintLayout, buildWindowsReceiptPreviewLayout, createReceiptPdf, readReceiptPrintSettings, type ReceiptData, type StoreInfo } from "@/lib/printReceipt";
import { connectClassicBluetoothPrinter, connectReceiptBluetoothPrinter, connectSelectedReceiptPrinter, disconnectReceiptPrinter, getPreviouslyAuthorizedClassicPrinters, getPreviouslyAuthorizedReceiptPrinters, isWebBluetoothAvailable, isWebSerialBluetoothAvailable, selectClassicBluetoothPrinter, selectReceiptBluetoothPrinter, sendReceiptToBluetoothPrinter, type ConnectedReceiptPrinter, type SelectedReceiptPrinter } from "@/lib/webBluetoothReceiptPrinter";
import { connectAndroidBridgePrinter, disconnectAndroidBridgePrinter, printReceiptThroughAndroidBridge, readAndroidPrinterBridge, type AndroidBridgePrinter, type AndroidBridgeState } from "@/lib/androidPrinterBridge";
import { useFeatures } from "@/lib/useFeatures";
import { useAuth } from "@/lib/auth";

const BLUETOOTH_DEVICE_CACHE_KEY = "portal-kasir-receipt-ble-device-v1";
const WINDOWS_PRINTER_CACHE_KEY = "portal-kasir-windows-printer-cache-v1";

type WindowsPaperSize = { name: string; widthMm: number; printableWidthMm?: number; printableXmm?: number | null; printableYmm?: number | null; printableHeightMm?: number | null; heightMm: number; width: number };
type WindowsPrinter = {
  name: string;
  driver: string;
  status: string;
  workOffline?: boolean | null;
  isDefault: boolean;
  defaultPaperName: string | null;
  paperSizes?: WindowsPaperSize[];
  receiptPaperSizes?: WindowsPaperSize[];
  recommendedPaper: WindowsPaperSize | null;
};
type WindowsPrinterCache = {
  printers: WindowsPrinter[];
  printerName: string;
  paperName: string;
  lastSuccessfulPrinterName: string;
  lastSuccessfulAt: number;
};

function readWindowsPrinterCache(): WindowsPrinterCache | null {
  try {
    const raw = localStorage.getItem(WINDOWS_PRINTER_CACHE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<WindowsPrinterCache>;
    if (!Array.isArray(value.printers)) return null;
    return {
      printers: value.printers.filter((printer): printer is WindowsPrinter => !!printer && typeof printer.name === "string"),
      printerName: typeof value.printerName === "string" ? value.printerName : "",
      paperName: typeof value.paperName === "string" ? value.paperName : "",
      lastSuccessfulPrinterName: typeof value.lastSuccessfulPrinterName === "string" ? value.lastSuccessfulPrinterName : "",
      lastSuccessfulAt: typeof value.lastSuccessfulAt === "number" ? value.lastSuccessfulAt : 0,
    };
  } catch {
    return null;
  }
}

function writeWindowsPrinterCache(update: Partial<WindowsPrinterCache>) {
  try {
    const current = readWindowsPrinterCache();
    localStorage.setItem(WINDOWS_PRINTER_CACHE_KEY, JSON.stringify({
      printers: update.printers ?? current?.printers ?? [],
      printerName: update.printerName ?? current?.printerName ?? "",
      paperName: update.paperName ?? current?.paperName ?? "",
      lastSuccessfulPrinterName: update.lastSuccessfulPrinterName ?? current?.lastSuccessfulPrinterName ?? "",
      lastSuccessfulAt: update.lastSuccessfulAt ?? current?.lastSuccessfulAt ?? 0,
    } satisfies WindowsPrinterCache));
  } catch {
    // Storage may be disabled; printing should still work for this session.
  }
}

function windowsPrinterEndpoint() {
  if (typeof window === "undefined") return "";
  if (window.location.origin === "https://portal-kasir-rsi.vercel.app") {
    return "http://127.0.0.1:3001/local-printers";
  }
  return `${window.location.origin}/local-printers`;
}

function getPaperOptions(printer: WindowsPrinter | undefined): WindowsPaperSize[] {
  if (!printer) return [];
  return printer.receiptPaperSizes?.length ? printer.receiptPaperSizes : printer.paperSizes || [];
}

function getSafeWindowsPaperMetrics(paper: WindowsPaperSize | undefined) {
  if (!paper) return null;
  const paperWidthMm = Math.max(32, Number(paper.widthMm) || 58);
  const reportedWidthMm = Number(paper.printableWidthMm);
  const hasReportedWidth = Number.isFinite(reportedWidthMm) && reportedWidthMm > 24 && reportedWidthMm <= paperWidthMm;
  const defaultRollWidthMm = paperWidthMm >= 54 && paperWidthMm <= 62
    ? 48
    : paperWidthMm >= 76 && paperWidthMm <= 84
      ? 72
      : Math.max(24, paperWidthMm - Math.max(8, paperWidthMm * 0.1));
  const printableWidthMm = Math.min(
    hasReportedWidth ? reportedWidthMm : defaultRollWidthMm,
    defaultRollWidthMm,
  );
  const reportedLeftMm = paper.printableXmm;
  const hasReportedLeft = typeof reportedLeftMm === "number" && Number.isFinite(reportedLeftMm) && reportedLeftMm >= 0;
  const centeredLeftMm = Math.max(0, (paperWidthMm - printableWidthMm) / 2);
  const cappedDriverWidth = hasReportedWidth && reportedWidthMm > printableWidthMm;
  const printableLeftMm = Math.min(
    paperWidthMm - printableWidthMm,
    hasReportedLeft
      ? reportedLeftMm + (cappedDriverWidth ? (reportedWidthMm - printableWidthMm) / 2 : 0)
      : centeredLeftMm,
  );
  return {
    paperWidthMm,
    printableWidthMm,
    printableLeftMm,
    printableRightMm: Math.max(0, paperWidthMm - printableLeftMm - printableWidthMm),
  };
}

function getDevicePrintGuidance(userAgent: string, platform: string, maxTouchPoints: number): string {
  if (/android/i.test(userAgent)) {
    return "Browser ini belum menyediakan akses Bluetooth yang diperlukan. Coba Chrome Android terbaru. Printer Bluetooth klasik perlu dipasangkan di Pengaturan Bluetooth Android; printer BLE dapat dipilih dari halaman ini jika browser mendukung Web Bluetooth.";
  }
  const isAppleMobile = /iphone|ipad|ipod/i.test(userAgent) || (/mac/i.test(platform) && maxTouchPoints > 1);
  if (isAppleMobile) {
    return "Browser iOS belum menyediakan Web Bluetooth untuk pairing dan pencetakan langsung dari website. Gunakan dialog cetak iOS untuk printer yang mendukung AirPrint; printer thermal Bluetooth biasa belum dapat diakses langsung oleh halaman web.";
  }
  return "Browser ini tidak menyediakan akses langsung ke printer lokal. Buka struk lalu pilih printer melalui dialog cetak perangkat.";
}

function removePrinterConnectionListener(printer: ConnectedReceiptPrinter, listener: () => void) {
  if (printer.kind === "ble") printer.device.removeEventListener("gattserverdisconnected", listener);
  else printer.port.removeEventListener("disconnect", listener);
}

export function ReceiptPdfPreview({
  receipt,
  store,
  onClose,
}: {
  receipt: ReceiptData;
  store: StoreInfo;
  onClose: () => void;
}) {
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [mobileDevice, setMobileDevice] = useState(false);
  const [androidDevice, setAndroidDevice] = useState(false);
  const [windowsDevice, setWindowsDevice] = useState(false);
  const [error, setError] = useState("");
  const [printing, setPrinting] = useState(false);
  const [printMessage, setPrintMessage] = useState("");
  const [windowsPrinters, setWindowsPrinters] = useState<WindowsPrinter[]>([]);
  const [selectedWindowsPrinterName, setSelectedWindowsPrinterName] = useState("");
  const [selectedWindowsPaperName, setSelectedWindowsPaperName] = useState("");
  const [windowsPrinterLoading, setWindowsPrinterLoading] = useState(false);
  const [windowsPrintLoading, setWindowsPrintLoading] = useState(false);
  const [windowsPrinterError, setWindowsPrinterError] = useState("");
  const [lastSuccessfulWindowsPrinterName, setLastSuccessfulWindowsPrinterName] = useState("");
  const [lastSuccessfulWindowsPrintAt, setLastSuccessfulWindowsPrintAt] = useState(0);
  const [webBluetoothAvailable, setWebBluetoothAvailable] = useState(false);
  const [webSerialAvailable, setWebSerialAvailable] = useState(false);
  const [bluetoothWidthMm, setBluetoothWidthMm] = useState(48);
  const [bluetoothDeviceName, setBluetoothDeviceName] = useState("");
  const [bluetoothConnected, setBluetoothConnected] = useState(false);
  const [bluetoothTransport, setBluetoothTransport] = useState<"serial" | "ble">("serial");
  const [pendingBluetoothPrinter, setPendingBluetoothPrinter] = useState<SelectedReceiptPrinter | null>(null);
  const [bluetoothBusy, setBluetoothBusy] = useState(false);
  const [bluetoothError, setBluetoothError] = useState("");
  const [androidBridgeState, setAndroidBridgeState] = useState<AndroidBridgeState | null>(null);
  const [androidBridgeSelectedAddress, setAndroidBridgeSelectedAddress] = useState("");
  const [androidBridgeBusy, setAndroidBridgeBusy] = useState(false);
  const [androidBridgeError, setAndroidBridgeError] = useState("");
  const [previewViewport, setPreviewViewport] = useState({ width: 900, height: 650 });
  const previewViewportRef = useRef<HTMLDivElement>(null);
  const bluetoothPrinterRef = useRef<ConnectedReceiptPrinter | null>(null);
  const bluetoothDisconnectListenerRef = useRef<(() => void) | null>(null);
  const selectedWindowsPrinterNameRef = useRef("");
  const { hasFeature, loading: featuresLoading } = useFeatures();
  const { token, user } = useAuth();
  const receiptFormat = hasFeature("FAJAR_CLIENT_RECEIPT") ? "FAJAR_CLIENT" : "DEFAULT";
  const fileName = `Struk-${String(receipt.receiptId || "transaksi").replace(/[^a-zA-Z0-9_-]/g, "-")}.pdf`;
  const selectedWindowsPrinter = windowsPrinters.find((printer) => printer.name === selectedWindowsPrinterName);
  const windowsPaperOptions = getPaperOptions(selectedWindowsPrinter);
  const selectedWindowsPaper = windowsPaperOptions.find((paper) => paper.name === selectedWindowsPaperName);
  const selectedWindowsPrinterConnected = !!selectedWindowsPrinter
    && selectedWindowsPrinter.name === lastSuccessfulWindowsPrinterName
    && lastSuccessfulWindowsPrintAt > 0;
  const windowsPaperMetrics = getSafeWindowsPaperMetrics(selectedWindowsPaper);
  const printerReceiptWidthMm = windowsPaperMetrics?.printableWidthMm;
  const effectiveWidth = mobileDevice && (webBluetoothAvailable || webSerialAvailable)
    ? bluetoothWidthMm
    : windowsDevice && selectedWindowsPaper
      ? printerReceiptWidthMm || selectedWindowsPaper.widthMm
      : (receiptFormat === "FAJAR_CLIENT" ? 48 : readReceiptPrintSettings().paperWidthMm);
  const previewLayout = buildReceiptPreviewLayout(receipt, store, effectiveWidth, receiptFormat);
  const printableLeftMm = windowsPaperMetrics?.printableLeftMm || 0;
  const printableRightMm = windowsPaperMetrics?.printableRightMm || 0;
  const printableTopMm = typeof selectedWindowsPaper?.printableYmm === "number" && Number.isFinite(selectedWindowsPaper.printableYmm)
    ? Math.max(0, selectedWindowsPaper.printableYmm)
    : 0;
  const printableBottomMm = selectedWindowsPaper && typeof selectedWindowsPaper.printableHeightMm === "number" && Number.isFinite(selectedWindowsPaper.printableHeightMm)
    ? Math.max(0, selectedWindowsPaper.heightMm - printableTopMm - selectedWindowsPaper.printableHeightMm)
    : 0;
  const windowsPrintLayout = windowsDevice && selectedWindowsPaper
    ? buildWindowsReceiptPreviewLayout(
      receipt,
      store,
      selectedWindowsPaper.widthMm,
      printerReceiptWidthMm || selectedWindowsPaper.widthMm,
      receiptFormat,
      printableLeftMm,
      printableRightMm,
      printableTopMm,
      printableBottomMm,
    )
    : previewLayout;
  const websitePrintLayout = buildWebsiteReceiptPrintLayout(previewLayout);
  const androidPrintLayout = buildAndroidReceiptPrintLayout(websitePrintLayout);
  const visiblePreviewLayout = androidDevice ? androidPrintLayout : windowsDevice ? windowsPrintLayout : previewLayout;
  const previewFontFamily = windowsDevice ? "ReceiptRoboto, Roboto, Arial, sans-serif" : androidDevice ? "Roboto, Arial, sans-serif" : "'Courier New', Courier, monospace";
  // Size the paper from its width, then let tall receipts scroll. Fitting the
  // entire roll into the viewport made 58 mm receipts look unnaturally tiny.
  const previewScale = Math.max(2, Math.min(8, (previewViewport.width - 64) / visiblePreviewLayout.paperWidthMm));
  const previewPaperWidth = visiblePreviewLayout.paperWidthMm * previewScale;
  const previewPaperHeight = visiblePreviewLayout.paperHeightMm * previewScale;

  const loadWindowsPrinters = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    const cached = readWindowsPrinterCache();
    if (!silent) {
      setWindowsPrinterLoading(true);
      setWindowsPrinterError("");
    }
    try {
      const response = await fetch(windowsPrinterEndpoint(), { cache: "no-store", mode: "cors" });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.status !== "ok" || !Array.isArray(result?.printers)) {
        throw new Error(result?.message || "Daftar printer lokal tidak tersedia.");
      }
      const discovered = result.printers as WindowsPrinter[];
      const preferredPrinterName = selectedWindowsPrinterNameRef.current || cached?.printerName || "";
      const selected = discovered.find((printer) => printer.name === preferredPrinterName)
        || discovered.find((printer) => printer.isDefault)
        || discovered[0];
      const options = getPaperOptions(selected);
      const preferredPaperName = cached?.printerName === selected?.name ? cached.paperName : "";
      const paper = options.find((item) => item.name === preferredPaperName)
        || options.find((item) => item.name === selected?.defaultPaperName)
        || options.find((item) => item.name === selected?.recommendedPaper?.name)
        || options[0];
      selectedWindowsPrinterNameRef.current = selected?.name || "";
      setWindowsPrinters(discovered);
      setSelectedWindowsPrinterName(selectedWindowsPrinterNameRef.current);
      setSelectedWindowsPaperName(paper?.name || "");
      writeWindowsPrinterCache({
        printers: discovered,
        printerName: selectedWindowsPrinterNameRef.current,
        paperName: paper?.name || "",
      });
      if (discovered.length === 0) {
        setWindowsPrinterError("Windows belum melaporkan printer yang terpasang.");
      } else if (!silent) {
        setWindowsPrinterError("");
      }
      if (!silent) setPrintMessage("");
    } catch (reason) {
      // Keep the last known printer and paper visible when a silent background
      // refresh cannot reach the local bridge.
      if (!silent || !cached?.printers.length) {
        setWindowsPrinterError(reason instanceof Error ? reason.message : "Tidak dapat membaca printer di komputer ini.");
      }
    } finally {
      if (!silent) setWindowsPrinterLoading(false);
    }
  }, []);

  function selectWindowsPrinter(name: string) {
    selectedWindowsPrinterNameRef.current = name;
    setSelectedWindowsPrinterName(name);
    setPrintMessage("");
    setWindowsPrinterError("");
    const printer = windowsPrinters.find((item) => item.name === name);
    const options = getPaperOptions(printer);
    const paper = options.find((item) => item.name === printer?.defaultPaperName)
      || options.find((item) => item.name === printer?.recommendedPaper?.name)
      || options[0];
    setSelectedWindowsPaperName(paper?.name || "");
    writeWindowsPrinterCache({ printerName: name, paperName: paper?.name || "", printers: windowsPrinters });
  }

  async function printToWindowsPrinter() {
    if (!selectedWindowsPrinter || !selectedWindowsPaper) {
      setWindowsPrinterError("Pilih printer dan ukuran kertas terlebih dahulu.");
      return;
    }
    setWindowsPrintLoading(true);
    setWindowsPrinterError("");
    setPrintMessage("");
    try {
      const response = await fetch(windowsPrinterEndpoint(), {
        method: "POST",
        mode: "cors",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          action: "print",
          receipt,
          store,
          receiptFormat,
          tenantId: user?.tenantId,
          printerName: selectedWindowsPrinter.name,
          paperSizeName: selectedWindowsPaper.name,
          paperHeightMm: windowsPrintLayout.paperHeightMm,
          layout: windowsPrintLayout,
        }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || result?.status !== "printed") {
        throw new Error(result?.message || "Struk gagal dikirim ke printer.");
      }
      const successfulPrinterName = result.printer || selectedWindowsPrinter.name;
      const printedAt = Date.now();
      setLastSuccessfulWindowsPrinterName(successfulPrinterName);
      setLastSuccessfulWindowsPrintAt(printedAt);
      writeWindowsPrinterCache({
        printers: windowsPrinters,
        printerName: selectedWindowsPrinter.name,
        paperName: selectedWindowsPaper.name,
        lastSuccessfulPrinterName: successfulPrinterName,
        lastSuccessfulAt: printedAt,
      });
      setPrintMessage(`Struk dikirim ke ${successfulPrinterName}.`);
    } catch (reason) {
      if (lastSuccessfulWindowsPrinterName === selectedWindowsPrinter.name) {
        setLastSuccessfulWindowsPrinterName("");
        setLastSuccessfulWindowsPrintAt(0);
        writeWindowsPrinterCache({ lastSuccessfulPrinterName: "", lastSuccessfulAt: 0 });
      }
      setWindowsPrinterError(reason instanceof Error ? reason.message : "Layanan printer lokal tidak dapat dihubungi.");
    } finally {
      setWindowsPrintLoading(false);
    }
  }

  const watchPrinterConnection = useCallback((printer: ConnectedReceiptPrinter) => {
    const onDisconnected = () => {
      if (bluetoothPrinterRef.current !== printer) return;
      bluetoothPrinterRef.current = null;
      setBluetoothConnected(false);
      setBluetoothError("Koneksi printer terputus. Tekan Pairing Devices untuk memilih dan menyambungkan kembali.");
    };
    bluetoothDisconnectListenerRef.current = onDisconnected;
    if (printer.kind === "ble") printer.device.addEventListener("gattserverdisconnected", onDisconnected, { once: true });
    else printer.port.addEventListener("disconnect", onDisconnected, { once: true });
  }, []);

  useEffect(() => {
    const configuredWidth = readReceiptPrintSettings().paperWidthMm;
    setBluetoothWidthMm(receiptFormat === "FAJAR_CLIENT" || configuredWidth <= 62 ? 48 : 72);
  }, [receiptFormat]);

  useEffect(() => {
    const element = previewViewportRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setPreviewViewport({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const mobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent)
      || (/mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);
    setWindowsDevice(!mobile && /windows/i.test(navigator.userAgent));
    const bluetoothAvailable = isWebBluetoothAvailable();
    const serialAvailable = isWebSerialBluetoothAvailable();
    setMobileDevice(mobile);
    setAndroidDevice(/android/i.test(navigator.userAgent));
    setWebBluetoothAvailable(bluetoothAvailable);
    setWebSerialAvailable(serialAvailable);
    setBluetoothTransport(serialAvailable ? "serial" : "ble");
  }, []);

  useEffect(() => {
    if (!androidDevice) return;
    let active = true;
    const syncBridgeStatus = async () => {
      try {
        const state = await readAndroidPrinterBridge();
        if (!active) return;
        setAndroidBridgeState(state);
        setAndroidBridgeSelectedAddress((current) => {
          const connected = state.printers.find((printer) => printer.address === state.printerAddress);
          if (connected) return connected.address;
          if (current && state.printers.some((printer) => printer.address === current)) return current;
          return state.printers[0]?.address || "";
        });
      } catch {
        // A missing bridge is normal until the companion APK service is started.
        // Keep the manual discovery button available without a noisy error on open.
      }
    };
    void syncBridgeStatus();
    const onFocus = () => void syncBridgeStatus();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void syncBridgeStatus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [androidDevice]);

  useEffect(() => {
    if (!windowsDevice) return;
    const cached = readWindowsPrinterCache();
    const cachedPrinter = cached?.printers.find((printer) => printer.name === cached.printerName)
      || cached?.printers.find((printer) => printer.isDefault)
      || cached?.printers[0];
    const cachedPaperOptions = getPaperOptions(cachedPrinter);
    const cachedPaper = cachedPaperOptions.find((paper) => cached?.printerName === cachedPrinter?.name && paper.name === cached?.paperName)
      || cachedPaperOptions.find((paper) => paper.name === cachedPrinter?.defaultPaperName)
      || cachedPaperOptions.find((paper) => paper.name === cachedPrinter?.recommendedPaper?.name)
      || cachedPaperOptions[0];
    if (cached?.printers.length) {
      selectedWindowsPrinterNameRef.current = cachedPrinter?.name || "";
      setWindowsPrinters(cached.printers);
      setSelectedWindowsPrinterName(selectedWindowsPrinterNameRef.current);
      setSelectedWindowsPaperName(cachedPaper?.name || "");
      setLastSuccessfulWindowsPrinterName(cached.lastSuccessfulPrinterName);
      setLastSuccessfulWindowsPrintAt(cached.lastSuccessfulAt);
      setWindowsPrinterLoading(false);
    }
    if (cachedPrinter) {
      writeWindowsPrinterCache({
        printers: cached?.printers || [],
        printerName: cachedPrinter.name,
        paperName: cachedPaper?.name || "",
      });
    }
    const cachedPaperIsValid = !!cachedPaper;
    const recentlyPrintedToCachedPrinter = !!cached?.lastSuccessfulPrinterName
      && cached.lastSuccessfulPrinterName === cachedPrinter?.name
      && cached.lastSuccessfulAt > 0;
    const cachedSetupIsReady = !!cachedPrinter && cachedPaperIsValid && recentlyPrintedToCachedPrinter;
    if (!cachedSetupIsReady) void loadWindowsPrinters({ silent: !!cached?.printers.length });
  }, [windowsDevice, loadWindowsPrinters]);

  useEffect(() => {
    if (!mobileDevice || androidDevice || (!webBluetoothAvailable && !webSerialAvailable)) return;
    let active = true;
    const restoreLastPrinter = async () => {
      try {
        const saved = sessionStorage.getItem(BLUETOOTH_DEVICE_CACHE_KEY);
        if (!saved) return;
        let printer: ConnectedReceiptPrinter | null = null;
        if (saved.startsWith("ble:") && webBluetoothAvailable) {
          const authorized = await getPreviouslyAuthorizedReceiptPrinters();
          const savedDevice = authorized.find((device) => device.id === saved.slice(4));
          if (savedDevice) printer = await connectReceiptBluetoothPrinter(savedDevice);
        } else if (saved === "serial" && webSerialAvailable) {
          const ports = await getPreviouslyAuthorizedClassicPrinters();
          if (ports.length === 1) printer = await connectClassicBluetoothPrinter(ports[0]);
        }
        if (!printer) return;
        if (!active) {
          void disconnectReceiptPrinter(printer);
          return;
        }
        bluetoothPrinterRef.current = printer;
        setBluetoothDeviceName(printer.kind === "ble" ? (printer.device.name || "Printer BLE") : printer.name);
        setBluetoothConnected(true);
        setPendingBluetoothPrinter(null);
        watchPrinterConnection(printer);
        setPrintMessage("Printer tersambung. Tekan Print untuk mencetak struk sesuai preview.");
      } catch {
        // Do not show a repeated detection notice. The user can reconnect from the button.
      }
    };
    void restoreLastPrinter();
    return () => {
      active = false;
    };
  }, [mobileDevice, androidDevice, webBluetoothAvailable, webSerialAvailable, watchPrinterConnection]);

  useEffect(() => () => {
    const printer = bluetoothPrinterRef.current;
    const listener = bluetoothDisconnectListenerRef.current;
    if (printer && listener) removePrinterConnectionListener(printer, listener);
    void disconnectReceiptPrinter(printer);
    bluetoothPrinterRef.current = null;
    bluetoothDisconnectListenerRef.current = null;
  }, []);

  async function selectBluetoothPrinter(transport: "serial" | "ble") {
    setBluetoothBusy(true);
    setBluetoothError("");
    setPrintMessage("");
    try {
      setBluetoothTransport(transport);
      const selection = transport === "serial"
        ? await selectClassicBluetoothPrinter()
        : await selectReceiptBluetoothPrinter();
      const previousListener = bluetoothDisconnectListenerRef.current;
      const previousPrinter = bluetoothPrinterRef.current;
      if (previousPrinter && previousListener) {
        removePrinterConnectionListener(previousPrinter, previousListener);
      }
      if (previousPrinter) await disconnectReceiptPrinter(previousPrinter);
      bluetoothPrinterRef.current = null;
      bluetoothDisconnectListenerRef.current = null;
      setBluetoothConnected(false);
      setPendingBluetoothPrinter(selection);
      setBluetoothDeviceName(selection.kind === "ble" ? (selection.device.name || "Printer BLE") : selection.name);
      try {
        sessionStorage.removeItem(BLUETOOTH_DEVICE_CACHE_KEY);
      } catch { /* optional session cache */ }
      setPrintMessage("Perangkat dipilih. Tekan Connect untuk membuka koneksi printer.");
    } catch (reason) {
      setBluetoothError(reason instanceof Error ? reason.message : "Pencarian printer Bluetooth gagal.");
    } finally {
      setBluetoothBusy(false);
    }
  }

  async function connectSelectedBluetoothPrinter() {
    if (!pendingBluetoothPrinter) {
      setBluetoothError("Tekan Pairing Devices dan pilih printer terlebih dahulu.");
      return;
    }
    setBluetoothBusy(true);
    setBluetoothError("");
    setPrintMessage("");
    try {
      const printer = await connectSelectedReceiptPrinter(pendingBluetoothPrinter);
      bluetoothPrinterRef.current = printer;
      const name = printer.kind === "ble" ? (printer.device.name || "Printer BLE") : printer.name;
      setBluetoothDeviceName(name);
      setBluetoothConnected(true);
      const selectedKey = printer.kind === "ble" ? `ble:${printer.device.id}` : "serial";
      try {
        sessionStorage.setItem(BLUETOOTH_DEVICE_CACHE_KEY, selectedKey);
      } catch { /* optional session cache */ }
      watchPrinterConnection(printer);
      setPrintMessage(`Printer ${name} tersambung. Tekan Print untuk mencetak struk sesuai preview.`);
    } catch (reason) {
      setBluetoothConnected(false);
      setBluetoothError(reason instanceof Error ? reason.message : "Printer Bluetooth tidak dapat dihubungkan.");
    } finally {
      setBluetoothBusy(false);
    }
  }

  async function disconnectBluetoothPrinter() {
    const printer = bluetoothPrinterRef.current;
    if (printer && bluetoothDisconnectListenerRef.current) {
      removePrinterConnectionListener(printer, bluetoothDisconnectListenerRef.current);
    }
    await disconnectReceiptPrinter(printer);
    bluetoothPrinterRef.current = null;
    bluetoothDisconnectListenerRef.current = null;
    try { sessionStorage.removeItem(BLUETOOTH_DEVICE_CACHE_KEY); } catch { /* optional session cache */ }
    setBluetoothConnected(false);
    setPendingBluetoothPrinter(null);
    setBluetoothDeviceName("");
    setBluetoothError("");
    setPrintMessage("Printer diputus dari Portal Kasir.");
  }

  async function printToBluetoothPrinter() {
    const printer = bluetoothPrinterRef.current;
    if (!printer || !bluetoothConnected) {
      setBluetoothConnected(false);
      setBluetoothError("Printer belum terhubung. Pilih printer dan tekan Connect terlebih dahulu.");
      setPrintMessage("");
      return;
    }
    const targetPrinterName = printer.kind === "ble" ? printer.device.name || "printer BLE" : printer.name;
    setPrinting(true);
    setBluetoothError("");
    setPrintMessage("");
    try {
      await sendReceiptToBluetoothPrinter(printer, websitePrintLayout);
      setPrintMessage(`Struk dikirim ke ${targetPrinterName}.`);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Struk gagal dikirim ke printer Bluetooth.";
      setBluetoothError(message);
      setPrintMessage("");
      if ((printer.kind === "ble" && !printer.device.gatt?.connected) || (printer.kind === "serial" && !printer.port.writable)) {
        setBluetoothConnected(false);
      }
    } finally {
      setPrinting(false);
    }
  }

  async function refreshAndroidPrinterBridge() {
    setAndroidBridgeBusy(true);
    setAndroidBridgeError("");
    try {
      const state = await readAndroidPrinterBridge();
      setAndroidBridgeState(state);
      const selected = state.printers.find((printer) => printer.address === state.printerAddress)
        || state.printers.find((printer) => printer.address === androidBridgeSelectedAddress)
        || state.printers[0];
      setAndroidBridgeSelectedAddress(selected?.address || "");
      if (!state.running) setAndroidBridgeError("Bridge merespons, tetapi layanan printer belum aktif. Buka APK pendamping dan aktifkan layanan printer.");
      else if (state.connected) setPrintMessage(`Printer ${state.printerName} terhubung melalui bridge Android.`);
      else if (state.printers.length === 0) setAndroidBridgeError("Belum ada perangkat paired. Pair printer melalui Pengaturan Bluetooth Android, lalu muat ulang daftar.");
    } catch (reason) {
      setAndroidBridgeState(null);
      setAndroidBridgeError(reason instanceof Error ? reason.message : "Printer Bridge Android tidak dapat dihubungi.");
    } finally {
      setAndroidBridgeBusy(false);
    }
  }

  async function connectAndroidPrinter() {
    if (!androidBridgeSelectedAddress) {
      setAndroidBridgeError("Pilih printer paired terlebih dahulu.");
      return;
    }
    setAndroidBridgeBusy(true);
    setAndroidBridgeError("");
    try {
      const connected = await connectAndroidBridgePrinter(androidBridgeSelectedAddress);
      setPrintMessage(`Printer ${connected.printerName} terhubung melalui bridge Android.`);
      await refreshAndroidPrinterBridge();
    } catch (reason) {
      setAndroidBridgeError(reason instanceof Error ? reason.message : "Printer Bluetooth tidak dapat dihubungkan.");
    } finally {
      setAndroidBridgeBusy(false);
    }
  }

  async function disconnectAndroidPrinter() {
    setAndroidBridgeBusy(true);
    setAndroidBridgeError("");
    try {
      await disconnectAndroidBridgePrinter();
      setPrintMessage("Koneksi printer bridge Android diputus.");
      await refreshAndroidPrinterBridge();
    } catch (reason) {
      setAndroidBridgeError(reason instanceof Error ? reason.message : "Koneksi printer tidak dapat diputus.");
    } finally {
      setAndroidBridgeBusy(false);
    }
  }

  async function printToAndroidBridge() {
    setPrinting(true);
    setAndroidBridgeError("");
    setPrintMessage("");
    try {
      const result = await printReceiptThroughAndroidBridge(androidPrintLayout);
      setPrintMessage(`Struk dikirim ke ${result.printerName}.`);
      setAndroidBridgeState((current) => current ? { ...current, connected: true, printerName: result.printerName } : current);
    } catch (reason) {
      setAndroidBridgeError(reason instanceof Error ? reason.message : "Struk gagal dikirim melalui bridge Android.");
      setAndroidBridgeState((current) => current ? { ...current, connected: false } : current);
    } finally {
      setPrinting(false);
    }
  }

  useEffect(() => {
    if (featuresLoading) return;
    let active = true;
    let objectUrl: string | null = null;
    setPdfUrl(null);
    setError("");
    createReceiptPdf(receipt, store, effectiveWidth, receiptFormat)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) {
          setPdfUrl(objectUrl);
        }
        else URL.revokeObjectURL(objectUrl);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : "PDF struk tidak dapat dibuat.");
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [receipt, store, receiptFormat, featuresLoading, effectiveWidth]);

  function printFromDeviceDialog() {
    setPrintMessage("");
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      setPrintMessage("Browser memblokir jendela cetak. Izinkan pop-up untuk situs ini, lalu coba lagi.");
      return;
    }

    let printStarted = false;
    const startPrint = () => {
      if (printStarted || printWindow.closed) return;
      printStarted = true;
      try {
        printWindow.focus();
        printWindow.print();
      } catch {
        setPrintMessage("Dialog cetak tidak dapat dibuka otomatis. Gunakan menu Cetak pada halaman struk yang terbuka.");
      }
    };

    printWindow.document.open();
    printWindow.document.write(buildReceiptPrintHTML(websitePrintLayout, receiptFormat, fileName.replace(/\.pdf$/i, "")));
    printWindow.document.close();
    printWindow.addEventListener("load", startPrint, { once: true });
    window.setTimeout(startPrint, 350);
    setPrintMessage("Dialog cetak dibuka. Pilih printer yang terhubung untuk melanjutkan.");
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/70 p-3 sm:p-6" role="dialog" aria-modal="true" aria-labelledby="receipt-preview-title">
      <section className="flex h-[min(94vh,960px)] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-slate-100 shadow-2xl">
        <header className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <div className="mr-auto flex min-w-0 items-center gap-2">
            <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-teal-50 text-teal-700"><Printer size={18} /></div>
            <div className="min-w-0">
              <h3 id="receipt-preview-title" className="truncate text-sm font-bold text-slate-950">Cetak Struk</h3>
              <p className="truncate text-xs text-slate-500">{fileName} · {receiptFormat === "FAJAR_CLIENT" ? "format khusus Toko Fajar" : "format struk standar"}</p>
            </div>
          </div>
          {pdfUrl && <a href={pdfUrl} download={fileName} className="inline-flex h-9 items-center gap-2 rounded-lg border border-slate-200 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">
            <Download size={15} /> Unduh PDF
          </a>}
          {androidDevice ? androidBridgeState?.connected ? (
            <button type="button" onClick={() => void printToAndroidBridge()} disabled={printing} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50">
              {printing ? <Loader2 size={15} className="animate-spin" /> : <Printer size={15} />}
              {printing ? "Mengirim..." : "Print"}
            </button>
          ) : (
            <button type="button" disabled className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-300 px-3 text-sm font-semibold text-white" title="Hubungkan printer melalui APK pendamping terlebih dahulu">
              <Printer size={15} /> Print
            </button>
          ) : mobileDevice && !androidDevice && (webBluetoothAvailable || webSerialAvailable) && bluetoothConnected ? (
            <button type="button" onClick={() => void printToBluetoothPrinter()} disabled={printing} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50">
              {printing ? <Loader2 size={15} className="animate-spin" /> : <Printer size={15} />}
              {printing ? "Mengirim..." : "Print"}
            </button>
          ) : windowsDevice && selectedWindowsPrinter && selectedWindowsPaper ? (
            <button type="button" onClick={() => void printToWindowsPrinter()} disabled={windowsPrintLoading || windowsPrinterLoading} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50">
              {windowsPrintLoading ? <Loader2 size={15} className="animate-spin" /> : <Printer size={15} />}
              {windowsPrintLoading ? "Mengirim..." : "Print"}
            </button>
          ) : (
            <button type="button" onClick={printFromDeviceDialog} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800">
              <Printer size={15} /> Print
            </button>
          )}
          <button type="button" aria-label="Tutup pengaturan cetak" onClick={onClose} className="grid size-9 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900">
            <X size={19} />
          </button>
        </header>

        {androidDevice && (
          <div className="grid gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-5">
            <div className="min-w-0">
              <p className="inline-flex items-center gap-2 text-sm font-semibold text-slate-800">
                {androidBridgeState?.connected ? <CheckCircle2 size={16} className="text-teal-700" /> : <Bluetooth size={16} className="text-slate-500" />}
                {androidBridgeState?.connected ? `Connected: ${androidBridgeState.printerName}` : "Printer Bridge Android"}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-slate-600">Buka APK pendamping, aktifkan layanan printer, lalu izinkan akses jaringan lokal Chrome. Printer harus sudah paired di Pengaturan Bluetooth Android dan mendukung Bluetooth Classic SPP/ESC/POS.</p>
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:justify-end">
              <a href="intent://open#Intent;scheme=portalkasirprinter;package=id.portalkasir.rsi.printerbridge;end" className="inline-flex h-10 items-center rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">Buka APK pendamping</a>
              <button type="button" onClick={() => void refreshAndroidPrinterBridge()} disabled={androidBridgeBusy} className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                {androidBridgeBusy ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
                {androidBridgeBusy ? "Memeriksa..." : "Cari printer"}
              </button>
            </div>
            {androidBridgeState?.printers.length ? <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
              <label className="min-w-56 flex-1 text-xs font-semibold text-slate-600">
                Printer Bluetooth paired
                <select value={androidBridgeSelectedAddress} onChange={(event) => setAndroidBridgeSelectedAddress(event.target.value)} disabled={androidBridgeBusy || androidBridgeState.connected} className="mt-1 block h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 disabled:bg-slate-100">
                  {androidBridgeState.printers.map((printer: AndroidBridgePrinter) => <option key={printer.address} value={printer.address}>{printer.name}{printer.connected ? " (Connected)" : ""}</option>)}
                </select>
              </label>
              {androidBridgeState.connected ? (
                <button type="button" onClick={() => void disconnectAndroidPrinter()} disabled={androidBridgeBusy || printing} className="mt-4 inline-flex h-10 items-center rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 disabled:opacity-50">Putuskan</button>
              ) : (
                <button type="button" onClick={() => void connectAndroidPrinter()} disabled={androidBridgeBusy} className="mt-4 inline-flex h-10 items-center gap-2 rounded-lg bg-slate-950 px-4 text-sm font-semibold text-white disabled:opacity-50">
                  {androidBridgeBusy ? <Loader2 size={15} className="animate-spin" /> : <Bluetooth size={15} />}
                  Connect
                </button>
              )}
            </div> : null}
            {androidBridgeError && <p role="alert" className="text-xs leading-relaxed text-amber-700 sm:col-span-2">{androidBridgeError}</p>}
            {printMessage && androidBridgeState?.connected && <p role="status" className="text-xs leading-relaxed text-slate-600 sm:col-span-2">{printMessage}</p>}
          </div>
        )}

        {mobileDevice && !androidDevice && (webBluetoothAvailable || webSerialAvailable) ? (
          <div className="grid gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-5">
            <div className="min-w-0">
              <p className="inline-flex items-center gap-2 text-sm font-semibold text-slate-800">
                {bluetoothConnected ? <CheckCircle2 size={16} className="text-teal-700" /> : <Bluetooth size={16} className="text-slate-500" />}
                {bluetoothConnected
                  ? `Terhubung dan siap print: ${bluetoothDeviceName}`
                  : pendingBluetoothPrinter
                    ? `Perangkat dipilih: ${bluetoothDeviceName}`
                    : "Printer Bluetooth belum dipilih"}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-slate-600">
                {webSerialAvailable || webBluetoothAvailable
                    ? bluetoothTransport === "serial"
                      ? "Untuk DP58, pasangkan printer lebih dulu di Pengaturan Bluetooth Android dan nyalakan Bluetooth sebelum membuka Chrome. Pairing Devices menampilkan port Bluetooth SPP yang sudah dipasangkan. Jika daftar kosong, tutup Chrome dari Aplikasi Terbaru, buka lagi, lalu coba ulang."
                      : "Pairing Devices membuka pemindai BLE bawaan browser. Pilih printer yang menyiarkan layanan BLE, lalu tekan Connect."
                  : getDevicePrintGuidance(typeof navigator === "undefined" ? "" : navigator.userAgent, typeof navigator === "undefined" ? "" : navigator.platform, typeof navigator === "undefined" ? 0 : navigator.maxTouchPoints)}
              </p>
            </div>
            {(webSerialAvailable || webBluetoothAvailable) && <label className="block text-xs font-semibold text-slate-600 sm:min-w-44">
              Jenis koneksi
              <select value={bluetoothTransport} onChange={(event) => setBluetoothTransport(event.target.value as "serial" | "ble")} disabled={bluetoothBusy || bluetoothConnected} className="mt-1 block h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 disabled:bg-slate-100">
                {webSerialAvailable && <option value="serial">Bluetooth klasik (SPP) · Android</option>}
                {webBluetoothAvailable && <option value="ble">Bluetooth LE (BLE)</option>}
              </select>
            </label>}
            {(webSerialAvailable || webBluetoothAvailable) && <label className="block text-xs font-semibold text-slate-600 sm:min-w-44">
              Lebar cetak
              <select value={bluetoothWidthMm} onChange={(event) => setBluetoothWidthMm(Number(event.target.value))} className="mt-1 block h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900">
                <option value={48}>58 mm (lebar cetak 48 mm)</option>
                <option value={72}>80 mm (lebar cetak 72 mm)</option>
              </select>
            </label>}
            <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
              {bluetoothConnected ? (
                <button type="button" onClick={disconnectBluetoothPrinter} disabled={bluetoothBusy || printing} className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                  Putuskan
                </button>
              ) : (
                <>
                  {(webSerialAvailable || webBluetoothAvailable) && <button type="button" onClick={() => void selectBluetoothPrinter(bluetoothTransport)} disabled={bluetoothBusy} className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                    {bluetoothBusy ? <Loader2 size={15} className="animate-spin" /> : <Bluetooth size={15} />}
                    {bluetoothBusy ? "Mencari perangkat..." : "Pairing Devices"}
                  </button>}
                  {pendingBluetoothPrinter && <button type="button" onClick={() => void connectSelectedBluetoothPrinter()} disabled={bluetoothBusy} className="inline-flex h-10 items-center gap-2 rounded-lg bg-slate-950 px-4 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50">
                    {bluetoothBusy ? <Loader2 size={15} className="animate-spin" /> : <Bluetooth size={15} />}
                    {bluetoothBusy ? "Menghubungkan..." : "Connect"}
                  </button>}
                  {!webSerialAvailable && !webBluetoothAvailable && <button type="button" disabled className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-200 px-3 text-sm font-semibold text-slate-400" title="Bluetooth langsung tidak tersedia di browser ini">
                    <Bluetooth size={15} /> Pairing Devices tidak tersedia
                  </button>}
                </>
              )}
              {bluetoothError && <p role="alert" className="w-full text-xs leading-relaxed text-amber-700">{bluetoothError}</p>}
              {printMessage && <p role="status" className="w-full text-xs leading-relaxed text-slate-600">{printMessage}</p>}
            </div>
          </div>
        ) : windowsDevice ? (
          <div className="grid gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:px-5">
            <label className="min-w-0 text-xs font-semibold text-slate-600">
              Printer tujuan
              <select value={selectedWindowsPrinterName} onChange={(event) => selectWindowsPrinter(event.target.value)} disabled={windowsPrinterLoading || windowsPrinters.length === 0} className="mt-1 h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm font-normal text-slate-900 disabled:bg-slate-50">
                {windowsPrinters.length === 0 && <option value="">{windowsPrinterLoading ? "Membaca printer..." : "Printer tidak tersedia"}</option>}
                {windowsPrinters.map((printer) => {
                  const recentlyPrinted = printer.name === lastSuccessfulWindowsPrinterName
                    && lastSuccessfulWindowsPrintAt > 0;
                  return <option key={printer.name} value={printer.name}>{printer.name}{printer.isDefault ? " (Default)" : ""}{recentlyPrinted ? " (Connected)" : ""}</option>;
                })}
              </select>
            </label>
            <label className="min-w-0 text-xs font-semibold text-slate-600">
              Ukuran kertas
              <select value={selectedWindowsPaperName} onChange={(event) => {
                const paperName = event.target.value;
                setSelectedWindowsPaperName(paperName);
                writeWindowsPrinterCache({ printerName: selectedWindowsPrinterName, paperName, printers: windowsPrinters });
                setPrintMessage("");
                setWindowsPrinterError("");
              }} disabled={windowsPaperOptions.length === 0} className="mt-1 h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm font-normal text-slate-900 disabled:bg-slate-50">
                {windowsPaperOptions.length === 0 && <option value="">Driver tidak melaporkan ukuran kertas</option>}
                {windowsPaperOptions.map((paper) => <option key={`${paper.name}-${paper.width}`} value={paper.name}>{paper.name} · {paper.widthMm} × {paper.heightMm} mm</option>)}
              </select>
            </label>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs sm:col-span-2">
              <p aria-live="polite" className={windowsPrinterError ? "text-amber-700" : "text-slate-600"}>
                {windowsPrinterError || printMessage || (selectedWindowsPrinterConnected
                  ? `Printer ${selectedWindowsPrinter.name} terhubung.`
                  : selectedWindowsPrinter ? `Siap mencetak ke ${selectedWindowsPrinter.name}.` : windowsPrinterLoading ? "Membaca printer..." : "Daftar printer komputer belum tersedia.")}
              </p>
              {((windowsPrinters.length === 0 && !windowsPrinterLoading) || !!windowsPrinterError) && <div className="flex items-center gap-2">
                <button type="button" onClick={() => void loadWindowsPrinters()} disabled={windowsPrinterLoading} className="inline-flex h-8 items-center gap-1 rounded-md border border-slate-200 px-2 font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50">
                  <RefreshCw size={13} className={windowsPrinterLoading ? "animate-spin" : ""} /> Muat ulang
                </button>
                <button type="button" onClick={printFromDeviceDialog} className="h-8 rounded-md px-2 font-semibold text-teal-700 hover:bg-teal-50">Dialog browser</button>
              </div>}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
            <p className="text-sm font-medium text-slate-700">
              {mobileDevice
                ? getDevicePrintGuidance(navigator.userAgent, navigator.platform, navigator.maxTouchPoints)
                : "Pilih printer yang terhubung di dialog cetak browser. Pengaturan dan ukuran kertas mengikuti printer yang dipilih."}
            </p>
            {printMessage && <p role="status" className="w-full text-xs text-slate-600">{printMessage}</p>}
          </div>
        )}

        <div ref={previewViewportRef} className="min-h-0 w-full flex-1 overflow-auto bg-slate-200 p-4">
            <div className="flex min-h-full min-w-full items-start justify-center py-2">
              <div
                role="img"
                aria-label={`Pratinjau struk pada kertas ${visiblePreviewLayout.paperWidthMm.toFixed(1)} x ${visiblePreviewLayout.paperHeightMm.toFixed(1)} milimeter`}
                className="shrink-0 overflow-hidden bg-white text-black shadow-lg ring-1 ring-black/10"
                style={{
                  width: `${previewPaperWidth}px`,
                  height: `${previewPaperHeight}px`,
                  padding: `${(windowsDevice ? visiblePreviewLayout.paddingTopMm ?? visiblePreviewLayout.paddingMm : visiblePreviewLayout.paddingMm) * previewScale}px ${(windowsDevice ? visiblePreviewLayout.paddingRightMm ?? visiblePreviewLayout.paddingMm : visiblePreviewLayout.paddingMm) * previewScale}px ${(windowsDevice ? visiblePreviewLayout.paddingBottomMm ?? visiblePreviewLayout.paddingMm : visiblePreviewLayout.paddingMm) * previewScale}px ${(windowsDevice ? visiblePreviewLayout.paddingLeftMm ?? visiblePreviewLayout.paddingMm : visiblePreviewLayout.paddingMm) * previewScale}px`,
                  fontFamily: previewFontFamily,
                  WebkitFontSmoothing: androidDevice || windowsDevice ? "antialiased" : undefined,
                  textRendering: windowsDevice ? "geometricPrecision" : undefined,
                }}
              >
                {visiblePreviewLayout.lines.map((line, index) => {
                  const fontSizePx = (line.size || (visiblePreviewLayout.paperWidthMm <= 62 ? (receiptFormat === "FAJAR_CLIENT" ? 8.5 : 8) : (receiptFormat === "FAJAR_CLIENT" ? 10.5 : 9))) * 0.3528 * previewScale;
                  return (
                    <div
                      key={`${index}-${line.text}`}
                      className="flex w-full items-center overflow-hidden"
                      style={{
                        height: `${line.heightMm * previewScale}px`,
                        fontSize: `${fontSizePx}px`,
                        lineHeight: 1,
                        fontWeight: line.bold ? (androidDevice ? 600 : 700) : 400,
                      }}
                    >
                      {line.divider ? (
                        <div className="w-full border-t border-dashed border-black" />
                      ) : line.rightText !== undefined ? (
                        <div className="flex w-full min-w-0 items-center justify-between gap-1 whitespace-pre">
                          <span className="min-w-0 truncate">{line.text}</span>
                          <span className="shrink-0">{line.rightText}</span>
                        </div>
                      ) : (
                        <span
                          className="block w-full whitespace-pre"
                          style={{ textAlign: line.align || "left" }}
                        >
                          {line.text}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
        </div>
        {error && <p role="status" className="border-t border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700">PDF unduhan tidak dapat dibuat. {error}</p>}
      </section>
    </div>
  );
}
