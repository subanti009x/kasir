"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bluetooth, CheckCircle2, Download, Loader2, Printer, X } from "lucide-react";
import { buildReceiptPreviewLayout, buildReceiptPrintHTML, createReceiptPdf, readReceiptPrintSettings, type ReceiptData, type StoreInfo } from "@/lib/printReceipt";
import { connectClassicBluetoothPrinter, connectReceiptBluetoothPrinter, connectSelectedReceiptPrinter, disconnectReceiptPrinter, getPreviouslyAuthorizedClassicPrinters, getPreviouslyAuthorizedReceiptPrinters, isWebBluetoothAvailable, isWebSerialBluetoothAvailable, selectClassicBluetoothPrinter, selectReceiptBluetoothPrinter, sendReceiptToBluetoothPrinter, testReceiptPrinterConnection, type ConnectedReceiptPrinter, type SelectedReceiptPrinter } from "@/lib/webBluetoothReceiptPrinter";
import { useFeatures } from "@/lib/useFeatures";
import { useAuth } from "@/lib/auth";

type ReceiptPaper = { name: string; widthMm: number; heightMm: number };
type LocalPrinter = {
  name: string;
  isDefault: boolean;
  receiptPaperSizes: ReceiptPaper[];
  recommendedPaper: ReceiptPaper | null;
};
type LocalPrinterResponse = { printers?: LocalPrinter[]; message?: string };
type LoopbackPermissionState = PermissionState | "unsupported";
type CachedPrinterSelection = {
  printers: LocalPrinter[];
  printerName: string;
  paperName: string;
  savedAt: number;
};

const PRODUCTION_APP_ORIGIN = "https://portal-kasir-rsi.vercel.app";
const LOCAL_PRINTER_BRIDGE_URL = "http://127.0.0.1:3001/local-printers";
const PRINTER_CACHE_KEY = "portal-kasir-receipt-printers-v1";
const PRINTER_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const BLUETOOTH_DEVICE_CACHE_KEY = "portal-kasir-receipt-ble-device-v1";
const BLUETOOTH_READY_CACHE_KEY = "portal-kasir-receipt-ble-ready-v1";
const LOOPBACK_DENIED_MESSAGE = "Akses printer lokal diblokir browser. Buka ikon di kiri alamat situs → Pengaturan situs → Apps on device atau Loopback network → Izinkan. Setelah itu muat ulang halaman dan tekan Coba Lagi / Izinkan Printer.";
const LOOPBACK_PROMPT_MESSAGE = "Tekan Coba Lagi / Izinkan Printer untuk menghubungkan aplikasi ke layanan printer di komputer ini.";
const LOOPBACK_RETRY_MESSAGE = "Tidak dapat terhubung ke layanan printer lokal. Pastikan Portal Kasir RSI lokal berjalan. Jika izin pernah ditolak, aktifkan Apps on device atau Loopback network di Pengaturan situs browser, lalu coba lagi.";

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

async function getLoopbackPermissionState(): Promise<LoopbackPermissionState> {
  if (!navigator.permissions?.query) return "unsupported";
  try {
    const status = await navigator.permissions.query(
      { name: "loopback-network" } as unknown as PermissionDescriptor,
    );
    return status.state;
  } catch {
    // Browsers that do not expose this permission still get a user-initiated
    // connection attempt, which can trigger their native permission prompt.
    return "unsupported";
  }
}

async function fetchLocalPrinterList(endpoint: string): Promise<LocalPrinterResponse> {
  const requestOptions = {
    cache: "no-store",
    mode: "cors",
    credentials: "omit",
    ...(endpoint === LOCAL_PRINTER_BRIDGE_URL ? { targetAddressSpace: "loopback" } : {}),
  } as RequestInit;
  const response = await fetch(endpoint, requestOptions);
  const result = await response.json().catch(() => ({})) as LocalPrinterResponse;
  if (!response.ok) throw new Error(result.message || "Daftar printer lokal tidak tersedia.");
  return result;
}

