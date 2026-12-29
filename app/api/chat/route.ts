import { NextRequest, NextResponse } from "next/server";
import { getOllamaUrl, getRuntimeEnv } from "@/lib/runtimeEnv";

export const runtime = "nodejs";

interface IncomingMessage {
    role: string;
    content: string;
    images?: string[];
}

function log(msg: string) {
    console.log(`[${new Date().toISOString()}] ${msg}`);
}

function getErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === "AbortError";
}

export async function POST(req: NextRequest) {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, 300000); // 5分タイムアウト

    // クライアント切断・キャンセルを Ollama 側へ即座に伝播
    const onClientAbort = () => controller.abort();
    if (req.signal.aborted) {
        controller.abort();
    } else {
        req.signal.addEventListener("abort", onClientAbort, { once: true });
    }

    const cleanupSignals = () => {
        clearTimeout(timeoutId);
        req.signal.removeEventListener("abort", onClientAbort);
    };

    try {
        const body = await req.json();
        const { messages, model, stream = true, images, think = false, options = {} } = body ?? {};

        if (!Array.isArray(messages) || messages.length === 0) {
            cleanupSignals();
            return NextResponse.json(
                { error: "messages は空でない配列である必要があります。" },
                { status: 400 }
            );
        }

        if (!model || typeof model !== "string") {
            cleanupSignals();
            return NextResponse.json(
                { error: "model が指定されていません。" },
                { status: 400 }
            );
        }

        log(`[Chat API] Model: ${model}, Stream: ${stream}, Think: ${think}, Messages: ${messages.length}, Images: ${Array.isArray(images) ? images.length : 0}`);

        const ollamaUrl = getOllamaUrl();
        const openWebUiUrl = getRuntimeEnv("OPEN_WEBUI_URL");
        const apiKey = getRuntimeEnv("OPEN_WEBUI_API_KEY");
        const useOpenWebUI = Boolean(openWebUiUrl && apiKey);
        let targetUrl = `${ollamaUrl}/api/chat`;
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
        };

        if (useOpenWebUI) {
            targetUrl = `${openWebUiUrl}/chat/completions`;
            headers["Authorization"] = `Bearer ${apiKey}`;
        }

        const ollamaMessages: IncomingMessage[] = messages.map((m: IncomingMessage) => ({
            role: m.role,
            content: m.content,
            ...(m.images ? { images: m.images } : {}),
        }));

        if (Array.isArray(images) && images.length > 0) {
            const cleanImages = images.map((img: unknown) => {
                if (typeof img === "string" && img.startsWith("data:")) {
                    return img.split(",").slice(1).join(",");
                }
                return String(img);
            });

            for (let i = ollamaMessages.length - 1; i >= 0; i--) {
                if (ollamaMessages[i].role === "user") {
                    ollamaMessages[i] = { ...ollamaMessages[i], images: cleanImages };
                    log(`[Chat API] Attached ${cleanImages.length} image(s) to message[${i}]`);
                    break;
                }
            }
        }

        const requestPayload: Record<string, unknown> = useOpenWebUI
            ? {
                  model,
                  messages: ollamaMessages,
                  stream,
                  ...(typeof options?.temperature === "number" ? { temperature: options.temperature } : {}),
              }
            : {
                  model,
                  messages: ollamaMessages,
                  stream,
                  think: stream ? think : false, // 非ストリーミング（タイトル生成・補完）は常に思考オフで即答
                  options: {
                      num_predict: 8192, // 途中で切れないよう最大出力トークンを拡張
                      ...(options && typeof options === "object" ? options : {}),
                  },
              };

        log(`[Chat API] Sending to ${targetUrl}`);

        const response = await fetch(targetUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(requestPayload),
            signal: controller.signal,
        });

        log(`[Chat API] Response status: ${response.status}`);

        if (!response.ok) {
            cleanupSignals();
            const errorText = await response.text();
            log(`[Chat API] Error body: ${errorText.substring(0, 500)}`);
            return NextResponse.json(
                { error: `API Error: ${response.status} - ${errorText.substring(0, 200)}` },
                { status: response.status }
            );
        }

        if (stream) {
            const encoder = new TextEncoder();
            const decoder = new TextDecoder("utf-8");

            const readableStream = new ReadableStream({
                async start(streamController) {
                    const reader = response.body?.getReader();
                    if (!reader) {
                        cleanupSignals();
                        streamController.close();
                        return;
                    }

                    let buffer = "";
                    let firstChunk = true;
                    let fullResponse = "";
                    let streamErrored = false;

                    const processLine = (trimmed: string) => {
                        if (!trimmed) return false;
                        // OpenAI SSE 互換の "data: ..." プレフィックスにも対応
                        const jsonStr = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
                        if (!jsonStr || jsonStr === "[DONE]") return false;

                        try {
                            const data = JSON.parse(jsonStr);
                            if (data.error) {
                                log(`[Chat API] Ollama error in stream: ${data.error}`);
                                streamController.enqueue(encoder.encode(`\n\n⚠ Ollama Error: ${data.error}`));
                                return true;
                            }

                            let content = "";
                            if (data.message?.content) {
                                content = data.message.content;
                            } else if (data.choices?.[0]?.delta?.content) {
                                content = data.choices[0].delta.content;
                            }

                            if (content) {
                                if (firstChunk) {
                                    log(`[Chat API] First token received`);
                                    firstChunk = false;
                                }
                                fullResponse += content;
                                streamController.enqueue(encoder.encode(content));
                            }

                            if (data.done) {
                                log(`[Chat API] Response complete (${fullResponse.length} chars)`);
                            }
                        } catch {
                            log(`[Chat API] JSON parse warning: ${trimmed.substring(0, 100)}`);
                        }
                        return false;
                    };

                    try {
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;

                            buffer += decoder.decode(value, { stream: true });
                            const lines = buffer.split("\n");
                            buffer = lines.pop() ?? "";

                            let shouldStop = false;
                            for (const line of lines) {
                                if (processLine(line.trim())) {
                                    shouldStop = true;
                                    break;
                                }
                            }
                            if (shouldStop) break;
                        }

                        // UTF-8 残余バイトをフラッシュして最終行を処理
                        buffer += decoder.decode();
                        if (buffer.trim()) {
                            processLine(buffer.trim());
                        }
                    } catch (error: unknown) {
                        if (!isAbortError(error) && !req.signal.aborted) {
                            log(`[Chat API] Stream Error: ${getErrorMessage(error)}`);
                            streamErrored = true;
                            streamController.error(error);
                        }
                    } finally {
                        cleanupSignals();
                        try {
                            reader.releaseLock();
                        } catch {
                            // ignore
                        }
                        if (!streamErrored) {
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
                    cleanupSignals();
                },
            });

            return new Response(readableStream, {
                headers: {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Cache-Control": "no-cache",
                },
            });
        } else {
            const data = await response.json();
            cleanupSignals();
            return NextResponse.json(data);
        }
    } catch (error: unknown) {
        cleanupSignals();
        const errMsg = getErrorMessage(error);
        log(`[Chat API] Fatal Error: ${errMsg}`);

        if (isAbortError(error)) {
            if (req.signal.aborted && !timedOut) {
                return new NextResponse(null, { status: 499 });
            }
            return NextResponse.json(
                { error: "AIへのリクエストがタイムアウトしました。" },
                { status: 504 }
            );
        }

        return NextResponse.json(
            { error: `Chat Request Failed: ${errMsg}` },
            { status: 500 }
        );
    }
}
