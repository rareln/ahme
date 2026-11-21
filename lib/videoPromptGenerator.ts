export interface VideoPromptMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export type VideoPromptStyle = "cinematic" | "concept-viz";

export interface VideoPromptStyleMeta {
  id: VideoPromptStyle;
  label: string;
  shortLabel: string;
  icon: string;
  description: string;
}

export const VIDEO_PROMPT_STYLES: Record<VideoPromptStyle, VideoPromptStyleMeta> =
  {
    cinematic: {
      id: "cinematic",
      label: "シネマティック（実写・映画風）",
      shortLabel: "シネマティック",
      icon: "🎥",
      description:
        "被写体の質感、自然光、レンズ表現、映画的なカメラワークを重視",
    },
    "concept-viz": {
      id: "concept-viz",
      label: "コンセプト・ビジュアライゼーション（抽象・科学・哲学イメージ）",
      shortLabel: "コンセプト・ビジュアライゼーション",
      icon: "🌌",
      description:
        "光の波動、量子・場のうねり、幾何学構造、洗練されたCG/VFX表現を重視",
    },
  };

/** 新規出力タブのタイトルを生成 */
export function getVideoPromptTabTitle(originalTitle: string): string {
  return `[Minimax] ${originalTitle}`;
}

/** スタイルのフル表示名 */
export function getVideoPromptStyleLabel(style: VideoPromptStyle): string {
  return VIDEO_PROMPT_STYLES[style].label;
}

/** スタイルの短縮表示名（進捗バー等向け） */
export function getVideoPromptStyleShortLabel(style: VideoPromptStyle): string {
  return VIDEO_PROMPT_STYLES[style].shortLabel;
}

const NON_GENERATION_MODEL_REGEX = /(?:embed|rerank|whisper|bge-)/i;
const DEFAULT_VIDEO_MODEL_PRIORITY = [
  "gemma4:12b",
  "gemma4:e4b",
  "gemma4:27b",
  "gemma4:latest",
  "gemma3:12b",
  "gemma3:27b",
  "gemma3:latest",
  "qwen2.5:14b",
  "qwen3:14b",
  "phi4:14b",
  "llama3:8b",
  "gemma3:4b",
];

/**
 * 利用可能なローカル Ollama モデル一覧から動画プロンプト生成に使用するモデルを選定する。
 * 1. AIパネルで現在選択中のモデル（存在する場合）を最優先
 * 2. 未選択時は gemma4:12b → gemma4:e4b → その他利用可能な生成モデルの順で自動解決
 */
export function selectVideoPromptModel(
  availableModels: string[],
  selectedAiModel?: string
): string {
  if (availableModels.length === 0) {
    throw new Error(
      "ローカル Ollama に利用可能なモデルが見つかりませんでした。"
    );
  }

  // 1. 現在選択中の AI モデルを優先（完全一致 → 大文字小文字無視）
  if (selectedAiModel && selectedAiModel.trim().length > 0) {
    const exactSelected = availableModels.find((m) => m === selectedAiModel);
    if (exactSelected) return exactSelected;

    const lowerSelected = selectedAiModel.toLowerCase();
    const ciSelected = availableModels.find(
      (m) => m.toLowerCase() === lowerSelected
    );
    if (ciSelected) return ciSelected;
  }

  const genCandidates = availableModels.filter(
    (m) => !NON_GENERATION_MODEL_REGEX.test(m)
  );
  const pool = genCandidates.length > 0 ? genCandidates : availableModels;

  // 2. gemma4:12b → gemma4:e4b → その他優先モデル（完全一致 → プレフィックス一致）
  for (const preferred of DEFAULT_VIDEO_MODEL_PRIORITY) {
    const exact = pool.find((m) => m.toLowerCase() === preferred);
    if (exact) return exact;
  }
  for (const preferred of DEFAULT_VIDEO_MODEL_PRIORITY) {
    const prefix = pool.find((m) => m.toLowerCase().startsWith(preferred));
    if (prefix) return prefix;
  }

  // 3. その他の gemma4 / gemma3 / 翻訳専用以外の生成モデル
  const otherGemma4 = pool.find((m) => m.toLowerCase().startsWith("gemma4"));
  if (otherGemma4) return otherGemma4;

  const otherGemma3 = pool.find((m) => m.toLowerCase().startsWith("gemma3"));
  if (otherGemma3) return otherGemma3;

  const nonTranslate = pool.find(
    (m) => !m.toLowerCase().startsWith("translategemma")
  );
  return nonTranslate ?? pool[0];
}

