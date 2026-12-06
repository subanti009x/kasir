import { spawn } from "node:child_process";
import path from "node:path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PRODUCTION_APP_ORIGIN = "https://portal-kasir-rsi.vercel.app";
const ALLOWED_APP_ORIGINS = new Set([
  PRODUCTION_APP_ORIGIN,
  "http://localhost:3001",
  "http://127.0.0.1:3001",
]);

function originIsAllowed(origin: string | null): origin is string {
  return !!origin && ALLOWED_APP_ORIGINS.has(origin);
}

function responseHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  const headers: Record<string, string> = { "Cache-Control": "no-store", Vary: "Origin" };
  if (originIsAllowed(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Private-Network"] = "true";
  }
  return headers;
}

function jsonResponse(request: Request, value: unknown, status = 200) {
  return Response.json(value, { status, headers: responseHeaders(request) });
}

function runPrinterBridge(input: Record<string, unknown>) {
  return new Promise<any>((resolve, reject) => {
    const script = path.join(process.cwd(), "scripts", "Windows-Printer-Bridge.ps1");
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill(), 120_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timeout); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timeout);
      const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
      try {
        const result = line ? JSON.parse(line) : null;
        if (!result || code !== 0 || result.status === "error") {
          reject(new Error(result?.message || stderr.trim() || `Windows printer bridge exited with code ${code}`));
          return;
        }
        resolve(result);
      } catch {
        reject(new Error(stderr.trim() || "Respons penghubung printer Windows tidak valid."));
      }
    });
    child.stdin.end(JSON.stringify(input), "utf8");
  });
}

export async function OPTIONS(request: Request) {
  const origin = request.headers.get("origin");
  if (!originIsAllowed(origin)) return new Response(null, { status: 403 });
  return new Response(null, {
    status: 204,
    headers: {
      ...responseHeaders(request),
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Private-Network": "true",
      "Access-Control-Max-Age": "600",
    },
  });
}

export async function GET(request: Request) {
  const origin = request.headers.get("origin");
  if (origin && !originIsAllowed(origin)) return jsonResponse(request, { message: "Situs ini tidak diizinkan mengakses printer lokal." }, 403);
  if (process.platform !== "win32") {
    return jsonResponse(request, { message: "Deteksi printer lokal otomatis hanya tersedia di Windows." }, 501);
  }
  try {
    const result = await runPrinterBridge({ action: "list" });
    return jsonResponse(request, result);
  } catch (error) {
    return jsonResponse(request, { message: error instanceof Error ? error.message : "Gagal membaca printer Windows." }, 500);
  }
}

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (!originIsAllowed(origin)) return jsonResponse(request, { message: "Situs ini tidak diizinkan mengakses printer lokal." }, 403);
  if (process.platform !== "win32") return jsonResponse(request, { message: "Cetak langsung printer lokal hanya tersedia di Windows." }, 501);

  try {
    const payload = await request.json();
    const serialized = JSON.stringify(payload);
    if (!payload?.receipt?.receiptId || !payload?.printerName || !payload?.paperSizeName || serialized.length > 500_000) {
      return jsonResponse(request, { message: "Data struk atau pilihan printer belum lengkap." }, 400);
    }
    if (payload.receiptFormat !== undefined && !["DEFAULT", "FAJAR_CLIENT"].includes(payload.receiptFormat)) {
      return jsonResponse(request, { message: "Format struk tidak dikenal." }, 400);
    }
    if (payload.receiptFormat === "FAJAR_CLIENT") {
      const tenantId = typeof payload.tenantId === "string" ? payload.tenantId : "";
      const authorization = request.headers.get("authorization");
      if (!tenantId || !authorization) {
        return jsonResponse(request, { message: "Sesi toko diperlukan untuk mencetak format khusus Fajar." }, 401);
      }
      const backendUrl = origin === PRODUCTION_APP_ORIGIN
        ? `${PRODUCTION_APP_ORIGIN}/_/backend`
        : (process.env.BACKEND_URL || "http://localhost:3000").replace(/\/$/, "");
      const featureResponse = await fetch(`${backendUrl}/api/exclusive-features/check/${encodeURIComponent(tenantId)}`, {
        headers: { Authorization: authorization },
        cache: "no-store",
      });
      const featureResult = await featureResponse.json().catch(() => null);
      if (!featureResponse.ok || !featureResult?.featureMap?.FAJAR_CLIENT_RECEIPT) {
        return jsonResponse(request, { message: "Format struk khusus hanya tersedia untuk Toko Fajar." }, 403);
      }
    }
    const result = await runPrinterBridge({ action: "print", ...payload });
    return jsonResponse(request, result);
  } catch (error) {
    return jsonResponse(request, { message: error instanceof Error ? error.message : "Gagal mencetak struk." }, 500);
  }
}
