export type TranslationDirection = "ja-to-en" | "en-to-ja";

export const PREFERRED_TRANSLATION_MODEL = "TranslateGemma:latest";

export interface TranslationMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** 翻訳先タブのタイトルを生成 */
export function getTranslationTabTitle(
  originalTitle: string,
  direction: TranslationDirection
): string {
  const prefix = direction === "ja-to-en" ? "[EN]" : "[JA]";
  return `${prefix} ${originalTitle}`;
}

/** 翻訳方向の表示ラベル */
export function getDirectionLabel(direction: TranslationDirection): string {
  return direction === "ja-to-en" ? "日 → 英" : "英 → 日";
}

interface AtomicBlock {
  text: string;
  isProtected: boolean; // コードブロックやディスプレイ数式ブロックなど途中分割を避けるべきブロック
}

/**
 * テキストを空行（段落）単位の不可分ブロックへ分解する。
 * フェンスコードブロック (``` / ~~~) やディスプレイ数式ブロック ($$ ... $$) の
 * 内部に含まれる空行では分割しない。
 */
function parseAtomicBlocks(text: string): AtomicBlock[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");

  const blocks: AtomicBlock[] = [];
  let currentLines: string[] = [];
  let currentHasProtected = false;
  let inFence: { char: string; length: number } | null = null;
  let inDisplayMath = false;

  const flush = () => {
    if (currentLines.length > 0) {
      const joined = currentLines.join("\n").trimEnd();
      if (joined.trim().length > 0) {
        blocks.push({ text: joined, isProtected: currentHasProtected });
      }
      currentLines = [];
      currentHasProtected = false;
    }
  };

  for (const line of lines) {
    if (inFence) {
      currentLines.push(line);
      const closeMatch = line.match(/^\s*([`~]{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === inFence.char &&
        closeMatch[1].length >= inFence.length
      ) {
        inFence = null;
      }
      continue;
    }

    if (inDisplayMath) {
      currentLines.push(line);
      if (line.trim() === "$$" || line.trimEnd().endsWith("$$")) {
        inDisplayMath = false;
      }
      continue;
    }

    const fenceOpenMatch = line.match(/^\s*([`~]{3,})/);
    if (fenceOpenMatch) {
      currentLines.push(line);
      currentHasProtected = true;
      inFence = {
        char: fenceOpenMatch[1][0],
        length: fenceOpenMatch[1].length,
      };
      continue;
    }

    const trimmed = line.trim();
    if (trimmed === "$$") {
      currentLines.push(line);
      currentHasProtected = true;
      inDisplayMath = true;
      continue;
    }

    if (trimmed === "") {
      flush();
      continue;
    }

    currentLines.push(line);
  }

  flush();
  return blocks;
}

/**
 * 1つの段落が上限文字数を超えている場合に、改行や文境界で安全に分割する。
 */
function splitOversizedParagraph(text: string, targetChars: number): string[] {
  if (text.length <= targetChars) return [text];

  // まず単一改行で分割を試みる
  const lines = text.split("\n");
  if (lines.length > 1) {
    const parts: string[] = [];
    let current = "";
    for (const line of lines) {
      if (line.length > targetChars) {
        if (current) {
          parts.push(current);
          current = "";
        }
        parts.push(...splitBySentences(line, targetChars));
      } else if (!current) {
        current = line;
      } else if (current.length + 1 + line.length <= targetChars) {
        current += "\n" + line;
      } else {
        parts.push(current);
        current = line;
      }
    }
    if (current) parts.push(current);
    return parts;
  }

  return splitBySentences(text, targetChars);
}

/** 文境界（句点・ピリオド等）を優先して分割する */
function splitBySentences(text: string, targetChars: number): string[] {
  if (text.length <= targetChars) return [text];

  const sentences = text.match(/[^。！？.!?\n]+[。！？.!?]*\s*/g) ?? [text];
  const parts: string[] = [];
  let current = "";

  for (const sentence of sentences) {
    if (sentence.length > targetChars) {
      if (current) {
        parts.push(current.trimEnd());
        current = "";
      }
      for (let i = 0; i < sentence.length; i += targetChars) {
        parts.push(sentence.slice(i, i + targetChars));
      }
    } else if (!current) {
      current = sentence;
    } else if (current.length + sentence.length <= targetChars) {
      current += sentence;
    } else {
      parts.push(current.trimEnd());
      current = sentence;
    }
  }

  if (current.trim().length > 0) {
    parts.push(current.trimEnd());
  }

  return parts;
}

/**
 * 長文テキストを段落（空行）単位でおおよそ 800〜1,200 文字程度のチャンクに自動分割する。
 * Markdown のコードブロックや LaTeX 数式ブロックの構文を途中で分断しないよう保護する。
 */
export function splitIntoTranslationChunks(
  text: string,
  minTargetChars = 800,
  maxTargetChars = 1200
): string[] {
  if (!text || text.trim().length === 0) return [];

  const blocks = parseAtomicBlocks(text);
  if (blocks.length === 0) return [];

  const preferredLimit = Math.round((minTargetChars + maxTargetChars) / 2);
  const chunks: string[] = [];
  let currentBlocks: string[] = [];
  let currentLength = 0;

  const isHeadingOnly = (blockText: string) =>
    /^#{1,6}\s+\S/.test(blockText) && !blockText.includes("\n");

  const flushCurrent = (carryTrailingHeading = false): string | null => {
    if (currentBlocks.length === 0) return null;

    let carried: string | null = null;
    if (
      carryTrailingHeading &&
      currentBlocks.length > 1 &&
      isHeadingOnly(currentBlocks[currentBlocks.length - 1])
    ) {
      carried = currentBlocks.pop()!;
    }

    chunks.push(currentBlocks.join("\n\n"));
    currentBlocks = [];
    currentLength = 0;
    return carried;
  };

  for (const block of blocks) {
    // 保護対象でない単一大段落が上限を超える場合は細分化
    const subTexts =
      !block.isProtected && block.text.length > maxTargetChars
        ? splitOversizedParagraph(block.text, preferredLimit)
        : [block.text];

    for (const part of subTexts) {
      if (currentBlocks.length === 0) {
        currentBlocks.push(part);
        currentLength = part.length;
        continue;
      }

      const projectedLength = currentLength + 2 + part.length;
      const shouldAppend =
        projectedLength <= preferredLimit ||
        (currentLength < minTargetChars && projectedLength <= maxTargetChars);

      if (shouldAppend) {
        currentBlocks.push(part);
        currentLength = projectedLength;
      } else {
        const carriedHeading = flushCurrent(true);
        if (carriedHeading) {
          currentBlocks.push(carriedHeading);
          currentLength = carriedHeading.length;
          if (currentLength + 2 + part.length <= maxTargetChars) {
            currentBlocks.push(part);
            currentLength += 2 + part.length;
          } else {
            flushCurrent(false);
            currentBlocks.push(part);
            currentLength = part.length;
          }
        } else {
          currentBlocks.push(part);
          currentLength = part.length;
        }
      }
    }
  }

  flushCurrent(false);
  return chunks;
}

export interface TranslationPromptOptions {
  /** 日→英リトライ時に未翻訳（日本語残留）を厳格に禁止する強調指示を付与 */
  strictNoJapanese?: boolean;
}

/**
 * 翻訳用の厳密なシステム・ユーザープロンプトを構築する。
 * システムロールに翻訳規約を集約し、ユーザーロールには翻訳対象本文のみを渡すことで、
 * モデルによるルール文のオウム返しやチャット的前置き文の混入を抑止する。
 */
export function buildTranslationMessages(
  chunk: string,
  direction: TranslationDirection,
  options: TranslationPromptOptions = {}
): TranslationMessage[] {
  if (direction === "ja-to-en") {
    const strictEmphasis = options.strictNoJapanese
      ? " IMPORTANT: Translate ALL Japanese text into English. Do NOT leave any Japanese characters."
      : "";

    return [
      {
        role: "system",
        content:
          "You are a professional Japanese (ja) to English (en) document translator. " +
          "Translate the user's Japanese text completely and accurately into natural English without omitting, shortening, or summarizing any content. " +
          "Preserve all Markdown syntax and document structure exactly as in the source, including headings (#), bullet and numbered lists, bold (**...**), italics (*...*), blockquotes (>), tables, links, horizontal rules (---), inline code (`...`), and fenced code blocks (```...```), keeping program code and language tags inside code blocks unchanged. " +
          "Preserve all LaTeX math syntax ($...$ and $$...$$) and their expressions untouched. " +
          "Output ONLY the translated text itself. Never include preambles (such as 'Here is the translation:'), summaries, explanations, notes, or any repetition of these instructions." +
          strictEmphasis,
      },
      {
        role: "user",
        content: chunk,
      },
    ];
  }

  return [
    {
      role: "system",
      content:
        "あなたはプロフェッショナルな英語（en）から日本語（ja）へのドキュメント翻訳者です。" +
        "ユーザーが入力する英語テキストを省略・短縮・要約せず、すべての文と段落を漏れなく正確かつ自然な日本語へ忠実に翻訳してください。" +
        "Markdownの見出し（#）、リスト、太字（**...**）、斜体（*...*）、引用（>）、テーブル、リンク、水平線（---）、インラインコード（`...`）、コードブロック（```...```）の構文はそのまま厳密に維持し、コードブロック内のプログラムコードや言語指定子は変更しないでください。" +
        "LaTeX数式（$...$ および $$...$$）の構文と中身は一切変更せずそのまま維持してください。" +
        "要約や解説、前置き（例：「以下は翻訳結果です：」）、後書き、およびこの指示文の復唱は一切含めず、翻訳結果の本文のみを出力してください。",
    },
    {
      role: "user",
      content: chunk,
    },
  ];
}

// ========================================
// 翻訳結果の後処理サニタイズフィルタ
// ========================================

const RULE_HEADER_LINE_REGEX =
  /^[ \t]*(?:#{1,6}[ \t]+|\*{1,2})?(?:STRICT RULES|Strict Rules|厳守事項)(?:\*{1,2})?[ \t]*[:：]/i;

const RULE_SYSTEM_LEADIN_REGEX =
  /^[ \t]*(?:You are a professional Japanese(?:-to-English| \(ja\) to English \(en\))|Translate the user's Japanese text into accurate|あなたはプロフェッショナルな英語(?:から日本語|（en）から日本語)|入力された英語テキストを、正確で自然な日本語)/i;

const RULE_ITEM_LINE_REGEX = /^[ \t]*(?:(\d+)[.)]\s+|[-*•]\s+)/;

const RULE_KEYWORDS_REGEX =
  /(?:Output ONLY|Do NOT include|Do NOT omit|summaries|preambles|Strictly preserve|Preserve all Markdown|Markdown syntax|fenced code blocks|inline code|unchanged|language identifiers|LaTeX math syntax|untouched|要約や解説|前置き|翻訳結果のみ|省略・短縮・要約|Markdown\s*の?見出し|コードブロック|インラインコード|LaTeX\s*数式|そのまま(?:厳密に)?維持)/i;

const RULE_TERMINATOR_REGEX =
  /(?:LaTeX math syntax[^\n]*|untouched\.?|LaTeX\s*数式[^\n]*そのまま(?:厳密に)?維持[^\n]*)/i;

const PREAMBLE_START_REGEX =
  /^[ \t]*(?:\*{1,2})?(?:(?:(?:Sure|Certainly|Of course)[,!.]?\s+)?Here(?:['’]s| is) the (?:(?:English|Japanese|translated)\s+)*(?:translation|translated text)[^\n:：]*[:：]|(?:English|Japanese)\s+translation[ \t]*[:：]|Translation[ \t]*[:：]|以下[はがに]翻訳[^\n:：]*[:：]|翻訳結果[はが][^\n:：]*[:：]|翻訳[はが]以下の通り[^\n:：]*[:：]|(?:英訳|日本語訳|和訳)[ \t]*[:：])(?:\*{1,2})?[ \t]*\n?/i;

const POSTSCRIPT_END_REGEX =
  /(?:^|\n)[ \t]*(?:\*|_)?(?:Note[ \t]*:[ \t]*(?:All[ \t]+)?(?:Markdown|LaTeX)[^\n]*(?:preserved|maintained|intact|unchanged)[^\n]*|I have preserved all Markdown[^\n]*|(?:※[ \t]*)?Markdown(?:および|や)LaTeX[^\n]*(?:維持|保持)[^\n]*)(?:\*|_)?[ \t]*$/i;

/**
 * チャンク内の任意位置（冒頭・途中・末尾）に混入したシステム指示のオウム返しブロックを除去する。
 * フェンスコードブロック内は保護し、本文中の正当なMarkdown/LaTeX記述を誤削除しないよう行単位で判定する。
 */
function stripEchoedRuleBlocks(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence: { char: string; length: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (inFence) {
      out.push(line);
      const closeMatch = line.match(/^\s*([`~]{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === inFence.char &&
        closeMatch[1].length >= inFence.length
      ) {
        inFence = null;
      }
      continue;
    }

    if (RULE_HEADER_LINE_REGEX.test(line)) {
      // 直前にシステムプロンプト冒頭文がオウム返しされていた場合も除去
      let trimIdx = out.length - 1;
      while (trimIdx >= 0 && out[trimIdx].trim() === "") {
        trimIdx--;
      }
      let removedLeadin = false;
      while (trimIdx >= 0 && RULE_SYSTEM_LEADIN_REGEX.test(out[trimIdx])) {
        out.splice(trimIdx, 1);
        trimIdx--;
        removedLeadin = true;
      }
      if (removedLeadin) {
        while (out.length > 0 && out[out.length - 1].trim() === "") {
          out.pop();
        }
      }

      // 1行に潰れて出力されたケース（同一行の末尾に本文が続く場合は本文を残す）
      if (RULE_TERMINATOR_REGEX.test(line)) {
        const inlineRemainder = line.replace(
          /^[ \t]*(?:#{1,6}[ \t]+|\*{1,2})?(?:STRICT RULES|Strict Rules|厳守事項)(?:\*{1,2})?[ \t]*[:：][^\n]*?(?:LaTeX math syntax[^\n]*?untouched\.?|untouched\.?|LaTeX\s*数式[^\n]*そのまま(?:厳密に)?維持[^\n]*[。.]?)[ \t]*/i,
          ""
        );
        if (inlineRemainder.trim().length > 0 && inlineRemainder !== line) {
          out.push(inlineRemainder);
        }
        continue;
      }

      // 後続のルール項目行を消費
      let lastRuleNum = 0;
      let j = i + 1;
      while (j < lines.length) {
        const candidate = lines[j];
        const trimmed = candidate.trim();

        if (trimmed === "") {
          // 空行の先に続きのルール項目があるか先読み
          let k = j + 1;
          while (k < lines.length && lines[k].trim() === "") {
            k++;
          }
          if (k < lines.length) {
            const nextLine = lines[k];
            const nextItemMatch = nextLine.match(RULE_ITEM_LINE_REGEX);
            const nextNum = nextItemMatch?.[1]
              ? parseInt(nextItemMatch[1], 10)
              : null;
            const isContinuationItem =
              (nextNum !== null &&
                nextNum === lastRuleNum + 1 &&
                nextNum <= 8) ||
              (nextItemMatch !== null && RULE_KEYWORDS_REGEX.test(nextLine));
            if (isContinuationItem) {
              j++;
              continue;
            }
          }
          break;
        }

        const itemMatch = candidate.match(RULE_ITEM_LINE_REGEX);
        const itemNum = itemMatch?.[1] ? parseInt(itemMatch[1], 10) : null;

        const isNumberedContinuation =
          itemNum !== null && itemNum === lastRuleNum + 1 && itemNum <= 8;
        const isKeywordRuleItem =
          itemMatch !== null && RULE_KEYWORDS_REGEX.test(candidate);
        const isUnnumberedRuleContinuation =
          itemMatch === null &&
          !/^#{1,6}\s/.test(trimmed) &&
          RULE_KEYWORDS_REGEX.test(candidate);

        if (
          isNumberedContinuation ||
          isKeywordRuleItem ||
          isUnnumberedRuleContinuation
        ) {
          if (itemNum !== null) {
            lastRuleNum = itemNum;
          }
          j++;
          if (RULE_TERMINATOR_REGEX.test(candidate)) {
            break;
          }
          continue;
        }

        break;
      }

      i = j - 1;
      continue;
    }

    const fenceOpenMatch = line.match(/^\s*([`~]{3,})/);
    if (fenceOpenMatch) {
      inFence = {
        char: fenceOpenMatch[1][0],
        length: fenceOpenMatch[1].length,
      };
    }

    out.push(line);
  }

  return out.join("\n");
}

/**
 * 翻訳結果チャンクからローカルLLM特有のノイズ（指示プロンプトのオウム返し、
 * チャット的な前置き・後書き文、余分な連続空行）を自動除去する。
 * Markdownの見出し・リスト・コードブロック・LaTeX数式構造は破壊しない。
 */
export function sanitizeTranslatedChunk(text: string): string {
  if (!text) return "";

  let cleaned = text.replace(/\r\n?/g, "\n");

  // 指示ブロック除去と前置き/後書き除去が連鎖するケースにも対応するため安定するまで反復
  for (let pass = 0; pass < 5; pass++) {
    const before = cleaned;

    cleaned = stripEchoedRuleBlocks(cleaned);
    cleaned = cleaned.replace(/^(?:[ \t]*\n)+/, "");
    cleaned = cleaned.replace(PREAMBLE_START_REGEX, "");
    cleaned = cleaned.replace(POSTSCRIPT_END_REGEX, "");

    if (cleaned === before) break;
  }

  // 3つ以上の連続改行を標準の段落区切り（2つ）に正規化
  cleaned = cleaned.replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n");

  // 先頭の空行のみ除去（1行目のインデントは保持）し、末尾の余分な空白・改行を除去
  cleaned = cleaned.replace(/^(?:[ \t]*\n)+/, "").trimEnd();

  if (cleaned.trim().length === 0) {
    return "";
  }

  return cleaned;
}

/**
 * サニタイズ済みチャンクを既存の翻訳済みテキストへ連結する。
 * いずれかが空文字の場合は余分な空行を挿入しない。
 */
export function joinTranslatedChunks(prefix: string, chunk: string): string {
  if (!chunk) return prefix;
  if (!prefix) return chunk;
  return `${prefix}\n\n${chunk}`;
}

// ========================================
// 未翻訳（日本語残留）の自動検知
// ========================================

const KANA_REGEX = /[\u3040-\u309F\u30A0-\u30FF]/;
const JAPANESE_CHAR_GLOBAL_REGEX =
  /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/g;

/**
 * Markdown テキストからフェンスコードブロック（```...``` / ~~~...~~~）と
 * インラインコード（`...` / ``...``）を除外した本文テキストを抽出する。
 */
function stripCodeFromMarkdown(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const proseLines: string[] = [];
  let inFence: { char: string; length: number } | null = null;

  for (const line of lines) {
    if (inFence) {
      const closeMatch = line.match(/^\s*([`~]{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === inFence.char &&
        closeMatch[1].length >= inFence.length
      ) {
        inFence = null;
      }
      continue;
    }

    const fenceOpenMatch = line.match(/^\s*([`~]{3,})/);
    if (fenceOpenMatch) {
      inFence = {
        char: fenceOpenMatch[1][0],
        length: fenceOpenMatch[1].length,
      };
      continue;
    }

    proseLines.push(line);
  }

  // インラインコード（複数バッククォート・単一バッククォート）を除外
  return proseLines
    .join("\n")
    .replace(/(``+)[\s\S]*?\1|`[^`\n]+`/g, " ");
}

/** 本文テキスト（コード除外後）の日本語文字比率を算出する */
function getJapaneseCharRatio(text: string): number {
  const prose = stripCodeFromMarkdown(text).replace(/\s+/g, "");
  if (prose.length === 0) return 0;
  const jpMatches = prose.match(JAPANESE_CHAR_GLOBAL_REGEX);
  return (jpMatches?.length ?? 0) / prose.length;
}

/**
 * 日→英翻訳結果に未翻訳の日本語が残留しているかを判定する。
 * フェンスコードブロックおよびインラインコードを除外した本文に対して：
 * - ひらがな・カタカナ（[\u3040-\u309F\u30A0-\u30FF]）が含まれている、または
 * - 日本語文字（ひらがな・カタカナ・漢字）の比率が 5% を超えている
 * 場合に true（未翻訳残留あり）を返す。
 */
export function hasUntranslatedJapanese(text: string): boolean {
  if (!text) return false;
  const prose = stripCodeFromMarkdown(text).replace(/\s+/g, "");
  if (prose.length === 0) return false;

  if (KANA_REGEX.test(prose)) {
    return true;
  }

  const jpMatches = prose.match(JAPANESE_CHAR_GLOBAL_REGEX);
  const ratio = (jpMatches?.length ?? 0) / prose.length;
  return ratio > 0.05;
}

/** ローカル Ollama のインストール済みモデル一覧を取得する */
export async function fetchAvailableModels(): Promise<string[]> {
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
 * ローカル Ollama のモデル一覧から翻訳に使用するモデルを決定する。
 * 1. TranslateGemma:latest を最優先（大文字・小文字の揺れも許容）
 * 2. 存在しない場合は現在選択中の AI モデルにフォールバック
 * 3. 未選択の場合は gemma3:12b → 先頭モデルにフォールバック
 */
export async function resolveTranslationModel(
  fallbackSelectedModel?: string,
  preloadedModels?: string[]
): Promise<string> {
  const models = preloadedModels ?? (await fetchAvailableModels());

  if (models.length === 0) {
    throw new Error(
      "ローカル Ollama に利用可能なモデルが見つかりませんでした。"
    );
  }

  const exactPreferred = models.find((m) => m === PREFERRED_TRANSLATION_MODEL);
  if (exactPreferred) return exactPreferred;

  const caseInsensitivePreferred = models.find(
    (m) => m.toLowerCase() === PREFERRED_TRANSLATION_MODEL.toLowerCase()
  );
  if (caseInsensitivePreferred) return caseInsensitivePreferred;

  if (fallbackSelectedModel && models.includes(fallbackSelectedModel)) {
    return fallbackSelectedModel;
  }

  const gemma = models.find((m) => m.includes("gemma3:12b"));
  return gemma || models[0];
}

const HIGHER_FALLBACK_PRIORITY = [
  "gemma4:12b",
  "gemma4:e4b",
  "gemma3:12b",
  "gemma4:27b",
  "gemma3:27b",
  "gemma4:latest",
  "gemma3:latest",
  "qwen2.5:32b",
  "qwen2.5:14b",
  "qwen3:14b",
  "phi4:14b",
  "llama3.3:70b",
  "llama3:8b",
  "gemma3:4b",
];

const NON_GENERATION_MODEL_REGEX = /(?:embed|rerank|whisper|bge-)/i;

/**
 * 未翻訳リトライでも解決しない場合にフォールバックする上位モデルを選定する。
 * gemma4:12b を最優先とし、未導入時は gemma4:e4b → gemma3:12b → その他利用可能な上位モデルを選択する。
 * 現在のモデルと同一のモデルおよび埋め込み専用モデルは除外する。
 */
export function selectFallbackHigherModel(
  availableModels: string[],
  currentModel: string
): string | null {
  const currentLower = currentModel.toLowerCase();
  const candidates = availableModels.filter((m) => {
    const lower = m.toLowerCase();
    return lower !== currentLower && !NON_GENERATION_MODEL_REGEX.test(lower);
  });

  if (candidates.length === 0) return null;

  // 1. 優先リスト完全一致 / プレフィックス一致
  for (const preferred of HIGHER_FALLBACK_PRIORITY) {
    const exact = candidates.find((m) => m.toLowerCase() === preferred);
    if (exact) return exact;
  }
  for (const preferred of HIGHER_FALLBACK_PRIORITY) {
    const prefix = candidates.find((m) =>
      m.toLowerCase().startsWith(preferred)
    );
    if (prefix) return prefix;
  }

  // 2. その他の gemma4 / gemma3 モデル（translategemma 以外）
  const otherGemma4 = candidates.find((m) =>
    m.toLowerCase().startsWith("gemma4")
  );
  if (otherGemma4) return otherGemma4;

  const otherGemma3 = candidates.find((m) =>
    m.toLowerCase().startsWith("gemma3")
  );
  if (otherGemma3) return otherGemma3;

  // 3. translategemma 以外の汎用生成モデル
  const nonTranslate = candidates.find(
    (m) => !m.toLowerCase().startsWith("translategemma")
  );
  return nonTranslate ?? null;
}

export interface TranslateChunkStreamParams {
  chunk: string;
  direction: TranslationDirection;
  model: string;
  signal: AbortSignal;
  promptOptions?: TranslationPromptOptions;
  onDelta?: (delta: string) => void;
  onSanitizedUpdate?: (sanitizedChunk: string) => void;
}

/**
 * 既存の /api/chat (stream: true, think: false) を利用して
 * 1チャンクをストリーミング翻訳する（完全ローカル完結）。
 * ストリーミング受信中および完了時にサニタイズフィルタを適用する。
 */
export async function translateChunkStream({
  chunk,
  direction,
  model,
  signal,
  promptOptions,
  onDelta,
  onSanitizedUpdate,
}: TranslateChunkStreamParams): Promise<string> {
  const messages = buildTranslationMessages(chunk, direction, promptOptions);

  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      think: false,
      options: {
        temperature: 0.2,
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
    throw new Error("翻訳レスポンスのストリームが空です。");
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
        onDelta?.(delta);
        if (onSanitizedUpdate) {
          onSanitizedUpdate(sanitizeTranslatedChunk(rawResult));
        }
      }
    }

    const tail = decoder.decode();
    if (tail) {
      rawResult += tail;
      onDelta?.(tail);
      if (onSanitizedUpdate) {
        onSanitizedUpdate(sanitizeTranslatedChunk(rawResult));
      }
    }
  } finally {
    reader.releaseLock();
  }

  return sanitizeTranslatedChunk(rawResult);
}

export interface TranslateChunkWithRepairResult {
  text: string;
  usedModel: string;
  retried: boolean;
  usedFallbackModel: boolean;
}

/**
 * 1チャンクを翻訳し、日→英翻訳で未翻訳（日本語残留）が検知された場合に
 * 自動リトライ（同一モデル・強調プロンプト最大1回）→ 上位モデルフォールバックを実行して修復する。
 */
export async function translateChunkWithRepair({
  chunk,
  direction,
  model,
  availableModels,
  signal,
  onSanitizedUpdate,
  onRetryStatus,
  streamRunner = translateChunkStream,
}: {
  chunk: string;
  direction: TranslationDirection;
  model: string;
  availableModels: string[];
  signal: AbortSignal;
  onSanitizedUpdate?: (sanitizedChunk: string) => void;
  onRetryStatus?: (status: string | null) => void;
  streamRunner?: (params: TranslateChunkStreamParams) => Promise<string>;
}): Promise<TranslateChunkWithRepairResult> {
  // 1回目: 通常翻訳
  onRetryStatus?.(null);
  const firstResult = await streamRunner({
    chunk,
    direction,
    model,
    signal,
    onSanitizedUpdate,
  });

  if (direction !== "ja-to-en" || !hasUntranslatedJapanese(firstResult)) {
    return {
      text: firstResult,
      usedModel: model,
      retried: false,
      usedFallbackModel: false,
    };
  }

  let bestText = firstResult;
  let bestRatio = getJapaneseCharRatio(firstResult);
  let usedModel = model;

  const considerCandidate = (candidate: string, candidateModel: string) => {
    if (!candidate) return;
    const candidateHasJp = hasUntranslatedJapanese(candidate);
    const candidateRatio = getJapaneseCharRatio(candidate);
    if (!candidateHasJp || !bestText || candidateRatio < bestRatio) {
      bestText = candidate;
      bestRatio = candidateRatio;
      usedModel = candidateModel;
    }
  };

  // 2回目: 同一モデルで強調プロンプトにより最大1回リトライ
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  onRetryStatus?.(`未翻訳を検知: ${model} で再翻訳中...`);
  const retryResult = await streamRunner({
    chunk,
    direction,
    model,
    signal,
    promptOptions: { strictNoJapanese: true },
    onSanitizedUpdate,
  });
  considerCandidate(retryResult, model);

  if (!hasUntranslatedJapanese(retryResult) && retryResult.length > 0) {
    onRetryStatus?.(null);
    return {
      text: retryResult,
      usedModel: model,
      retried: true,
      usedFallbackModel: false,
    };
  }

  // 3回目: 上位モデル（gemma4:12b 優先）へ自動フォールバックしてこのチャンクのみ再翻訳
  if (signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const fallbackModel = selectFallbackHigherModel(availableModels, model);
  if (fallbackModel) {
    onRetryStatus?.(`上位モデル (${fallbackModel}) で再翻訳中...`);
    try {
      const fallbackResult = await streamRunner({
        chunk,
        direction,
        model: fallbackModel,
        signal,
        promptOptions: { strictNoJapanese: true },
        onSanitizedUpdate,
      });
      considerCandidate(fallbackResult, fallbackModel);
      onRetryStatus?.(null);
      return {
        text: bestText,
        usedModel,
        retried: true,
        usedFallbackModel: usedModel === fallbackModel,
      };
    } catch (err: unknown) {
      if ((err instanceof Error && err.name === "AbortError") || signal.aborted) {
        throw err;
      }
      console.warn(
        `[Translation] Fallback model (${fallbackModel}) failed, keeping best previous result:`,
        err
      );
    }
  }

  onRetryStatus?.(null);
  return {
    text: bestText,
    usedModel,
    retried: true,
    usedFallbackModel: false,
  };
}
