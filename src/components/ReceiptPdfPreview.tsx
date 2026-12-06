"use client";

import { useEffect, useState } from "react";
import { Download, Loader2, Printer, X } from "lucide-react";
import { createReceiptPdf, type ReceiptData, type StoreInfo } from "@/lib/printReceipt";
import { useFeatures } from "@/lib/useFeatures";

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
  const [error, setError] = useState("");
  const { hasFeature, loading: featuresLoading } = useFeatures();
  const receiptFormat = hasFeature("FAJAR_CLIENT_RECEIPT") ? "FAJAR_CLIENT" : "DEFAULT";
  const fallbackPaperWidthMm = receiptFormat === "FAJAR_CLIENT" ? 48 : undefined;
  const fileName = `Struk-${String(receipt.receiptId || "transaksi").replace(/[^a-zA-Z0-9_-]/g, "-")}.pdf`;

  useEffect(() => {
    if (featuresLoading) return;
    let active = true;
    let objectUrl: string | null = null;
    setPdfUrl(null);
    setError("");

    createReceiptPdf(receipt, store, fallbackPaperWidthMm, receiptFormat)
      .then((blob) => {
        objectUrl = URL.createObjectURL(blob);
        if (active) setPdfUrl(objectUrl);
        else URL.revokeObjectURL(objectUrl);
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : "PDF struk tidak dapat dibuat.");
      });

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [receipt, store, fallbackPaperWidthMm, receiptFormat, featuresLoading]);

  function openBrowserPrintDialog() {
    if (!pdfUrl) return;
    // The PDF viewer uses the operating system's printer list and print services.
    // This works from a hosted site without trying to enumerate printers on Vercel.
    window.open(pdfUrl, "_blank", "noopener,noreferrer");
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/70 p-3 sm:p-6" role="dialog" aria-modal="true" aria-labelledby="receipt-preview-title">
      <section className="flex h-[min(94vh,960px)] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-slate-100 shadow-2xl">
        <header className="flex flex-wrap items-center gap-2 border-b border-slate-200 bg-white px-4 py-3 sm:px-5">
          <div className="mr-auto flex min-w-0 items-center gap-2">
            <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-teal-50 text-teal-700"><Printer size={18} /></div>
            <div className="min-w-0">
              <h3 id="receipt-preview-title" className="truncate text-sm font-bold text-slate-950">Pratinjau PDF Struk</h3>
              <p className="truncate text-xs text-slate-500">{fileName} · {receiptFormat === "FAJAR_CLIENT" ? "format khusus Toko Fajar" : "format struk standar"}</p>
            </div>
          </div>
          {pdfUrl && (
            <>
              <a href={pdfUrl} download={fileName} className="inline-flex h-9 items-center gap-2 rounded-lg border border-slate-200 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">
                <Download size={15} /> Unduh PDF
              </a>
              <button type="button" onClick={openBrowserPrintDialog} className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-950 px-3 text-sm font-semibold text-white hover:bg-slate-800">
                <Printer size={15} /> Buka dialog cetak
              </button>
            </>
          )}
          <button type="button" aria-label="Tutup pratinjau PDF" onClick={onClose} className="grid size-9 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900">
            <X size={19} />
          </button>
        </header>

        <div className="border-b border-slate-200 bg-white px-4 py-3 text-xs leading-relaxed text-slate-600 sm:px-5">
          <p className="font-semibold text-slate-800">Pilih printer dari dialog cetak perangkat</p>
          <p className="mt-1">Aplikasi yang berjalan di Vercel tidak dapat membaca daftar printer USB atau Bluetooth yang tersambung ke perangkat Anda. Tekan <strong>Buka dialog cetak</strong>, lalu pilih printer di penampil PDF.</p>
          <p className="mt-1">Windows: pilih printer yang sudah terpasang. Android: pilih printer melalui layanan cetak atau aplikasi printer yang tersedia. iPhone/iPad: gunakan printer yang muncul melalui AirPrint atau layanan cetak iOS. Printer Bluetooth hanya dapat digunakan jika sistem operasi menyediakan akses cetaknya; browser tidak dapat tersambung langsung ke semua printer thermal.</p>
          <p className="mt-1">Format khusus Toko Fajar menggunakan lebar cetak 48 mm untuk roll thermal 58 mm. Struk standar mengikuti lebar yang tersimpan di browser (default 80 mm). Di dialog cetak, pilih ukuran kertas printer dan gunakan opsi pas ke area cetak bila diperlukan.</p>
        </div>

        {pdfUrl ? (
          <iframe title="Pratinjau PDF struk" src={pdfUrl} className="min-h-0 w-full flex-1 border-0 bg-slate-200" />
        ) : error ? (
          <div className="grid flex-1 place-items-center p-6 text-center text-sm text-rose-700">Gagal membuat pratinjau PDF. {error}</div>
        ) : (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-slate-500"><Loader2 size={18} className="animate-spin" /> Menyiapkan pratinjau PDF...</div>
        )}
      </section>
    </div>
  );
}
