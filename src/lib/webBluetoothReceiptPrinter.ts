import type { ReceiptPreviewLayout } from "@/lib/printReceipt";

/**
 * Web Bluetooth only exposes BLE/GATT peripherals. It cannot open the Classic
 * Bluetooth SPP/RFCOMM stream used by many receipt printers.
 */
export const RECEIPT_PRINTER_BLE_SERVICES = [
  "0000ff00-0000-1000-8000-00805f9b34fb",
  "0000ffe0-0000-1000-8000-00805f9b34fb",
  "000018f0-0000-1000-8000-00805f9b34fb",
  "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
  "49535343-fe7d-4ae5-8fa9-9fa02428b6e6",
] as const;

const DOTS_PER_MM = 8; // 203 dpi class thermal head
const SAFE_FALLBACK_CHUNK_BYTES = 20; // default ATT MTU payload
const BLUETOOTH_SPP_SERVICE_UUID = "00001101-0000-1000-8000-00805f9b34fb";
type ReceiptRasterStyle = {
  fontFamily: string;
  regularWeight: number;
  boldWeight: number;
  strokeWidthDots: number;
  blackThreshold: number;
  stripeRows: number;
};

const WEBSITE_RECEIPT_RASTER_STYLE: ReceiptRasterStyle = {
  fontFamily: '"Courier New", Courier, monospace',
  regularWeight: 700,
  boldWeight: 800,
  strokeWidthDots: 0.55,
  blackThreshold: 220,
  stripeRows: 0,
};

const ANDROID_RECEIPT_RASTER_STYLE: ReceiptRasterStyle = {
  fontFamily: "Roboto, Arial, sans-serif",
  regularWeight: 400,
  boldWeight: 600,
  strokeWidthDots: 0,
  blackThreshold: 176,
  stripeRows: 128,
};

type BluetoothCharacteristicLike = {
  properties: { write?: boolean; writeWithoutResponse?: boolean };
  maxValueLength?: number;
  writeValue?: (value: BufferSource) => Promise<void>;
  writeValueWithResponse?: (value: BufferSource) => Promise<void>;
  writeValueWithoutResponse?: (value: BufferSource) => Promise<void>;
};

type BluetoothServiceLike = {
  getCharacteristics(): Promise<BluetoothCharacteristicLike[]>;
};

type BluetoothServerLike = {
  connected: boolean;
  connect(): Promise<BluetoothServerLike>;
  getPrimaryService(uuid: string): Promise<BluetoothServiceLike>;
  disconnect(): void;
};

export type WebReceiptBluetoothDevice = EventTarget & {
  id: string;
  name?: string;
  gatt?: BluetoothServerLike;
};

type BluetoothApiLike = {
  requestDevice(options: {
    acceptAllDevices: boolean;
    optionalServices: readonly string[];
  }): Promise<WebReceiptBluetoothDevice>;
  getDevices?: () => Promise<WebReceiptBluetoothDevice[]>;
};

export type ConnectedReceiptBluetoothPrinter = {
  kind: "ble";
  device: WebReceiptBluetoothDevice;
  characteristic: BluetoothCharacteristicLike;
};

export type BluetoothSerialPortLike = {
  addEventListener(type: "disconnect", listener: EventListener, options?: AddEventListenerOptions | boolean): void;
  removeEventListener(type: "disconnect", listener: EventListener, options?: EventListenerOptions | boolean): void;
  writable: WritableStream<Uint8Array> | null;
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  getInfo?: () => { bluetoothServiceClassId?: string };
};

type WebSerialApiLike = {
  requestPort(options?: {
    filters?: Array<{ bluetoothServiceClassId?: string }>;
    allowedBluetoothServiceClassIds?: readonly string[];
  }): Promise<BluetoothSerialPortLike>;
  getPorts?: () => Promise<BluetoothSerialPortLike[]>;
};

export type ConnectedReceiptPrinter = ConnectedReceiptBluetoothPrinter | {
  kind: "serial";
  port: BluetoothSerialPortLike;
  name: string;
};

export type SelectedReceiptPrinter =
  | { kind: "ble"; device: WebReceiptBluetoothDevice }
  | { kind: "serial"; port: BluetoothSerialPortLike; name: string };

function getBluetoothApi(): BluetoothApiLike | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { bluetooth?: BluetoothApiLike }).bluetooth || null;
}

function getWebSerialApi(): WebSerialApiLike | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { serial?: WebSerialApiLike }).serial || null;
}

export function isWebBluetoothAvailable(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && !!getBluetoothApi();
}

export function isWebSerialBluetoothAvailable(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && !!getWebSerialApi();
}

