import fs from "fs";

/**
 * サーバー側 API ルート向けの動的環境変数ローダー。
 * Electron メインプロセスが渡す AHME_ENV_FILE（userData/.env）の変更を mtime で検知し、
 * 設定ダイアログから変更した OLLAMA_API_URL / TAVILY_API_KEY 等をサーバー再起動なしで即時反映する。
 */

let cachedPath: string | null = null;
let cachedMtimeMs = -1;
let cachedValues: Record<string, string> = {};

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function loadDynamicEnv(): Record<string, string> {
  const envFile = process.env.AHME_ENV_FILE;
  if (!envFile) return {};

  try {
    const stat = fs.statSync(envFile);
    if (cachedPath === envFile && cachedMtimeMs === stat.mtimeMs) {
      return cachedValues;
    }
    const content = fs.readFileSync(envFile, "utf8");
    cachedPath = envFile;
    cachedMtimeMs = stat.mtimeMs;
    cachedValues = parseDotEnv(content);
    return cachedValues;
  } catch {
    cachedPath = envFile;
    cachedMtimeMs = -1;
    cachedValues = {};
    return {};
  }
}

export function getRuntimeEnv(key: string): string | undefined {
  const dynamic = loadDynamicEnv();
  if (Object.prototype.hasOwnProperty.call(dynamic, key)) {
    const value = dynamic[key];
    return value.length > 0 ? value : undefined;
  }
  const fallback = process.env[key];
  return fallback && fallback.length > 0 ? fallback : undefined;
}

export function getOllamaUrl(): string {
  const raw =
    getRuntimeEnv("OLLAMA_API_URL") ||
    getRuntimeEnv("NEXT_PUBLIC_OLLAMA_HOST") ||
    "http://localhost:11434";
  return raw.replace(/\/+$/, "");
}
