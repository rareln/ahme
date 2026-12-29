import { NextResponse } from "next/server";
import { getOllamaUrl } from "@/lib/runtimeEnv";

export const runtime = "nodejs";

interface OllamaTagModel {
    name?: string;
}

export async function GET() {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
        const ollamaUrl = getOllamaUrl();
        console.log(`[Models API] Fetching from: ${ollamaUrl}/api/tags`);
        const response = await fetch(`${ollamaUrl}/api/tags`, {
            method: "GET",
            headers: { "Accept": "application/json" },
            signal: controller.signal,
        });

        clearTimeout(timeoutId);
        console.log(`[Models API] Status: ${response.status}`);

        if (!response.ok) {
            const text = await response.text();
            console.error(`[Models API] Error Response: ${text}`);
            return NextResponse.json(
                { error: `Ollama API エラー (${response.status})` },
                { status: response.status }
            );
        }

        const data = await response.json();

        let models: string[] = [];
        if (data.models && Array.isArray(data.models)) {
            models = (data.models as OllamaTagModel[])
                .map((m) => m.name)
                .filter((name): name is string => typeof name === "string" && name.length > 0);
        }
        console.log(`[Models API] Found ${models.length} models: ${models.join(", ")}`);

        return NextResponse.json({ models });
    } catch (error: unknown) {
        clearTimeout(timeoutId);
        const errName = error instanceof Error ? error.name : "Error";
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error(`[Models API] Fatal Error: ${errName} - ${errMsg}`);

        const message = errName === "AbortError"
            ? "Ollama への接続がタイムアウトしました。Ollama が起動しているか確認してください。"
            : `Ollama への接続に失敗しました: ${errMsg}`;

        return NextResponse.json({ error: message }, { status: 500 });
    }
}
