/**
 * @file src/features/video-subtitle/content/youtubeAiTimeline.ts
 * 文件职责：从英文 ASR 的 JSON3 轨提取不可改写的时间锚点，划分有界请求并验证联合断句和译文。
 * 主要内容：用真实时间消除滚动重播，按播放位置规划首包和后续窗口；模型只能选已有末锚点。
 * 模块边界：不读页面、配置或网络；调用者核对视频身份、点播状态与授权，解析失败沿用原字幕。
 */
import {decodeTextareaHtml} from '@/src/shared/text/htmlEntities';
import {hasRuleSentenceEnd} from '../semanticSegmentation';

export interface YoutubeAiUnit {
  id: number;
  text: string;
  startMs: number;
  endMs: number;
}
export interface YoutubeAiPayload {
  units: Array<{id: number; text: string}>;
  contextBefore?: string;
  contextAfter?: string;
}
export interface YoutubeAiBlock {
  startIndex: number;
  /** 不含此索引。 */
  endIndex: number;
  payload: YoutubeAiPayload;
  units: YoutubeAiUnit[];
}
export interface YoutubeAiSegment extends YoutubeAiUnitBase {
  startId: number;
  /** 包含此编号。 */
  endId: number;
  durationMs: number;
  translation: string;
}
type YoutubeAiUnitBase = Omit<YoutubeAiUnit, 'id'>;
type TrackMeta = {kind?: string; languageCode?: string};
type Piece = {utf8: string; tOffsetMs?: unknown};
type Row = YoutubeAiUnitBase & {parts: Piece[]};

const english = /^en(?:-[a-z\d]+)*$/iu;
const MAX_TRACK_CHARS = 4 * 1024 * 1024;
const MAX_BLOCK_CHARS = 1500;
const MAX_UNITS = 96;
const MAX_CONTEXT = 240;
const speaker = /^(?:>>|[-–—](?:\s|$)|[A-Z][A-Z ]{1,25}:|\[[^\]]+\]|[♪♫])/u;
const malformed = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/u;

function eligible(url: string, track?: TrackMeta): boolean {
  const {hostname, pathname, protocol, searchParams: params} = new URL(url);
  if (protocol !== 'https:' || !/(^|\.)youtube(?:-nocookie)?\.com$/iu.test(hostname) || pathname !== '/api/timedtext'
    || params.has('tlang') || ['lang', 'kind', 'v'].some(field => params.getAll(field).length > 1)) return false;
  if (track && (track.kind !== 'asr' || !english.test(track.languageCode ?? ''))) return false;
  return (params.get('kind') ?? track?.kind) === 'asr' && english.test(params.get('lang') ?? track?.languageCode ?? '');
}

function clean(value: string): string {
  return decodeTextareaHtml(value.replace(/<br\s*\/?>/giu, ' ').replace(/<[^<>]{1,256}>/gu, '')
    .replace(/[\u200b\ufeff]/gu, '')).replace(/\s+/gu, ' ').trim();
}

/** 严格同一时刻的增量字幕只保留最长前缀；其它时刻重说相同的词不能去重。 */
function parseRows(events: unknown[]): Row[] | null {
  const rows = new Map<number, Row>();
  for (const event of events) {
    if (!event || typeof event !== 'object' || !('segs' in event)) continue;
    if (!Array.isArray(event.segs) || event.segs.length > 1024 ||
      event.segs.some(piece => typeof piece?.utf8 !== 'string')) return null;
    const parts = event.segs as Piece[];
    const text = clean(parts.map(piece => piece.utf8).join(''));
    if (!text) continue;
    const {tStartMs: startMs, dDurationMs: duration} = event as Record<string, unknown>;
    if (typeof startMs !== 'number' || !Number.isSafeInteger(startMs) || startMs < 0
      || typeof duration !== 'number' || !Number.isSafeInteger(duration) || duration <= 0
      || !Number.isSafeInteger(startMs + duration) || text.length > MAX_BLOCK_CHARS || malformed.test(text)) return null;
    const prior = rows.get(startMs);
    if (prior) {
      if (prior.text.startsWith(text) && (prior.text !== text || prior.parts.length >= parts.length)) continue;
      if (!text.startsWith(prior.text)) return null;
    }
    rows.set(startMs, {text, startMs, endMs: startMs + duration, parts});
  }
  return [...rows.values()].sort((a, b) => a.startMs - b.startMs);
}