/** ローカル Ollama のモデル一覧を /api/models から取得する */
async function fetchLocalOllamaModels(): Promise<string[]> {
  const res = await fetch("/api/models", { cache: "no-store" });
  if (!res.ok) {
    let errMsg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data.error) errMsg = data.error;
    } catch {
      /* ignore */
    }
    throw new Error(`モデル一覧の取得に失敗しました: ${errMsg}`);
  }
  const data = await res.json();
  return Array.isArray(data.models) ? data.models : [];
}

/**
 * ローカル Ollama からモデル一覧を取得して動画プロンプト生成モデルを解決する。
 */
export async function resolveVideoPromptModel(
  selectedAiModel?: string,
  preloadedModels?: string[]
): Promise<string> {
  const models = preloadedModels ?? (await fetchLocalOllamaModels());
  return selectVideoPromptModel(models, selectedAiModel);
}

// ========================================
// 複数シーン分割ロジック
// ========================================

const LIST_ITEM_PREFIX_REGEX =
  /^[ \t]*(?:[-*・•][ \t]+|\d+[.)．][ \t]+|[①-⑳][ \t]*)/;
const HORIZONTAL_RULE_REGEX = /^[ \t]*(?:[-*_][ \t]*){3,}$/;
const HEADING_ONLY_REGEX = /^#{1,6}[ \t]+\S/;

/**
 * 入力された日本語テキストを 1 シーンずつの配列に分割する。
 * - 空行区切りの段落
 * - 水平線（--- / *** / ___）区切り
 * - 連続した箇条書き・番号付きリスト（各項目を 1 シーンとして分離）
 * - 単独の見出し行は直後の本文ブロックと結合して 1 シーンにする
 */
export function splitIntoVideoScenes(text: string): string[] {
  if (!text || text.trim().length === 0) return [];

  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  const rawBlocks: string[][] = [];
  let currentLines: string[] = [];

  const flushBlock = () => {
    if (currentLines.length > 0) {
      rawBlocks.push(currentLines);
      currentLines = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || HORIZONTAL_RULE_REGEX.test(trimmed)) {
      flushBlock();
      continue;
    }
    currentLines.push(line);
  }
  flushBlock();

  const expandedUnits: string[] = [];

  for (const blockLines of rawBlocks) {
    // ブロック内のトップレベル行が箇条書き／番号付きリストであれば項目単位に分割
    const firstNonIndented = blockLines.filter(
      (l) => !/^[ \t]{2,}/.test(l) || LIST_ITEM_PREFIX_REGEX.test(l)
    );
    const listLineCount = firstNonIndented.filter((l) =>
      LIST_ITEM_PREFIX_REGEX.test(l)
    ).length;

    if (listLineCount > 0 && listLineCount === firstNonIndented.length) {
      let currentItemLines: string[] = [];
      for (const l of blockLines) {
        if (LIST_ITEM_PREFIX_REGEX.test(l)) {
          if (currentItemLines.length > 0) {
            const joined = currentItemLines.join("\n").trim();
            if (joined) expandedUnits.push(joined);
          }
          currentItemLines = [l.replace(LIST_ITEM_PREFIX_REGEX, "").trim()];
        } else {
          currentItemLines.push(l.trim());
        }
      }
      if (currentItemLines.length > 0) {
        const joined = currentItemLines.join("\n").trim();
        if (joined) expandedUnits.push(joined);
      }
    } else {
      const joined = blockLines.join("\n").trim();
      if (joined) expandedUnits.push(joined);
    }
  }

  // 単独見出しブロックは直後の本文シーンへ統合（末尾単独の場合のみそのまま残す）
  const scenes: string[] = [];
  for (let i = 0; i < expandedUnits.length; i++) {
    const unit = expandedUnits[i];
    const isStandaloneHeading =
      !unit.includes("\n") && HEADING_ONLY_REGEX.test(unit);
    if (isStandaloneHeading && i + 1 < expandedUnits.length) {
      scenes.push(`${unit}\n${expandedUnits[i + 1]}`);
      i++;
    } else {
      scenes.push(unit);
    }
  }

  return scenes;
}