async function requestClassicBluetoothPort(serial: WebSerialApiLike): Promise<BluetoothSerialPortLike> {
  // Let Chrome enumerate its available ports while explicitly allowing the
  // standard SPP service used by Bluetooth Classic receipt printers.
  return serial.requestPort({ allowedBluetoothServiceClassIds: [BLUETOOTH_SPP_SERVICE_UUID] });
}

function getClassicBluetoothPickerError(error: unknown): Error | null {
  if (!(error instanceof Error) || error.name !== "NotFoundError") return null;
  return new Error(
    "Chrome tidak menemukan printer serial yang tersedia, atau pemilihan dibatalkan. Pastikan printer DP58 sudah dipasangkan di Pengaturan Bluetooth Android, Bluetooth aktif sebelum Chrome dibuka, dan printer menyala. Jika picker tetap kosong, tutup Chrome sepenuhnya dari aplikasi terbaru lalu buka kembali saat Bluetooth aktif, kemudian tekan Pairing Devices lagi."
  );
}

export async function getPreviouslyAuthorizedClassicPrinters(): Promise<BluetoothSerialPortLike[]> {
  const serial = getWebSerialApi();
  if (!serial?.getPorts) return [];
  try {
    return (await serial.getPorts()).filter((port) => {
      const id = port.getInfo?.().bluetoothServiceClassId;
      return !id || id.toLowerCase() === BLUETOOTH_SPP_SERVICE_UUID;
    });
  } catch {
    return [];
  }
}

/** Opens the browser's native chooser. Bluetooth SPP printers must already be paired in Android settings. */
export async function selectClassicBluetoothPrinter(): Promise<SelectedReceiptPrinter> {
  if (!window.isSecureContext) throw new Error("Koneksi Bluetooth dari browser memerlukan HTTPS.");
  const serial = getWebSerialApi();
  if (!serial) throw new Error("Browser ini belum mendukung Bluetooth SPP melalui Web Serial. Gunakan Chrome Android versi 138 atau lebih baru.");
  try {
    const port = await requestClassicBluetoothPort(serial);
    return { kind: "serial", port, name: "Printer Bluetooth (SPP)" };
  } catch (error) {
    const pickerError = getClassicBluetoothPickerError(error);
    if (pickerError) throw pickerError;
    throw error;
  }
}

export async function connectClassicBluetoothPrinter(
  previouslyAuthorizedPort?: BluetoothSerialPortLike,
): Promise<ConnectedReceiptPrinter> {
  if (!window.isSecureContext) throw new Error("Koneksi Bluetooth dari browser memerlukan HTTPS.");
  const serial = getWebSerialApi();
  if (!serial) throw new Error("Browser ini belum mendukung Bluetooth SPP melalui Web Serial. Gunakan Chrome Android versi 138 atau lebih baru.");
  let port = previouslyAuthorizedPort;
  if (!port) {
    try {
      port = await requestClassicBluetoothPort(serial);
    } catch (error) {
      const pickerError = getClassicBluetoothPickerError(error);
      if (pickerError) throw pickerError;
      throw error;
    }
  }

  try {
    await port.open({ baudRate: 9600 });
  } catch (error) {
    if (error instanceof Error && /already open|in use/i.test(error.message)) {
      throw new Error("Port printer sedang digunakan aplikasi atau tab lain. Tutup koneksi lain lalu coba lagi.");
    }
    throw error;
  }
  return { kind: "serial", port, name: "Printer Bluetooth (SPP)" };
}

async function findWritableCharacteristic(
  server: BluetoothServerLike,
): Promise<BluetoothCharacteristicLike> {
  const services = RECEIPT_PRINTER_BLE_SERVICES;
  for (const serviceUuid of services) {
    try {
      const service = await server.getPrimaryService(serviceUuid);
      const characteristics = await service.getCharacteristics();
      const writable = characteristics
        .filter((characteristic) => characteristic.properties.write || characteristic.properties.writeWithoutResponse)
        .sort((a, b) => Number(!!b.properties.writeWithoutResponse) - Number(!!a.properties.writeWithoutResponse));
      if (writable[0]) return writable[0];
    } catch {
      // The printer may expose only one of the known BLE serial services.
    }
  }

  throw new Error("Printer terhubung, tetapi layanan tulis BLE yang umum tidak ditemukan. Printer mungkin memakai Bluetooth klasik atau protokol khusus.");
}

