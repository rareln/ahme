import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";

const OLLAMA_URL = process.env.OLLAMA_API_URL || "http://localhost:11434";
const OPEN_WEBUI_URL = process.env.OPEN_WEBUI_URL;
const API_KEY = process.env.OPEN_WEBUI_API_KEY;

function log(msg: string) {
    console.log(`[${new Date().toISOString()}] ${msg}`);
}

export async function POST(req: NextRequest) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 300000); // 5分に延長

    try {
        const body = await req.json();
        const { messages, model, stream = true, images, think = false, options = {} } = body;

        log(`[Chat API] Model: ${model}, Stream: ${stream}, Think: ${think}, Messages: ${messages.length}, Images: ${images?.length || 0}`);

        let targetUrl = `${OLLAMA_URL}/api/chat`;
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
        };

        if (OPEN_WEBUI_URL && API_KEY) {
            targetUrl = `${OPEN_WEBUI_URL}/chat/completions`;
            headers["Authorization"] = `Bearer ${API_KEY}`;
        }

        let ollamaMessages = [...messages];

        if (images && Array.isArray(images) && images.length > 0) {
            const cleanImages = images.map((img: string) => {
                if (typeof img === "string" && img.startsWith("data:")) {
                    return img.split(",").slice(1).join(",");
                }
                return img;
            });

            for (let i = ollamaMessages.length - 1; i >= 0; i--) {
                if (ollamaMessages[i].role === "user") {
                    ollamaMessages[i] = { ...ollamaMessages[i], images: cleanImages };
                    log(`[Chat API] Attached ${cleanImages.length} image(s) to message[${i}]`);
                    break;
                }
            }
        }

        // Ollama に送信するペイロード（思考制御・最大トークン拡張を付与）
        const ollamaPayload: Record<string, any> = {
            model,
            messages: ollamaMessages,
            stream,
            think: stream ? think : false, // 非ストリーミング（タイトル生成・補完）は常に思考オフで即答
            options: {
                num_predict: 8192, // 途中で切れないよう最大出力トークンを拡張
                ...options,
            },
        };

        log(`[Chat API] Sending to ${targetUrl}`);

        const response = await fetch(targetUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(ollamaPayload),
            signal: controller.signal,
        });

        clearTimeout(timeoutId);
        log(`[Chat API] Response status: ${response.status}`);

        if (!response.ok) {
            const errorText = await response.text();
            log(`[Chat API] Error body: ${errorText.substring(0, 500)}`);
            return NextResponse.json(
                { error: `API Error: ${response.status} - ${errorText.substring(0, 200)}` },
                { status: response.status }
            );
        }

        if (stream) {
            const encoder = new TextEncoder();
            const decoder = new TextDecoder();

            const readableStream = new ReadableStream({
                async start(streamController) {
                    const reader = response.body?.getReader();
                    if (!reader) {
                        streamController.close();
                        return;
                    }

                    let buffer = ""; // パケット分断によるJSONパース失敗・文字欠落を防ぐバッファ
                    let firstChunk = true;
                    let fullResponse = "";

                    try {
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done) break;

                            buffer += decoder.decode(value, { stream: true });
                            const lines = buffer.split("\n");
                            // 最後の不完全な行は次回チャンクと結合するためバッファに残す
                            buffer = lines.pop() ?? "";

                            for (const line of lines) {
                                const trimmed = line.trim();
                                if (!trimmed) continue;

                                try {
                                    const data = JSON.parse(trimmed);

                                    if (data.error) {
                                        log(`[Chat API] Ollama error in stream: ${data.error}`);
                                        streamController.enqueue(encoder.encode(`\n\n⚠ Ollama Error: ${data.error}`));
                                        break;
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
                                } catch (e) {
                                    log(`[Chat API] JSON parse warning: ${trimmed.substring(0, 100)}`);
                                }
                            }
                        }

                        // ストリーム終了時にバッファに残った最後の1行を処理
                        if (buffer.trim()) {
                            try {
                                const data = JSON.parse(buffer.trim());
                                const content = data.message?.content || data.choices?.[0]?.delta?.content || "";
                                if (content) {
                                    fullResponse += content;
                                    streamController.enqueue(encoder.encode(content));
                                }
                            } catch (e) {
                                // 無視
                            }
                        }
                    } catch (error) {
                        log(`[Chat API] Stream Error: ${error}`);
                        streamController.error(error);
                    } finally {
                        streamController.close();
                        reader.releaseLock();
                    }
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
            return NextResponse.json(data);
        }
    } catch (error: any) {
        clearTimeout(timeoutId);
        log(`[Chat API] Fatal Error: ${error.name} - ${error.message}`);

        if (error.name === "AbortError") {
            return NextResponse.json(
                { error: "AIへのリクエストがタイムアウトしました。" },
                { status: 504 }
            );
        }

        return NextResponse.json(
            { error: `Chat Request Failed: ${error.message}` },
            { status: 500 }
        );
    }
}