// ========================================
// Minimax / Hailuo AI H3 マルチモーダル システムプロンプト設計
// ========================================

/**
 * Minimax / Hailuo AI H3 の正式なマルチモーダル記述構文
 * （integrated_multimodal_description / overall_soundscape / non_diegetic_music）
 * に準拠したシステム・ユーザーメッセージを構築する。
 */
export function buildVideoPromptMessages(
  sceneText: string,
  style: VideoPromptStyle
): VideoPromptMessage[] {
  const styleDirective =
    style === "cinematic"
      ? [
          "Style Mode: Cinematic Live-Action Film.",
          "Visuals: Prioritize photorealistic subject textures (skin, fabric, weathered surfaces, water, foliage), authentic natural or motivated cinema lighting (golden hour, soft overcast, practical tungsten/neon, atmospheric haze), realistic physical motion, and genuine cinematography language (35mm or 50mm anamorphic lens, shallow depth of field, subtle film grain, naturalistic color grading).",
          "Soundscape (overall_soundscape): Design grounded, realistic diegetic Foley, environmental ambience, and room tone tightly synchronized with the on-screen actions (e.g., footsteps, fabric rustle, wind, rain, natural acoustic space).",
          "Music (non_diegetic_music): Design a subtle cinematic film score (e.g., warm strings, solo piano, intimate cello) with clear emotional pacing, subtle dynamics across the cut, and a clean ending or fade-out.",
        ].join(" ")
      : [
          "Style Mode: Concept Visualization (Abstract, Scientific & Philosophical Imagery for editorial essays and note articles).",
          "Visuals: Transform abstract concepts into concrete, filmable visual metaphors rendered in refined high-end CG/VFX (luminous wave interference, subtle quantum field undulations, floating light particles, translucent geometric lattices, refractive glass/energy ribbons, cosmic spatial expanse, volumetric glow, macro-to-cosmic spatial transitions, clean dark or luminous studio space).",
          "Soundscape (overall_soundscape): Design refined, tactile spatial sound effects synchronized with the visual physics (e.g., low-frequency resonant hum, crystalline harmonic shimmers, airy wave sweeps, ethereal spatial reverb, subtle energy ripple at the cut).",
          "Music (non_diegetic_music): Design an atmospheric ambient or minimalist electronic score (e.g., deep low-frequency ambient drone, warm analog synth pads, sparse reverberant harmonics) with gentle dynamic evolution across the cut and a clean atmospheric tail.",
        ].join(" ");

  const systemPrompt = [
    "You are an expert AI video & audio director specializing in crafting official Minimax / Hailuo AI H3 multimodal prompts.",
    styleDirective,
    "Mandatory Minimax H3 Multimodal Rules:",
    "- Inside the ```text``` block, you MUST output ALL THREE keys in exact lowercase snake_case verbatim: `integrated_multimodal_description:`, `overall_soundscape:`, and `non_diegetic_music:`, separated by a blank line.",
    "- Even if the Japanese input is an abstract philosophical, scientific, or essay excerpt, NEVER translate abstract concepts literally into unfilmable prose. Convert them into concrete, filmable visual imagery.",
    "- Structure `integrated_multimodal_description:` as a cohesive multi-shot sequence (by default two shots: `[Shot 1]` and `[Shot 2] At 00:04.000, the camera cuts to ...`, or additional timed cuts when appropriate). In `[Shot 1]`, specify visual style, detailed subject appearance, environment & lighting, steady camera movement, and natural physical motion. In `[Shot 2]`, specify the cut timecode (`At 00:04.000, the camera cuts to ...`), framing/lighting change, motion, and explicitly preserve visual continuity across cuts using `the same ...` (e.g., `the same person`, `the same glowing geometric lattice`).",
    "- End `integrated_multimodal_description:` with an explicit anti-artifact quality constraint such as `No extra text, subtitle, or watermark appears.` (tailor cleanly to the scene, e.g., `No extra people, text, subtitle, or watermark appears.`).",
    "- Dialogue & Narration handling: ONLY when the Japanese input explicitly includes dialogue or narration, embed it in the appropriate shot using a speaker ID and `<d>[Japanese] セリフ</d>` (or `<d>[English] dialogue</d>` if English speech is specified). If it is narration/voiceover, explicitly state `off-screen voiceover` and include `No person appears on screen, and no visible lips move.`. If the input has NO dialogue or narration, do NOT invent any speech; keep it purely visual.",
    "- Write `overall_soundscape:` in concrete English describing diegetic sound effects, environmental ambience, and room tone synced to the visual events.",
    "- Write `non_diegetic_music:` in concrete English describing BGM, instrumentation, emotional progression, and ending/stop timing.",
    "- Output ONLY the exact Markdown template below. Do NOT include greetings, preambles, introductions, Scene headers, repetitions of the original Japanese text, or closing remarks:",
    "",
    "**【Minimax H3 マルチモーダルプロンプト】**",
    "```text",
    "integrated_multimodal_description: [Shot 1] <English visual description for Shot 1> [Shot 2] At 00:04.000, the camera cuts to <English visual description for Shot 2 maintaining continuity with 'the same ...'>. No extra text, subtitle, or watermark appears.",
    "",
    "overall_soundscape: <Concrete English description of synchronized sound effects, ambience, and room tone>",
    "",
    "non_diegetic_music: <Concrete English description of BGM, instruments, progression, and ending/stop timing>",
    "```",
    "",
    "**【構成・演出解説】**",
    "- **ショット構成・カメラ:** <Shot 1 / Shot 2 の意図とタイムコード設計を日本語で簡潔に解説>",
    "- **音響・BGM設計:** <overall_soundscape と non_diegetic_music の狙いを日本語で簡潔に解説>",
  ].join("\n");

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: sceneText },
  ];
}