function readCachedPrinterSelection(): CachedPrinterSelection | null {
  try {
    const raw = sessionStorage.getItem(PRINTER_CACHE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as CachedPrinterSelection;
    const printers = Array.isArray(value.printers)
      ? value.printers.filter((printer) => typeof printer?.name === "string" && printer.receiptPaperSizes?.length)
      : [];
    if (!printers.length || !Number.isFinite(value.savedAt) || Date.now() - value.savedAt > PRINTER_CACHE_MAX_AGE_MS) {
      return null;
    }
    const selectedPrinter = printers.find((printer) => printer.name === value.printerName)
      || printers.find((printer) => printer.isDefault && printer.recommendedPaper)
      || printers[0];
    const selectedPaper = selectedPrinter.receiptPaperSizes.find((paper) => paper.name === value.paperName)
      || selectedPrinter.recommendedPaper
      || selectedPrinter.receiptPaperSizes[0];
    if (!selectedPaper) return null;
    return { ...value, printers, printerName: selectedPrinter.name, paperName: selectedPaper.name };
  } catch {
    return null;
  }
}

function writeCachedPrinterSelection(printers: LocalPrinter[], printerName: string, paperName: string) {
  if (!printers.length || !printerName || !paperName) return;
  try {
    sessionStorage.setItem(PRINTER_CACHE_KEY, JSON.stringify({ printers, printerName, paperName, savedAt: Date.now() }));
  } catch {
    // Browser storage can be unavailable in private or restricted sessions.
  }
}

function clearCachedPrinterSelection() {
  try {
    sessionStorage.removeItem(PRINTER_CACHE_KEY);
  } catch {
    // Clearing an unavailable browser cache is best-effort.
  }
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
  const [error, setError] = useState("");
  const [printers, setPrinters] = useState<LocalPrinter[]>([]);
  const [printerName, setPrinterName] = useState("");
  const [paperName, setPaperName] = useState("");
  const [printerDetectionDone, setPrinterDetectionDone] = useState(false);
  const [printerCacheChecked, setPrinterCacheChecked] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [printMessage, setPrintMessage] = useState("");
  const [printerServiceError, setPrinterServiceError] = useState("");
  const [printerServiceUrl, setPrinterServiceUrl] = useState("/local-printers");
  const [productionHosted, setProductionHosted] = useState(false);
  const [localBridgeSupported, setLocalBridgeSupported] = useState(false);
  const [webBluetoothAvailable, setWebBluetoothAvailable] = useState(false);
  const [webSerialAvailable, setWebSerialAvailable] = useState(false);
  const [bluetoothWidthMm, setBluetoothWidthMm] = useState(48);
  const [bluetoothDeviceName, setBluetoothDeviceName] = useState("");
  const [bluetoothConnected, setBluetoothConnected] = useState(false);
  const [bluetoothTransport, setBluetoothTransport] = useState<"serial" | "ble">("serial");
  const [pendingBluetoothPrinter, setPendingBluetoothPrinter] = useState<SelectedReceiptPrinter | null>(null);
  const [bluetoothPrinterType, setBluetoothPrinterType] = useState<"unknown" | "thermal-escpos" | "other">("unknown");
  const [bluetoothTestSent, setBluetoothTestSent] = useState(false);
  const [bluetoothTestConfirmed, setBluetoothTestConfirmed] = useState(false);
  const [bluetoothBusy, setBluetoothBusy] = useState(false);
  const [bluetoothError, setBluetoothError] = useState("");
  const [loopbackPermissionState, setLoopbackPermissionState] = useState<LoopbackPermissionState>("unsupported");
  const [previewViewport, setPreviewViewport] = useState({ width: 900, height: 650 });
  const previewViewportRef = useRef<HTMLDivElement>(null);
  const printerSelectionRef = useRef({ printerName: "", paperName: "" });
  const printerWasDetectedRef = useRef(false);
  const bluetoothPrinterRef = useRef<ConnectedReceiptPrinter | null>(null);
  const bluetoothDisconnectListenerRef = useRef<(() => void) | null>(null);
  const { hasFeature, loading: featuresLoading } = useFeatures();
  const { token, user } = useAuth();
  const bluetoothReady = bluetoothConnected && bluetoothPrinterType === "thermal-escpos" && bluetoothTestSent && bluetoothTestConfirmed;
  const receiptFormat = hasFeature("FAJAR_CLIENT_RECEIPT") ? "FAJAR_CLIENT" : "DEFAULT";
  const fileName = `Struk-${String(receipt.receiptId || "transaksi").replace(/[^a-zA-Z0-9_-]/g, "-")}.pdf`;
  const selectedPrinter = printers.find((printer) => printer.name === printerName) || null;
  const selectedPaper = selectedPrinter?.receiptPaperSizes.find((paper) => paper.name === paperName)
    || selectedPrinter?.recommendedPaper
    || null;
  // Long forms from narrow thermal printers describe paper capacity. Keep the
  // receipt page at content height so 210/297/3276 mm forms add no blank tail.
  const receiptPaperHeightMm = selectedPaper
    && (selectedPaper.widthMm > 80 || selectedPaper.heightMm < 150)
    ? selectedPaper.heightMm
    : undefined;
  const effectiveWidth = selectedPaper?.widthMm ?? (mobileDevice && (webBluetoothAvailable || webSerialAvailable)
    ? bluetoothWidthMm
    : (receiptFormat === "FAJAR_CLIENT" ? 48 : readReceiptPrintSettings().paperWidthMm));
  const previewLayout = useMemo(
    () => buildReceiptPreviewLayout(receipt, store, effectiveWidth, receiptFormat, receiptPaperHeightMm),
    [receipt, store, effectiveWidth, receiptFormat, receiptPaperHeightMm],
  );
  // Size the paper from its width, then let tall receipts scroll. Fitting the
  // entire roll into the viewport made 58 mm receipts look unnaturally tiny.
  const previewScale = Math.max(2, Math.min(8, (previewViewport.width - 64) / previewLayout.paperWidthMm));
  const previewPaperWidth = previewLayout.paperWidthMm * previewScale;
  const previewPaperHeight = previewLayout.paperHeightMm * previewScale;

  const watchPrinterConnection = useCallback((printer: ConnectedReceiptPrinter) => {
    const onDisconnected = () => {
      if (bluetoothPrinterRef.current !== printer) return;
      bluetoothPrinterRef.current = null;
      setBluetoothConnected(false);
      setBluetoothTestSent(false);
      setBluetoothTestConfirmed(false);
      try { sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY); } catch { /* optional session cache */ }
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

  const applyPrinterList = useCallback((result: LocalPrinterResponse) => {
    const supported = (Array.isArray(result.printers) ? result.printers : [])
      .filter((printer) => printer.receiptPaperSizes?.length);
    setPrinters(supported);
    const preferred = supported.find((printer) => printer.isDefault && printer.recommendedPaper) || supported[0];
    const selected = supported.find((printer) => printer.name === printerSelectionRef.current.printerName) || preferred;
    const paper = selected?.receiptPaperSizes.find((item) => item.name === printerSelectionRef.current.paperName)
      || selected?.recommendedPaper
      || selected?.receiptPaperSizes[0];
    if (selected && paper) {
      printerSelectionRef.current = { printerName: selected.name, paperName: paper.name };
      printerWasDetectedRef.current = true;
      setPrinterName(selected.name);
      setPaperName(paper.name);
      setPrinterServiceError("");
      writeCachedPrinterSelection(supported, selected.name, paper.name);
    } else {
      printerSelectionRef.current = { printerName: "", paperName: "" };
      printerWasDetectedRef.current = false;
      clearCachedPrinterSelection();
      setPrinterServiceError(result.message || "Belum ada printer dengan ukuran kertas struk yang terdeteksi.");
    }
  }, []);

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
    let active = true;
    const hosted = window.location.origin === PRODUCTION_APP_ORIGIN;
    const windowsBrowser = /Windows/i.test(navigator.userAgent);
    const mobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent)
      || (/mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);
    const bluetoothAvailable = isWebBluetoothAvailable();
    const serialAvailable = isWebSerialBluetoothAvailable();
    const endpoint = hosted
      ? LOCAL_PRINTER_BRIDGE_URL
      : "/local-printers";
    const cached = windowsBrowser ? readCachedPrinterSelection() : null;
    const hasCachedPrinter = !!cached;
    setPrinterCacheChecked(true);
    setProductionHosted(hosted);
    setLocalBridgeSupported(windowsBrowser);
    setMobileDevice(mobile);
    setWebBluetoothAvailable(bluetoothAvailable);
    setWebSerialAvailable(serialAvailable);
    setBluetoothTransport(serialAvailable ? "serial" : "ble");
    setPrinterServiceUrl(endpoint);
    setPrinterDetectionDone(hasCachedPrinter);
    setPrinterServiceError("");
    if (cached) {
      printerSelectionRef.current = { printerName: cached.printerName, paperName: cached.paperName };
      printerWasDetectedRef.current = true;
      setPrinters(cached.printers);
      setPrinterName(cached.printerName);
      setPaperName(cached.paperName);
    } else {
      printerWasDetectedRef.current = false;
      setPrinters([]);
      setPrinterName("");
      setPaperName("");
    }

    if (!windowsBrowser) {
      setPrinterServiceError(bluetoothAvailable || serialAvailable ? "" : getDevicePrintGuidance(navigator.userAgent, navigator.platform, navigator.maxTouchPoints));
      setPrinterDetectionDone(true);
      return () => { active = false; };
    }

    const loadPrinters = () => {
      void fetchLocalPrinterList(endpoint)
        .then((result) => {
          if (active) applyPrinterList(result);
        })
        .catch(async (reason: unknown) => {
          if (!active) return;
          const permission = hosted ? await getLoopbackPermissionState() : "unsupported";
          if (!active) return;
          setLoopbackPermissionState(permission);
          if (permission === "denied") {
            setPrinters([]);
            setPrinterName("");
            setPaperName("");
            setPrinterServiceError(LOOPBACK_DENIED_MESSAGE);
          } else if (!hasCachedPrinter) {
            setPrinters([]);
            setPrinterServiceError(`${LOOPBACK_RETRY_MESSAGE} ${reason instanceof Error ? reason.message : ""}`.trim());
          }
        })
        .finally(() => {
          if (active) setPrinterDetectionDone(true);
        });
    };

    if (hosted && !windowsBrowser) {
      setPrinterDetectionDone(true);
    } else if (hosted) {
      void getLoopbackPermissionState().then((permission) => {
        if (!active) return;
        setLoopbackPermissionState(permission);
        if (permission === "granted" || (permission === "unsupported" && hasCachedPrinter)) {
          // A cached successful selection means this browser already reached
          // the local bridge. On browsers that do not expose permission state,
          // quietly revalidate it instead of showing the first-run prompt.
          loadPrinters();
        } else {
          setPrinters([]);
          setPrinterName("");
          setPaperName("");
          setPrinterServiceError(permission === "denied" ? LOOPBACK_DENIED_MESSAGE : LOOPBACK_PROMPT_MESSAGE);
          setPrinterDetectionDone(true);
        }
      });
    } else {
      // Same-origin local development does not need a browser permission prompt.
      loadPrinters();
    }

    return () => { active = false; };
  }, [applyPrinterList]);

  useEffect(() => {
    if (!mobileDevice || (!webBluetoothAvailable && !webSerialAvailable)) return;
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
        const previouslyConfirmed = sessionStorage.getItem(BLUETOOTH_READY_CACHE_KEY) === saved;
        setBluetoothPrinterType(previouslyConfirmed ? "thermal-escpos" : "unknown");
        setBluetoothTestSent(previouslyConfirmed);
        setBluetoothTestConfirmed(previouslyConfirmed);
        setPendingBluetoothPrinter(null);
        watchPrinterConnection(printer);
      } catch {
        // Do not show a repeated detection notice. The user can reconnect from the button.
      }
    };
    void restoreLastPrinter();
    return () => {
      active = false;
    };
  }, [mobileDevice, webBluetoothAvailable, webSerialAvailable, watchPrinterConnection]);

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
      setBluetoothTestSent(false);
      setBluetoothTestConfirmed(false);
      setBluetoothPrinterType("unknown");
      setPendingBluetoothPrinter(selection);
      setBluetoothDeviceName(selection.kind === "ble" ? (selection.device.name || "Printer BLE") : selection.name);
      try {
        sessionStorage.removeItem(BLUETOOTH_DEVICE_CACHE_KEY);
        sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY);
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
      setBluetoothTestSent(false);
      setBluetoothTestConfirmed(false);
      setBluetoothPrinterType("unknown");
      const selectedKey = printer.kind === "ble" ? `ble:${printer.device.id}` : "serial";
      try {
        sessionStorage.setItem(BLUETOOTH_DEVICE_CACHE_KEY, selectedKey);
        sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY);
      } catch { /* optional session cache */ }
      watchPrinterConnection(printer);
      setPrintMessage(`Koneksi ${name} terbuka. Lanjutkan dengan Uji Koneksi Printer.`);
    } catch (reason) {
      setBluetoothConnected(false);
      setBluetoothError(reason instanceof Error ? reason.message : "Printer Bluetooth tidak dapat dihubungkan.");
    } finally {
      setBluetoothBusy(false);
    }
  }

  async function runBluetoothConnectionTest() {
    const printer = bluetoothPrinterRef.current;
    if (!printer) {
      setBluetoothConnected(false);
      setBluetoothError("Hubungkan printer Bluetooth terlebih dahulu.");
      return;
    }
    setBluetoothBusy(true);
    setBluetoothError("");
    setBluetoothTestSent(false);
    setBluetoothTestConfirmed(false);
    try { sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY); } catch { /* optional session cache */ }
    try {
      await testReceiptPrinterConnection(printer);
      setBluetoothTestSent(true);
      setPrintMessage("Perintah uji sudah dikirim. Periksa apakah tulisan UJI KONEKSI PRINTER keluar dari printer.");
    } catch (reason) {
      setBluetoothError(reason instanceof Error ? reason.message : "Uji koneksi printer gagal.");
    } finally {
      setBluetoothBusy(false);
    }
  }

  function confirmBluetoothTest(confirmed: boolean) {
    setBluetoothTestConfirmed(confirmed);
    const readyKey = bluetoothPrinterRef.current?.kind === "ble"
      ? `ble:${bluetoothPrinterRef.current.device.id}`
      : bluetoothPrinterRef.current ? "serial" : "";
    try {
      if (confirmed && bluetoothTestSent && bluetoothPrinterType === "thermal-escpos" && readyKey) {
        sessionStorage.setItem(BLUETOOTH_READY_CACHE_KEY, readyKey);
      } else {
        sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY);
      }
    } catch { /* optional session cache */ }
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
    try { sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY); } catch { /* optional session cache */ }
    setBluetoothConnected(false);
    setPendingBluetoothPrinter(null);
    setBluetoothTestSent(false);
    setBluetoothTestConfirmed(false);
    setBluetoothDeviceName("");
    setBluetoothError("");
    setPrintMessage("Printer diputus dari Portal Kasir.");
  }

  async function printToBluetoothPrinter() {
    const printer = bluetoothPrinterRef.current;
    if (!printer || !bluetoothReady) {
      setBluetoothConnected(false);
      setBluetoothError("Selesaikan uji koneksi dan konfirmasi printer thermal ESC/POS terlebih dahulu.");
      return;
    }
    setPrinting(true);
    setBluetoothError("");
    setPrintMessage("");
    try {
      await sendReceiptToBluetoothPrinter(printer, previewLayout);
      setPrintMessage(`Struk berhasil dikirim ke ${printer.kind === "ble" ? printer.device.name || "printer BLE" : printer.name}.`);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "Struk gagal dikirim ke printer Bluetooth.";
      setBluetoothError(message);
      setPrintMessage("");
      if ((printer.kind === "ble" && !printer.device.gatt?.connected) || (printer.kind === "serial" && !printer.port.writable)) {
        setBluetoothConnected(false);
        setBluetoothTestSent(false);
        setBluetoothTestConfirmed(false);
        try { sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY); } catch { /* optional session cache */ }
      }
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
    createReceiptPdf(receipt, store, effectiveWidth, receiptFormat, receiptPaperHeightMm)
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
  }, [receipt, store, receiptFormat, featuresLoading, effectiveWidth, receiptPaperHeightMm]);

  async function requestPrinterAccessAgain() {
    if (!localBridgeSupported) return;
    if (!printerWasDetectedRef.current) setPrinterDetectionDone(false);
    setPrinterServiceError("");
    setPrintMessage("");

    try {
      // Start the loopback request directly from the button click. Chromium can
      // show its native permission prompt only for this explicit user action.
      const result = await fetchLocalPrinterList(printerServiceUrl);
      applyPrinterList(result);
      if (productionHosted) setLoopbackPermissionState(await getLoopbackPermissionState());
    } catch (reason) {
      const permission = productionHosted ? await getLoopbackPermissionState() : "unsupported";
      setLoopbackPermissionState(permission);
      setPrinters([]);
      setPrinterName("");
      setPaperName("");
      setPrinterServiceError(permission === "denied"
        ? LOOPBACK_DENIED_MESSAGE
        : `${LOOPBACK_RETRY_MESSAGE} ${reason instanceof Error ? reason.message : ""}`.trim());
    } finally {
      setPrinterDetectionDone(true);
    }
  }

  async function printToSelectedPrinter() {
    if (!selectedPrinter || !selectedPaper) return;
    setPrinting(true);
    setPrintMessage("");
    try {
      const printRequestOptions = {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        ...(printerServiceUrl === LOCAL_PRINTER_BRIDGE_URL ? { targetAddressSpace: "loopback" } : {}),
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          printerName: selectedPrinter.name,
          paperSizeName: selectedPaper.name,
          paperHeightMm: receiptPaperHeightMm,
          receipt,
          store,
          receiptFormat,
          tenantId: user?.tenantId,
        }),
      } as RequestInit;
      const response = await fetch(printerServiceUrl, printRequestOptions);
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "Struk gagal dikirim ke printer.");
      setPrintMessage(`Struk dikirim ke ${result.printer}. Panjang cetak ${result.receiptHeightMm} mm.`);
    } catch (reason) {
      setPrintMessage(reason instanceof Error ? reason.message : "Struk gagal dicetak.");
    } finally {
      setPrinting(false);
    }
  }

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
    printWindow.document.write(buildReceiptPrintHTML(previewLayout, receiptFormat, fileName.replace(/\.pdf$/i, "")));
    printWindow.document.close();
    printWindow.addEventListener("load", startPrint, { once: true });
    window.setTimeout(startPrint, 350);
    setPrintMessage("Membuka dialog cetak perangkat...");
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
          {localBridgeSupported ? (
            <button type="button" onClick={() => void printToSelectedPrinter()} disabled={printing || !printerDetectionDone || !selectedPrinter || !selectedPaper} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50">
              {printing ? <Loader2 size={15} className="animate-spin" /> : <Printer size={15} />}
              {printing ? "Mengirim..." : "Print"}
            </button>
          ) : mobileDevice && (webBluetoothAvailable || webSerialAvailable) ? (
            <button type="button" onClick={() => void printToBluetoothPrinter()} disabled={printing || !bluetoothReady} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50">
              {printing ? <Loader2 size={15} className="animate-spin" /> : <Printer size={15} />}
              {printing ? "Mengirim..." : "Print"}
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

        {!printerCacheChecked ? null : mobileDevice ? (
          <div className="grid gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-5">
            <div className="min-w-0">
              <p className="inline-flex items-center gap-2 text-sm font-semibold text-slate-800">
                {bluetoothReady ? <CheckCircle2 size={16} className="text-teal-700" /> : <Bluetooth size={16} className={bluetoothConnected ? "text-amber-600" : "text-slate-500"} />}
                {bluetoothReady
                  ? `Siap print: ${bluetoothDeviceName}`
                  : bluetoothConnected
                    ? `Terhubung, perlu uji: ${bluetoothDeviceName}`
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
                <>
                  <button type="button" onClick={disconnectBluetoothPrinter} disabled={bluetoothBusy || printing} className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                    Putuskan
                  </button>
                  <label className="block min-w-56 text-xs font-semibold text-slate-600">
                    Konfirmasi jenis printer
                    <select value={bluetoothPrinterType} onChange={(event) => {
                      setBluetoothPrinterType(event.target.value as "unknown" | "thermal-escpos" | "other");
                      setBluetoothTestConfirmed(false);
                      try { sessionStorage.removeItem(BLUETOOTH_READY_CACHE_KEY); } catch { /* optional session cache */ }
                    }} disabled={bluetoothBusy} className="mt-1 block h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900">
                      <option value="unknown">Pilih jenis printer</option>
                      <option value="thermal-escpos">Printer thermal dengan ESC/POS</option>
                      <option value="other">Jenis lain / belum diketahui</option>
                    </select>
                  </label>
                  <button type="button" onClick={() => void runBluetoothConnectionTest()} disabled={bluetoothBusy || printing} className="inline-flex h-10 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50">
                    {bluetoothBusy ? <Loader2 size={15} className="animate-spin" /> : <Printer size={15} />}
                    {bluetoothBusy ? "Mengirim uji..." : "Uji Koneksi Printer"}
                  </button>
                  <label className="flex min-h-10 items-center gap-2 rounded-lg border border-slate-200 px-3 text-xs text-slate-700">
                    <input type="checkbox" checked={bluetoothTestConfirmed} onChange={(event) => confirmBluetoothTest(event.target.checked)} disabled={!bluetoothTestSent || bluetoothPrinterType !== "thermal-escpos" || bluetoothBusy} className="size-4 accent-teal-700" />
                    Saya melihat tulisan uji tercetak dengan jelas
                  </label>
                </>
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
              {bluetoothConnected && !bluetoothTestSent && <p className="w-full text-xs text-slate-600">Koneksi terbuka. Jalankan uji cetak sebelum mengaktifkan Print.</p>}
              {bluetoothConnected && bluetoothPrinterType === "unknown" && <p className="w-full text-xs text-slate-600">Pilih jenis printer berdasarkan spesifikasi perangkat. Aplikasi tidak selalu dapat membaca model printer dari Bluetooth.</p>}
              {bluetoothConnected && bluetoothPrinterType === "other" && <p className="w-full text-xs text-amber-700">Pencetakan langsung melalui web hanya diaktifkan untuk printer thermal ESC/POS. Pilih jenis yang sesuai setelah memeriksa spesifikasi printer.</p>}
              {bluetoothError && <p role="alert" className="w-full text-xs leading-relaxed text-amber-700">{bluetoothError}</p>}
              {printMessage && <p role="status" className="w-full text-xs leading-relaxed text-slate-600">{printMessage}</p>}
            </div>
          </div>
        ) : !printerDetectionDone ? (
          <div className="border-b border-slate-200 bg-white px-4 py-3 text-sm text-slate-500 sm:px-5">
            <span className="inline-flex items-center gap-2"><Loader2 size={15} className="animate-spin" /> Mendeteksi printer pada komputer ini...</span>
          </div>
        ) : printers.length > 0 ? (
          <div className="grid gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:px-5">
            <label className="block text-xs font-semibold text-slate-600">
              Printer struk
              <select value={printerName} onChange={(event) => {
                const nextPrinter = printers.find((printer) => printer.name === event.target.value);
                const nextPaper = nextPrinter?.recommendedPaper?.name || nextPrinter?.receiptPaperSizes[0]?.name || "";
                printerSelectionRef.current = { printerName: event.target.value, paperName: nextPaper };
                setPrinterName(event.target.value);
                setPaperName(nextPaper);
                writeCachedPrinterSelection(printers, event.target.value, nextPaper);
                setPrintMessage("");
              }} className="mt-1 block h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900">
                {printers.map((printer) => <option key={printer.name} value={printer.name}>{printer.name}</option>)}
              </select>
            </label>
            <label className="block text-xs font-semibold text-slate-600">
              Ukuran yang didukung
              <select value={paperName} onChange={(event) => {
                printerSelectionRef.current = { printerName, paperName: event.target.value };
                setPaperName(event.target.value);
                writeCachedPrinterSelection(printers, printerName, event.target.value);
                setPrintMessage("");
              }} className="mt-1 block h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900">
                {selectedPrinter?.receiptPaperSizes.map((paper) => <option key={paper.name} value={paper.name}>{paper.name}</option>)}
              </select>
            </label>
            <p className="text-xs leading-relaxed text-slate-500 sm:col-span-2">
              Preview mengikuti lebar kertas printer; margin dan skala cetak disesuaikan otomatis. Panjang cetak mengikuti isi struk, jadi pilihan roll 210/297 mm tidak menambahkan ruang kosong di bagian bawah.
              {productionHosted && " Jika browser meminta izin akses jaringan lokal, pilih Izinkan agar struk dapat dikirim langsung ke printer komputer ini."}
              {printMessage && <span role="status" className="ml-2 font-medium text-slate-700">{printMessage}</span>}
            </p>
          </div>
        ) : (
          <div className="flex flex-col items-stretch gap-3 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
            <p role="status" className="w-full text-xs leading-relaxed text-amber-700">
              {printerServiceError || "Printer struk belum terdeteksi."}
              {productionHosted && localBridgeSupported && loopbackPermissionState !== "denied" && " Pastikan aplikasi lokal Portal Kasir RSI berjalan di komputer kasir."}
            </p>
            {mobileDevice && <p className="w-full text-xs leading-relaxed text-slate-600">
              Pencetakan langsung Bluetooth dari halaman web tidak didukung browser pada perangkat ini. Anda masih dapat mengunduh struk atau membuka dialog cetak sistem untuk printer yang didukung oleh sistem operasi.
            </p>}
            <div className="flex flex-wrap items-center gap-2">
              {localBridgeSupported && <button type="button" onClick={() => void requestPrinterAccessAgain()} disabled={!printerDetectionDone} className="h-10 shrink-0 rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-wait disabled:opacity-60">
                {!printerDetectionDone ? "Menghubungkan..." : "Coba Lagi / Izinkan Printer"}
              </button>}
              {!localBridgeSupported && !mobileDevice && <button type="button" onClick={printFromDeviceDialog} className="inline-flex h-10 shrink-0 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">
                <Printer size={15} /> Buka dialog cetak
              </button>}
            </div>
            {printMessage && <p role="status" className="w-full text-xs text-slate-600">{printMessage}</p>}
          </div>
        )}

        <div ref={previewViewportRef} className="min-h-0 w-full flex-1 overflow-auto bg-slate-200 p-4">
            <div className="flex min-h-full min-w-full items-start justify-center py-2">
              <div
                role="img"
                aria-label={`Pratinjau struk pada kertas ${previewLayout.paperWidthMm.toFixed(1)} x ${previewLayout.paperHeightMm.toFixed(1)} milimeter`}
                className="shrink-0 overflow-hidden bg-white text-black shadow-lg ring-1 ring-black/10"
                style={{
                  width: `${previewPaperWidth}px`,
                  height: `${previewPaperHeight}px`,
                  padding: `${previewLayout.paddingMm * previewScale}px`,
                  fontFamily: "'Courier New', Courier, monospace",
                }}
              >
                {previewLayout.lines.map((line, index) => {
                  const fontSizePx = (line.size || (previewLayout.paperWidthMm <= 62 ? (receiptFormat === "FAJAR_CLIENT" ? 8.5 : 8) : (receiptFormat === "FAJAR_CLIENT" ? 10.5 : 9))) * 0.3528 * previewScale;
                  return (
                    <div
                      key={`${index}-${line.text}`}
                      className="flex w-full items-center overflow-hidden"
                      style={{
                        height: `${line.heightMm * previewScale}px`,
                        fontSize: `${fontSizePx}px`,
                        lineHeight: 1,
                        fontWeight: line.bold ? 700 : 400,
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