export async function connectReceiptBluetoothPrinter(
  previouslyAuthorizedDevice?: WebReceiptBluetoothDevice,
): Promise<ConnectedReceiptBluetoothPrinter> {
  if (!window.isSecureContext) {
    throw new Error("Koneksi Bluetooth dari browser memerlukan HTTPS.");
  }
  const bluetooth = getBluetoothApi();
  if (!bluetooth) {
    throw new Error("Browser ini tidak menyediakan Web Bluetooth. Coba Chrome versi terbaru di Android.");
  }

  // requestDevice must run directly from the user pressing the connect button.
  const device = previouslyAuthorizedDevice || await bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: RECEIPT_PRINTER_BLE_SERVICES,
  });
  if (!device.gatt) throw new Error("Perangkat yang dipilih tidak menyediakan koneksi BLE/GATT.");

  const server = device.gatt.connected ? device.gatt : await device.gatt.connect();
  try {
    const characteristic = await findWritableCharacteristic(server);
    return { kind: "ble", device, characteristic };
  } catch (error) {
    device.gatt.disconnect();
    throw error;
  }
}

/** Opens the native BLE chooser without connecting until the user presses Connect. */
export async function selectReceiptBluetoothPrinter(): Promise<SelectedReceiptPrinter> {
  if (!window.isSecureContext) throw new Error("Koneksi Bluetooth dari browser memerlukan HTTPS.");
  const bluetooth = getBluetoothApi();
  if (!bluetooth) throw new Error("Browser ini tidak menyediakan Web Bluetooth. Coba Chrome versi terbaru di Android.");
  const device = await bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: RECEIPT_PRINTER_BLE_SERVICES,
  });
  return { kind: "ble", device };
}

export async function connectSelectedReceiptPrinter(selection: SelectedReceiptPrinter): Promise<ConnectedReceiptPrinter> {
  return selection.kind === "serial"
    ? connectClassicBluetoothPrinter(selection.port)
    : connectReceiptBluetoothPrinter(selection.device);
}

export async function getPreviouslyAuthorizedReceiptPrinters(): Promise<WebReceiptBluetoothDevice[]> {
  const bluetooth = getBluetoothApi();
  if (!bluetooth?.getDevices) return [];
  try {
    return await bluetooth.getDevices();
  } catch {
    return [];
  }
}

export function disconnectReceiptBluetoothPrinter(device?: WebReceiptBluetoothDevice | null) {
  if (device?.gatt?.connected) device.gatt.disconnect();
}

export async function disconnectReceiptPrinter(printer?: ConnectedReceiptPrinter | null): Promise<void> {
  if (!printer) return;
  if (printer.kind === "ble") {
    disconnectReceiptBluetoothPrinter(printer.device);
    return;
  }
  await printer.port.close().catch(() => undefined);
}

function buildReceiptEscPosRasterWithStyle(layout: ReceiptPreviewLayout, style: ReceiptRasterStyle): Uint8Array {
  if (typeof document === "undefined") throw new Error("Canvas tidak tersedia pada perangkat ini.");
  const widthDots = Math.ceil(layout.paperWidthMm * DOTS_PER_MM / 8) * 8;
  const heightDots = Math.ceil(layout.paperHeightMm * DOTS_PER_MM);
  if (heightDots > 65_535) throw new Error("Struk terlalu panjang untuk satu perintah gambar printer.");

  const canvas = document.createElement("canvas");
  canvas.width = widthDots;
  canvas.height = heightDots;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Browser tidak dapat menyiapkan gambar struk untuk printer.");

  context.fillStyle = "#fff";
  context.fillRect(0, 0, widthDots, heightDots);
  context.fillStyle = "#000";
  context.strokeStyle = "#000";
  context.textBaseline = "middle";
  context.imageSmoothingEnabled = true;
  if (style.fontFamily.startsWith("Roboto")) context.imageSmoothingQuality = "high";
  context.lineJoin = "round";

  const drawThermalText = (text: string, x: number, y: number, maxWidth: number) => {
    if (style.strokeWidthDots > 0) {
      context.lineWidth = style.strokeWidthDots;
      context.strokeText(text, x, y, maxWidth);
    }
    context.fillText(text, x, y, maxWidth);
  };

  const left = layout.paddingMm * DOTS_PER_MM;
  const right = widthDots - left;
  let y = left;
  for (const line of layout.lines) {
    const lineHeight = line.heightMm * DOTS_PER_MM;
    if (line.divider) {
      const dividerY = y + lineHeight / 2;
      context.setLineDash([3, 3]);
      context.lineWidth = 1.5;
      context.beginPath();
      context.moveTo(left, dividerY);
      context.lineTo(right, dividerY);
      context.stroke();
      context.setLineDash([]);
    } else {
      const fontDots = Math.max(12, (line.size || 8) * 25.4 / 72 * DOTS_PER_MM);
      context.font = `${line.bold ? style.boldWeight : style.regularWeight} ${fontDots}px ${style.fontFamily}`;
      context.fillStyle = "#000";
      const baseline = y + lineHeight / 2 + fontDots * 0.04;
      if (line.rightText !== undefined) {
        context.textAlign = "left";
        drawThermalText(line.text, left, baseline, Math.max(1, (right - left) * 0.58));
        context.textAlign = "right";
        drawThermalText(line.rightText, right, baseline, Math.max(1, (right - left) * 0.5));
      } else {
        context.textAlign = line.align || "left";
        const x = line.align === "center" ? widthDots / 2 : line.align === "right" ? right : left;
        drawThermalText(line.text, x, baseline, right - left);
      }
    }
    y += lineHeight;
  }

  const { data } = context.getImageData(0, 0, widthDots, heightDots);
  const rowBytes = widthDots / 8;
  const raster = new Uint8Array(rowBytes * heightDots);
  for (let row = 0; row < heightDots; row += 1) {
    for (let col = 0; col < widthDots; col += 1) {
      const pixel = (row * widthDots + col) * 4;
      const luminance = data[pixel] * 0.299 + data[pixel + 1] * 0.587 + data[pixel + 2] * 0.114;
      if (data[pixel + 3] > 0 && luminance < style.blackThreshold) {
        raster[row * rowBytes + Math.floor(col / 8)] |= 0x80 >> (col % 8);
      }
    }
  }

  const stripeRows = style.stripeRows > 0 ? style.stripeRows : heightDots;
  const stripeCount = Math.ceil(heightDots / stripeRows);
  const command = new Uint8Array(2 + raster.length + stripeCount * 8);
  command.set([0x1b, 0x40], 0); // ESC @ initialize once
  let commandOffset = 2;
  for (let stripeTop = 0; stripeTop < heightDots; stripeTop += stripeRows) {
    const stripeHeight = Math.min(stripeRows, heightDots - stripeTop);
    command.set([
      0x1d, 0x76, 0x30, 0x00, // GS v 0, normal density
      rowBytes & 0xff, (rowBytes >> 8) & 0xff,
      stripeHeight & 0xff, (stripeHeight >> 8) & 0xff,
    ], commandOffset);
    commandOffset += 8;
    const stripeStart = stripeTop * rowBytes;
    const stripeEnd = (stripeTop + stripeHeight) * rowBytes;
    command.set(raster.subarray(stripeStart, stripeEnd), commandOffset);
    commandOffset += stripeEnd - stripeStart;
  }
  return command;
}