/** 仅在原文单词边界和相互一致的时间上切开；增量子词、标点、缺失时标归到相邻词。 */
function anchors(row: Row): YoutubeAiUnitBase[] {
  const {startMs, endMs, parts, text} = row;
  const fallback = [{text, startMs, endMs}];
  let start = startMs, offset = 0, source = '';
  const result: YoutubeAiUnitBase[] = [];
  for (const piece of parts) {
    const time = piece.tOffsetMs;
    if (time !== undefined) {
      if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < offset || startMs + time >= endMs) return fallback;
      const word = piece.utf8.trimStart();
      if (time > offset && (word !== piece.utf8 || /\s$/u.test(source)) && word
        && !/^[.,!?:;’']/u.test(word) && source.trim()) {
        result.push({text: clean(source), startMs: start, endMs: startMs + time});
        source = '';
        start = startMs + time;
      }
      offset = time;
    }
    source += piece.utf8;
  }
  result.push({text: clean(source), startMs: start, endMs});
  return result.map(unit => unit.text).join(' ') === text ? result : fallback;
}

/** 一条重播行可能重复上一行的末词。只有时间锚点和原文都匹配时才折叠；不同内容绝不丢词。 */
export function parseYoutubeAiTimeline(raw: string, url: string, track?: TrackMeta): YoutubeAiUnit[] {
  if (!raw || raw.length > MAX_TRACK_CHARS || url.length > 32768) return [];
  try {
    if (!eligible(url, track)) return [];
    const events = JSON.parse(raw)?.events;
    if (!Array.isArray(events) || events.length > 40_000) return [];
    const rows = parseRows(events);
    if (!rows) return [];
    const result: YoutubeAiUnit[] = [];
    for (const [index, row] of rows.entries()) {
      const next = rows[index + 1];
      const end = Math.min(row.endMs, next?.startMs ?? Infinity);
      const words = anchors(row);
      const overlap = words.findIndex(unit => unit.startMs >= end);
      if (overlap >= 0) {
        const suffix = words.slice(overlap).map(word => word.text).join(' ');
        if (words[overlap].startMs === end && (next.text === suffix || next.text.startsWith(suffix + ' '))) {
          words.length = overlap;
        } else {
          // 词时标与下一行矛盾：只回退这一行，保留它的原始时间范围（截到下一行）。
          words.splice(0, words.length, {text: row.text, startMs: row.startMs, endMs: end});
        }
      }
      for (const word of words) {
        if (result.length >= 100_000) return [];
        result.push({...word, id: result.length, endMs: Math.min(word.endMs, end)});
      }
    }
    return result;
  } catch {
    // 解析失败的响应不进入模型；上层仍可尝试普通字幕或 DOM 翻译。
    return [];
  }
}

