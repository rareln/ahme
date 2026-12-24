import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";

const OLLAMA_URL =
    process.env.OLLAMA_API_URL ||
    process.env.NEXT_PUBLIC_OLLAMA_HOST ||
    "http://localhost:11434";

function getErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

export async function POST(request: NextRequest) {
    const controller = new AbortController();
    const onClientAbort = () => controller.abort();
    if (request.signal.aborted) {
        controller.abort();
    } else {
        request.signal.addEventListener("abort", onClientAbort, { once: true });
    }

    const cleanup = () => {
        request.signal.removeEventListener("abort", onClientAbort);
    };

    try {
        const { name } = await request.json();

        if (!name || typeof name !== "string" || !name.trim()) {
            cleanup();
            return NextResponse.json({ error: "モデル名が必要です" }, { status: 400 });
        }

        const response = await fetch(`${OLLAMA_URL}/api/pull`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: name.trim(), stream: true }),
            signal: controller.signal,
        });

        if (!response.ok) {
            cleanup();
            const text = await response.text();
            return NextResponse.json(
                { error: `Ollama エラー: ${text.substring(0, 200)}` },
                { status: response.status }
            );
        }

        if (!response.body) {
            cleanup();
            return NextResponse.json({ error: "レスポンスボディが空です" }, { status: 500 });
        }

        const reader = response.body.getReader();

        const stream = new ReadableStream({
            async start(streamController) {
                let errored = false;
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        streamController.enqueue(value);
                    }
                } catch (err: unknown) {
                    if (!request.signal.aborted) {
                        errored = true;
                        streamController.error(err);
                    }
                } finally {
                    cleanup();
                    try {
                        reader.releaseLock();
                    } catch {
                        // ignore
                    }
                    if (!errored) {
                        try {
                            streamController.close();
                        } catch {
                            // already closed
                        }
                    }
                }
            },
            cancel() {
                controller.abort();
                cleanup();
            },
        });

        return new Response(stream, {
            headers: {
                "Content-Type": "application/x-ndjson",
                "Cache-Control": "no-cache",
            },
        });
    } catch (error: unknown) {
        cleanup();
        if (error instanceof Error && error.name === "AbortError") {
            return new NextResponse(null, { status: 499 });
        }
        return NextResponse.json(
            { error: getErrorMessage(error) || "モデルのダウンロードに失敗しました" },
            { status: 500 }
        );
    }
}