// ========================================
// サニタイズ & 統一 Markdown フォーマット整形
// ========================================

const LEADING_CHATTER_REGEX =
  /^[ \t]*(?:\*{1,2})?(?:(?:Sure|Certainly|Of course|Here(?:['’]s| is))[^\n]*[:：!！.]|承知(?:いた)?しました[^\n]*|はい[、,][^\n]*|以下(?:に|は|が)[^\n]*プロンプト[^\n]*[:：]|Minimax[^\n]*プロンプト[^\n]*作成[^\n]*[:：])(?:\*{1,2})?[ \t]*\n*/i;

const ECHOED_SCENE_HEADER_REGEX =
  /^[ \t]*#{1,4}[ \t]*Scene[ \t]*\d+[^\n]*\n*/i;

const ECHOED_ORIGINAL_BLOCK_REGEX =
  /^[ \t]*(?:\*{1,2})?【元の日本語シーン】(?:\*{1,2})?[ \t]*\n(?:[ \t]*>[^\n]*(?:\n|$))+/;

const TRAILING_CHATTER_REGEX =
  /(?:^|\n)[ \t]*(?:I hope this helps[^\n]*|Let me know if[^\n]*|Feel free to[^\n]*|いかがでしたでしょうか[^\n]*|ご希望があれば[^\n]*|必要に応じて[^\n]*調整してください[^\n]*|以上が[^\n]*プロンプトです[^\n]*)[ \t]*$/i;

const ECHOED_RULES_REGEX =
  /^[ \t]*(?:#{1,6}[ \t]+|\*{1,2})?(?:STRICT RULES|Strict Rules|Mandatory Minimax H3 Multimodal Rules|Core visual engineering principles|厳守事項)(?:\*{1,2})?[ \t]*[:：][\s\S]*?(?=\*\*【Minimax|integrated_multimodal_description[ \t]*:|$)/im;

/** 元の日本語シーンを引用ブロック形式のヘッダーに整形 */
export function formatSceneHeader(
  sceneIndex: number,
  originalScene: string
): string {
  const quotedLines = originalScene
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (line.trim().length > 0 ? `> ${line}` : ">"))
    .join("\n");

  return `### Scene ${sceneIndex + 1}\n**【元の日本語シーン】**\n${quotedLines}`;
}

/**
 * LLM が生成した動画プロンプト本文から余計な挨拶・前置き・オウム返し・後書きを除去する。
 */
export function sanitizeVideoPromptBody(rawText: string): string {
  if (!rawText) return "";

  let cleaned = rawText.replace(/\r\n?/g, "\n");

  for (let pass = 0; pass < 6; pass++) {
    const before = cleaned;
    cleaned = cleaned.replace(/^(?:[ \t]*\n)+/, "");
    cleaned = cleaned.replace(LEADING_CHATTER_REGEX, "");
    cleaned = cleaned.replace(ECHOED_SCENE_HEADER_REGEX, "");
    cleaned = cleaned.replace(ECHOED_ORIGINAL_BLOCK_REGEX, "");
    cleaned = cleaned.replace(ECHOED_RULES_REGEX, "");
    cleaned = cleaned.replace(TRAILING_CHATTER_REGEX, "");
    cleaned = cleaned.replace(/\n+[ \t]*---[ \t]*$/, "");
    if (cleaned === before) break;
  }

  cleaned = cleaned.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n");
  cleaned = cleaned.replace(/^(?:[ \t]*\n)+/, "").trimEnd();

  return cleaned;
}

/** 各マルチモーダルフィールド値を1つの連続した自然な文へ正規化（<d>タグや[Shot N]は保持） */
function cleanMultimodalFieldValue(rawValue: string): string {
  let text = rawValue.replace(/\r\n?/g, "\n").trim();

  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }

  text = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ");

  return text.replace(/[ \t]{2,}/g, " ").trim();
}

interface ParsedMultimodalFields {
  integrated_multimodal_description: string;
  overall_soundscape: string;
  non_diegetic_music: string;
}

/**
 * Minimax H3 の3つのマルチモーダルキーを抽出し、必ず小文字スネークケースで正規化する。
 */
function parseMultimodalFields(source: string): ParsedMultimodalFields | null {
  if (!source) return null;

  // キー名の表記揺れ（太字・大文字・スペース・コロン位置等）も吸収して抽出
  const normalizedKeys = source
    .replace(/\r\n?/g, "\n")
    .replace(
      /(?:^|\n)[ \t]*(?:[-*•][ \t]+)?(?:\*{1,2}|`)?integrated[ _]multimodal[ _]description(?:\*{1,2}|`)?[ \t]*[:：](?:\*{1,2}|`)?/gi,
      "\nintegrated_multimodal_description:"
    )
    .replace(
      /(?:^|\n)[ \t]*(?:[-*•][ \t]+)?(?:\*{1,2}|`)?overall[ _]soundscape(?:\*{1,2}|`)?[ \t]*[:：](?:\*{1,2}|`)?/gi,
      "\noverall_soundscape:"
    )
    .replace(
      /(?:^|\n)[ \t]*(?:[-*•][ \t]+)?(?:\*{1,2}|`)?non[ _-]diegetic[ _]music(?:\*{1,2}|`)?[ \t]*[:：](?:\*{1,2}|`)?/gi,
      "\nnon_diegetic_music:"
    );

  const descMatch = normalizedKeys.match(
    /(?:^|\n)integrated_multimodal_description:[ \t]*([\s\S]*?)(?=\noverall_soundscape:|\nnon_diegetic_music:|\n```|\n\*\*【|$)/
  );
  const soundMatch = normalizedKeys.match(
    /(?:^|\n)overall_soundscape:[ \t]*([\s\S]*?)(?=\nnon_diegetic_music:|\nintegrated_multimodal_description:|\n```|\n\*\*【|$)/
  );
  const musicMatch = normalizedKeys.match(
    /(?:^|\n)non_diegetic_music:[ \t]*([\s\S]*?)(?=\nintegrated_multimodal_description:|\noverall_soundscape:|\n```|\n\*\*【|$)/
  );

  if (!descMatch || !descMatch[1].trim()) {
    return null;
  }

  return {
    integrated_multimodal_description: cleanMultimodalFieldValue(descMatch[1]),
    overall_soundscape: soundMatch?.[1]?.trim()
      ? cleanMultimodalFieldValue(soundMatch[1])
      : "Subtle natural room tone and ambient spatial texture synchronized with the visual motion.",
    non_diegetic_music: musicMatch?.[1]?.trim()
      ? cleanMultimodalFieldValue(musicMatch[1])
      : "Minimal atmospheric ambient score that softly builds across the cut and fades cleanly at the end.",
  };
}

/** 解説項目（ショット構成・カメラ / 音響・BGM設計）を安全に抽出 */
function extractCommentaryField(
  text: string,
  labelPattern: RegExp
): string | null {
  const match = text.match(labelPattern);
  if (!match || !match[1]) return null;
  const value = match[1].trim().replace(/^\*+|\*+$/g, "").trim();
  return value.length > 0 ? value : null;
}

/**
 * 1シーン分の出力を Minimax H3 マルチモーダル統一 Markdown フォーマットへ組み立てる。
 * - isFinal=false（ストリーミング中）: ヘッダー + サニタイズ済みライブ本文をリアルタイム表示
 * - isFinal=true（完了時）: 3キー（小文字スネークケース）＋日本語解説＋区切り線 `---` へ正規化
 */
export function formatVideoSceneMarkdown(
  sceneIndex: number,
  originalScene: string,
  rawBody: string,
  isFinal: boolean
): string {
  const header = formatSceneHeader(sceneIndex, originalScene);
  const cleanedBody = sanitizeVideoPromptBody(rawBody);

  if (!isFinal) {
    if (!cleanedBody) return `${header}\n\n`;
    return `${header}\n\n${cleanedBody}`;
  }

  // 完了時: コードブロック内を優先しつつ、ブロック外に漏れたキーも救済して3キーを抽出
  const codeBlockMatch = cleanedBody.match(
    /```(?:text|txt|prompt|markdown|yaml)?\s*\n([\s\S]*?)```/i
  );
  const commentarySplit = cleanedBody.split(/\n+\*?\*?【(?:構成|演出)[^\n】]*】/)[0] ?? cleanedBody;

  let fields: ParsedMultimodalFields | null = null;
  if (codeBlockMatch && codeBlockMatch[1].trim().length > 0) {
    const insideFields = parseMultimodalFields(codeBlockMatch[1]);
    const outerFields = parseMultimodalFields(commentarySplit);
    if (insideFields) {
      fields = {
        integrated_multimodal_description:
          insideFields.integrated_multimodal_description,
        overall_soundscape:
          codeBlockMatch[1].toLowerCase().includes("soundscape")
            ? insideFields.overall_soundscape
            : (outerFields?.overall_soundscape ?? insideFields.overall_soundscape),
        non_diegetic_music:
          codeBlockMatch[1].toLowerCase().includes("music")
            ? insideFields.non_diegetic_music
            : (outerFields?.non_diegetic_music ?? insideFields.non_diegetic_music),
      };
    }
  }
  if (!fields) {
    fields = parseMultimodalFields(commentarySplit);
  }

  const shotCameraNote = extractCommentaryField(
    cleanedBody,
    /(?:^|\n)[ \t]*(?:[-*・•][ \t]+)?\*?\*?(?:ショット構成・カメラ|ショット構成|カメラワーク)(?:\*?\*?)[ \t]*[:：]\*?\*?[ \t]*([^\n]+)/
  );
  const audioBgmNote = extractCommentaryField(
    cleanedBody,
    /(?:^|\n)[ \t]*(?:[-*・•][ \t]+)?\*?\*?(?:音響・BGM設計|音響設計|サウンド・BGM設計|ライティング(?:・質感|と質感)?)(?:\*?\*?)[ \t]*[:：]\*?\*?[ \t]*([^\n]+)/
  );

  if (fields) {
    const resolvedShotCamera =
      shotCameraNote ??
      "Shot 1 で世界観と被写体を提示し、00:04.000 のカット切り替え（Shot 2）で同一被写体を維持しつつ構図と視覚的変化を演出しています。";
    const resolvedAudioBgm =
      audioBgmNote ??
      "映像の物理的な動きに同期した環境音・効果音（overall_soundscape）と、シーンの空気感と展開を支えるBGM（non_diegetic_music）を組み合わせています。";

    return [
      header,
      "",
      "**【Minimax H3 マルチモーダルプロンプト】**",
      "```text",
      `integrated_multimodal_description: ${fields.integrated_multimodal_description}`,
      "",
      `overall_soundscape: ${fields.overall_soundscape}`,
      "",
      `non_diegetic_music: ${fields.non_diegetic_music}`,
      "```",
      "",
      "**【構成・演出解説】**",
      `- **ショット構成・カメラ:** ${resolvedShotCamera}`,
      `- **音響・BGM設計:** ${resolvedAudioBgm}`,
      "",
      "---",
    ].join("\n");
  }

  // フォールバック: 非定型出力でも内容を欠落させず区切り線を付与
  if (!cleanedBody) {
    return `${header}\n\n---`;
  }
  return `${header}\n\n${cleanedBody}\n\n---`;
}

/** 複数シーンの出力を綺麗に連結 */
export function joinVideoScenes(prefix: string, sceneMarkdown: string): string {
  if (!sceneMarkdown) return prefix;
  if (!prefix) return sceneMarkdown;
  return `${prefix}\n\n${sceneMarkdown}`;
}

// ========================================
// ローカル Ollama ストリーミング生成
// ========================================

export interface GenerateVideoPromptStreamParams {
  sceneIndex: number;
  sceneText: string;
  style: VideoPromptStyle;
  model: string;
  signal: AbortSignal;
  onFormattedUpdate?: (formattedScene: string) => void;
}

/**
 * 既存の /api/chat (stream: true, think: false) を利用して
 * 1シーン分の Minimax H3 動画プロンプトをストリーミング生成する（完全ローカル完結）。
 */
export async function generateVideoPromptStream({
  sceneIndex,
  sceneText,
  style,
  model,
  signal,
  onFormattedUpdate,
}: GenerateVideoPromptStreamParams): Promise<string> {
  const messages = buildVideoPromptMessages(sceneText, style);

  // 通信開始直後にシーン見出しと元テキスト引用を即時表示
  onFormattedUpdate?.(formatVideoSceneMarkdown(sceneIndex, sceneText, "", false));

  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      think: false,
      options: {
        temperature: 0.55,
      },
    }),
    signal,
  });

  if (!response.ok) {
    const text = await response.text();
    let errMsg = `HTTP ${response.status}`;
    try {
      const json = JSON.parse(text);
      errMsg = json.error || errMsg;
    } catch {
      errMsg = text.substring(0, 120) || errMsg;
    }
    throw new Error(errMsg);
  }

  if (!response.body) {
    throw new Error("動画プロンプト生成のレスポンスストリームが空です。");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let rawResult = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const delta = decoder.decode(value, { stream: true });
      if (delta) {
        rawResult += delta;
        if (onFormattedUpdate) {
          onFormattedUpdate(
            formatVideoSceneMarkdown(sceneIndex, sceneText, rawResult, false)
          );
        }
      }
    }

    const tail = decoder.decode();
    if (tail) {
      rawResult += tail;
      if (onFormattedUpdate) {
        onFormattedUpdate(
          formatVideoSceneMarkdown(sceneIndex, sceneText, rawResult, false)
        );
      }
    }
  } finally {
    reader.releaseLock();
  }

  return formatVideoSceneMarkdown(sceneIndex, sceneText, rawResult, true);
}