/** 返回正在播放或下一条锚点的位置。空档不会提前把下一句显示出来。 */
export function findYoutubeAiStart(units: readonly YoutubeAiUnit[], currentMs: number): number {
  if (!Number.isFinite(currentMs)) return units.length;
  let lo = 0, hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (units[mid].endMs <= currentMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function joinText(units: readonly YoutubeAiUnit[]): string {
  return units.map(unit => unit.text).join(' ').replace(/\s+(?=[.,;:!?’'](?:\s|$)|['’](?:ve|re|s|ll|d|m|t)\b)/giu, '');
}

function context(units: readonly YoutubeAiUnit[], at: number, step: number): string {
  const window: YoutubeAiUnit[] = [];
  let chars = 0;
  while (units[at] && chars + units[at].text.length <= MAX_CONTEXT) {
    window.push(units[at]);
    chars += units[at].text.length + 1;
    at += step;
  }
  return joinText(step < 0 ? window.reverse() : window);
}

/** 此处仅选请求范围，内部由模型决定句界。首包尽量在第一个句末提前交付，不发送整部影片。 */
export function planYoutubeAiBlock(
  units: readonly YoutubeAiUnit[], startIndex: number, opening: boolean, stopBefore = units.length,
): YoutubeAiBlock | null {
  if (!Number.isInteger(startIndex) || startIndex < 0 || !Number.isInteger(stopBefore) || startIndex >= stopBefore
    || !units[startIndex]) return null;
  const target = opening ? 6000 : 20_000;
  const limit = opening ? 10_000 : 28_000;
  const first = units[startIndex];
  let end = startIndex, chars = 0, soft = -1;
  while (end < Math.min(stopBefore, units.length, startIndex + (opening ? 32 : MAX_UNITS))) {
    const item = units[end];
    if (end > startIndex) {
      const previous = units[end - 1];
      const gap = item.startMs - previous.endMs;
      if (gap >= 1200 || speaker.test(item.text) || item.endMs - first.startMs > limit) break;
      const sentence = hasRuleSentenceEnd(previous.text);
      if (opening && sentence) break;
      const span = previous.endMs - first.startMs;
      if (span >= target * 0.5 && (sentence || gap >= 350 || /[,;:]$/u.test(previous.text)
        || /^(?:but|however|instead|then|because|although|when|if|so)\b/iu.test(item.text))) {
        soft = end;
        if (span >= target) break;
      }
    }
    if (chars + item.text.length > MAX_BLOCK_CHARS) break;
    chars += item.text.length;
    end++;
  }
  if (end === startIndex) return null;
  if (soft > startIndex && end < Math.min(stopBefore, units.length) && !hasRuleSentenceEnd(units[end - 1].text)
    && units[end - 1].endMs - first.startMs >= target && !speaker.test(units[end].text)) end = soft;
  const chunk = units.slice(startIndex, end);
  const before = context(units, startIndex - 1, -1);
  const after = context(units, end, 1);
  return {startIndex, endIndex: end, units: chunk, payload: {
    units: chunk.map(({id, text}) => ({id, text})),
    ...(before && {contextBefore: before}), ...(after && {contextAfter: after}),
  }};
}

/** 只接受末锚点和译文；强制覆盖完整范围，不信任模型返回的时间、原文、空行或越界编号。 */
export function validateYoutubeAiBlock(block: YoutubeAiBlock, raw: string): YoutubeAiSegment[] | null {
  if (!raw || raw.length > 32768) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || Object.keys(value).length !== 1 || !Array.isArray(value.segments)
      || !value.segments.length || value.segments.length > block.units.length) return null;
    const result: YoutubeAiSegment[] = [];
    let cursor = block.startIndex;
    for (const record of value.segments) {
      if (!record || Object.keys(record).length !== 2 || !Number.isSafeInteger(record.endId)
        || record.endId < cursor || record.endId >= block.endIndex || typeof record.translation !== 'string') return null;
      const range = block.units.slice(cursor - block.startIndex, record.endId - block.startIndex + 1);
      const translation = record.translation.trim();
      if (!translation || translation.length > 1024 || malformed.test(translation)
        || /<[/!a-z][^>]*>/iu.test(translation) || !/[^\s\u200B-\u200D\uFEFF]/u.test(translation)) return null;
      const {startMs} = range[0];
      const {endMs} = range[range.length - 1];
      const text = joinText(range);
      // 有实际内部锚点时，整批塞进超长一条不是有效的字幕断句。
      if (range.length > 1 && (endMs - startMs > 10_000 || text.length > 220)) return null;
      result.push({startId: cursor, endId: record.endId, startMs, endMs, durationMs: endMs - startMs,
        text, translation});
      cursor = record.endId + 1;
    }
    return cursor === block.endIndex ? result : null;
  } catch {
    return null;
  }
}
