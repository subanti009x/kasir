"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, Loader2, Printer, Share2, X } from "lucide-react";
import { buildReceiptPreviewLayout, buildReceiptPrintHTML, createReceiptPdf, readReceiptPrintSettings, type ReceiptData, type StoreInfo } from "@/lib/printReceipt";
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
const LOOPBACK_DENIED_MESSAGE = "Akses printer lokal diblokir browser. Buka ikon di kiri alamat situs → Pengaturan situs → Apps on device atau Loopback network → Izinkan. Setelah itu muat ulang halaman dan tekan Coba Lagi / Izinkan Printer.";
const LOOPBACK_PROMPT_MESSAGE = "Tekan Coba Lagi / Izinkan Printer untuk menghubungkan aplikasi ke layanan printer di komputer ini.";
const LOOPBACK_RETRY_MESSAGE = "Tidak dapat terhubung ke layanan printer lokal. Pastikan Portal Kasir RSI lokal berjalan. Jika izin pernah ditolak, aktifkan Apps on device atau Loopback network di Pengaturan situs browser, lalu coba lagi.";

function getDevicePrintGuidance(userAgent: string, platform: string, maxTouchPoints: number): string {
  if (/android/i.test(userAgent)) {
    return "Portal Kasir tidak dapat membaca koneksi Bluetooth di aplikasi RTPrinter/PrintLabel. Ketuk Bagikan PDF, lalu pilih aplikasi printer tersebut agar aplikasi itu mengirim struk ke printer yang sudah tersambung.";
  }
  const isAppleMobile = /iphone|ipad|ipod/i.test(userAgent) || (/mac/i.test(platform) && maxTouchPoints > 1);
  if (isAppleMobile) {
    return "Safari iPhone/iPad tidak dapat memakai koneksi Bluetooth milik aplikasi lain. Ketuk Bagikan PDF, lalu pilih RTPrinter/PrintLabel agar aplikasi tersebut mencetak ke printer yang sudah tersambung.";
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
  const [pdfBlob, setPdfBlob] = useState<Blob | null>(null);
  const [mobileDevice, setMobileDevice] = useState(false);
  const [shareFileSupported, setShareFileSupported] = useState(false);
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
  const [loopbackPermissionState, setLoopbackPermissionState] = useState<LoopbackPermissionState>("unsupported");
  const [previewViewport, setPreviewViewport] = useState({ width: 900, height: 650 });
  const previewViewportRef = useRef<HTMLDivElement>(null);
  const printerSelectionRef = useRef({ printerName: "", paperName: "" });
  const printerWasDetectedRef = useRef(false);
  const { hasFeature, loading: featuresLoading } = useFeatures();
  const { token, user } = useAuth();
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
  const effectiveWidth = selectedPaper?.widthMm ?? (receiptFormat === "FAJAR_CLIENT" ? 48 : readReceiptPrintSettings().paperWidthMm);
  const previewLayout = useMemo(
    () => buildReceiptPreviewLayout(receipt, store, effectiveWidth, receiptFormat, receiptPaperHeightMm),
    [receipt, store, effectiveWidth, receiptFormat, receiptPaperHeightMm],
  );
  // Size the paper from its width, then let tall receipts scroll. Fitting the
  // entire roll into the viewport made 58 mm receipts look unnaturally tiny.
  const previewScale = Math.max(2, Math.min(8, (previewViewport.width - 64) / previewLayout.paperWidthMm));
  const previewPaperWidth = previewLayout.paperWidthMm * previewScale;
  const previewPaperHeight = previewLayout.paperHeightMm * previewScale;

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
    const endpoint = hosted
      ? LOCAL_PRINTER_BRIDGE_URL
      : "/local-printers";
    const cached = windowsBrowser ? readCachedPrinterSelection() : null;
    const hasCachedPrinter = !!cached;
    setPrinterCacheChecked(true);
    setProductionHosted(hosted);
    setLocalBridgeSupported(windowsBrowser);
    setMobileDevice(mobile);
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
      setPrinterServiceError(getDevicePrintGuidance(navigator.userAgent, navigator.platform, navigator.maxTouchPoints));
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
    if (featuresLoading) return;
    let active = true;
    let objectUrl: string | null = null;
    setPdfUrl(null);
    setPdfBlob(null);
    setShareFileSupported(false);
    setError("");
    createReceiptPdf(receipt, store, effectiveWidth, receiptFormat, receiptPaperHeightMm)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) {
          setPdfUrl(objectUrl);
          setPdfBlob(blob);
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

  useEffect(() => {
    if (!mobileDevice || !pdfBlob || typeof File === "undefined" || typeof navigator === "undefined") {
      setShareFileSupported(false);
      return;
    }

    try {
      const file = new File([pdfBlob], fileName, { type: "application/pdf" });
      setShareFileSupported(
        typeof navigator.share === "function"
          && typeof navigator.canShare === "function"
          && navigator.canShare({ files: [file] }),
      );
    } catch {
      setShareFileSupported(false);
    }
  }, [mobileDevice, pdfBlob, fileName]);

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

  async function shareReceiptWithPrinterApp() {
    if (!pdfBlob) {
      setPrintMessage("PDF struk masih disiapkan. Coba lagi sebentar.");
      return;
    }

    setPrintMessage("");
    try {
      const file = new File([pdfBlob], fileName, { type: "application/pdf" });
      const shareData: ShareData = { files: [file], title: `Struk ${receipt.receiptId || "transaksi"}` };
      if (typeof navigator.share !== "function" || typeof navigator.canShare !== "function" || !navigator.canShare(shareData)) {
        setPrintMessage("Browser ini belum mendukung berbagi PDF langsung. Unduh struk, lalu buka atau bagikan file PDF ke RTPrinter/PrintLabel.");
        return;
      }

      await navigator.share(shareData);
      setPrintMessage("PDF sudah diserahkan ke menu berbagi. Lanjutkan proses cetak di aplikasi printer yang dipilih.");
    } catch (reason) {
      if (reason instanceof Error && reason.name === "AbortError") return;
      setPrintMessage("PDF belum berhasil dibagikan. Unduh struk, lalu buka atau bagikan file PDF ke RTPrinter/PrintLabel.");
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
          {mobileDevice && shareFileSupported && <button type="button" onClick={() => void shareReceiptWithPrinterApp()} disabled={!pdfBlob} className="inline-flex h-9 items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-wait disabled:opacity-50">
            <Share2 size={15} /> Bagikan PDF
          </button>}
          {localBridgeSupported ? (
            <button type="button" onClick={() => void printToSelectedPrinter()} disabled={printing || !printerDetectionDone || !selectedPrinter || !selectedPaper} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50">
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

        {!printerCacheChecked ? null : !printerDetectionDone ? (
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
              {shareFileSupported
                ? "Pilih Bagikan PDF, lalu pilih RTPrinter/PrintLabel jika tersedia di menu berbagi. Koneksi Bluetooth dan status Connected dikelola oleh aplikasi printer. Jika aplikasinya tidak muncul, unduh PDF lalu impor dari aplikasi printer."
                : "Untuk menggunakan printer yang tersambung di RTPrinter/PrintLabel, unduh PDF lalu buka atau bagikan file tersebut ke aplikasi printer."}
            </p>}
            <div className="flex flex-wrap items-center gap-2">
              {mobileDevice && shareFileSupported && <button type="button" onClick={() => void shareReceiptWithPrinterApp()} disabled={!pdfBlob} className="inline-flex h-10 shrink-0 items-center gap-2 rounded-lg border border-slate-300 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-wait disabled:opacity-50">
                <Share2 size={15} /> Bagikan PDF ke aplikasi printer
              </button>}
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
