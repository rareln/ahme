import { NextRequest, NextResponse } from "next/server";
import { createRequire } from "module";

export const runtime = "nodejs";
export const maxDuration = 60;

const requireFromHere = createRequire(import.meta.url);

// テキスト系ファイルの拡張子
const TEXT_EXTENSIONS = new Set([
    ".txt", ".md", ".csv", ".json", ".log",
    ".xml", ".yaml", ".yml", ".toml", ".ini",
    ".js", ".ts", ".tsx", ".jsx", ".py", ".rs",
    ".html", ".css", ".scss", ".sh", ".bash",
]);

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB
const MAX_TEXT_LENGTH = 100_000; // ~100K文字

function getExtension(filename: string): string {
    const dot = filename.lastIndexOf(".");
    return dot >= 0 ? filename.slice(dot).toLowerCase() : "";
}

function getErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

export async function POST(req: NextRequest) {
    try {
        // Content-Length チェック（multipart オーバーヘッド分として +1MB の余裕を持たせる）
        const contentLength = parseInt(req.headers.get("content-length") || "0", 10);
        if (contentLength > MAX_FILE_SIZE + 1024 * 1024) {
            return NextResponse.json(
                { error: `ファイルが大きすぎます（上限: ${MAX_FILE_SIZE / 1024 / 1024}MB）` },
                { status: 413 }
            );
        }

        let formData: FormData;
        try {
            formData = await req.formData();
        } catch (e: unknown) {
            const msg = getErrorMessage(e);
            console.error("[Parse API] formData error:", msg);
            return NextResponse.json(
                { error: `リクエスト解析エラー: ${msg}` },
                { status: 400 }
            );
        }

        const file = formData.get("file") as File | null;
        if (!file) {
            return NextResponse.json(
                { error: "ファイルが指定されていません" },
                { status: 400 }
            );
        }

        const filename = file.name;
        const ext = getExtension(filename);
        const size = file.size;

        console.log(`[Parse API] File: ${filename}, Size: ${size}, Ext: "${ext}"`);

        if (size > MAX_FILE_SIZE) {
            return NextResponse.json(
                { error: `ファイルが大きすぎます（上限: ${MAX_FILE_SIZE / 1024 / 1024}MB）` },
                { status: 413 }
            );
        }

        let text: string;

        if (ext === ".pdf") {
            try {
                // pdf-parse v1 の index.js はテストファイルを読むバグがあるため lib/pdf-parse.js を直接ロード
                const pdfParse = requireFromHere("pdf-parse/lib/pdf-parse.js") as (
                    buf: Buffer
                ) => Promise<{ text?: string; numpages?: number }>;
                const buffer = Buffer.from(await file.arrayBuffer());
                const data = await pdfParse(buffer);
                text = data.text || "";
                console.log(`[Parse API] PDF parsed: ${data.numpages} pages, ${text.length} chars`);
            } catch (pdfError: unknown) {
                const msg = getErrorMessage(pdfError);
                console.error("[Parse API] PDF parse error:", msg);
                return NextResponse.json(
                    { error: `PDFの解析に失敗しました: ${msg}` },
                    { status: 500 }
                );
            }
        } else if (TEXT_EXTENSIONS.has(ext)) {
            try {
                text = await file.text();
            } catch (textError: unknown) {
                return NextResponse.json(
                    { error: `テキスト読み取りエラー: ${getErrorMessage(textError)}` },
                    { status: 500 }
                );
            }
        } else if (ext === "") {
            try {
                text = await file.text();
                if (text.includes("\0")) {
                    return NextResponse.json(
                        { error: "バイナリファイルのようです。テキストファイルまたはPDFを添付してください。" },
                        { status: 400 }
                    );
                }
                console.log(`[Parse API] No extension, read as text: ${text.length} chars`);
            } catch (e: unknown) {
                return NextResponse.json(
                    { error: `ファイル読み取りエラー: ${getErrorMessage(e)}` },
                    { status: 500 }
                );
            }
        } else {
            return NextResponse.json(
                {
                    error: `未対応のファイル形式です: ${ext}`,
                    supported: [".txt", ".md", ".csv", ".json", ".log", ".pdf", ".xml", ".yaml", ".yml", ".py", ".js", ".ts"],
                },
                { status: 400 }
            );
        }

        let truncated = false;
        if (text.length > MAX_TEXT_LENGTH) {
            text = text.slice(0, MAX_TEXT_LENGTH);
            truncated = true;
            console.log(`[Parse API] Truncated to ${MAX_TEXT_LENGTH} chars`);
        }

        console.log(`[Parse API] ✅ Success: ${filename}, ${text.length} chars`);

        return NextResponse.json({
            filename,
            text,
            size,
            truncated,
        });
    } catch (error: unknown) {
        console.error("[Parse API] Unexpected error:", error);
        return NextResponse.json(
            { error: `予期せぬエラー: ${getErrorMessage(error)}` },
            { status: 500 }
        );
    }
}