/** Rasterize a website-selected thermal print using its website font profile. */
export function buildReceiptEscPosRaster(layout: ReceiptPreviewLayout): Uint8Array {
  return buildReceiptEscPosRasterWithStyle(layout, WEBSITE_RECEIPT_RASTER_STYLE);
}

/** Rasterize the Android Bridge output independently from the website preview. */
export function buildAndroidReceiptEscPosRaster(layout: ReceiptPreviewLayout): Uint8Array {
  return buildReceiptEscPosRasterWithStyle(layout, ANDROID_RECEIPT_RASTER_STYLE);
}

async function writeReceiptPrinterBytes(printer: ConnectedReceiptPrinter, command: Uint8Array): Promise<void> {
  if (printer.kind === "serial") {
    const writable = printer.port.writable;
    if (!writable) throw new Error("Koneksi printer Bluetooth SPP terputus. Hubungkan printer lalu coba lagi.");
    const writer = writable.getWriter();
    try {
      await writer.write(command);
      await writer.ready;
    } finally {
      writer.releaseLock();
    }
    return;
  }

  if (!printer.device.gatt?.connected) throw new Error("Koneksi printer Bluetooth terputus. Hubungkan printer lalu coba lagi.");
  const characteristic = printer.characteristic;
  const maxLength = Number(characteristic.maxValueLength);
  const chunkSize = Number.isFinite(maxLength) && maxLength >= 20
    ? Math.min(180, Math.floor(maxLength))
    : SAFE_FALLBACK_CHUNK_BYTES;
  for (let offset = 0; offset < command.length; offset += chunkSize) {
    if (!printer.device.gatt?.connected) throw new Error("Koneksi Bluetooth terputus saat struk sedang dikirim.");
    const chunk = command.slice(offset, Math.min(offset + chunkSize, command.length));
    if (characteristic.properties.writeWithoutResponse && characteristic.writeValueWithoutResponse) {
      await characteristic.writeValueWithoutResponse(chunk);
      // Keep writes ordered for small printer buffers and BLE links.
      await new Promise((resolve) => window.setTimeout(resolve, 8));
    } else if (characteristic.writeValueWithResponse) {
      await characteristic.writeValueWithResponse(chunk);
    } else if (characteristic.writeValue) {
      await characteristic.writeValue(chunk);
    } else {
      throw new Error("Printer BLE tidak menyediakan izin tulis untuk data struk.");
    }
  }
}

export async function sendReceiptToBluetoothPrinter(
  printer: ConnectedReceiptPrinter,
  layout: ReceiptPreviewLayout,
): Promise<void> {
  await writeReceiptPrinterBytes(printer, buildReceiptEscPosRaster(layout));
}
