/**
 * @file src/features/video-subtitle/content/youtubeSemanticTimeline.ts
 * 文件职责：为明确标识的 YouTube 英文自动字幕构建可撤销的本地断句时间轴。
 * 主要内容：仅在可靠 JSON3 词边界切开单条字幕，按句末、停顿、说话人及阅读预算合并连续片段，保留来源索引。
 * 模块边界：不读取设置、DOM 或网络；缓存以规范化原轨数组为弱键，不覆盖原始字幕或改写人工轨。
 */
import {hasRuleSentenceEnd} from '../semanticSegmentation';
import type {VideoSubtitleCue, YoutubeCaptionTrack} from './youtubeSubtitleData';

interface WordMark {offset: number; time: number}
interface Segment {utf8?: unknown; tOffsetMs?: unknown}
interface SentenceCue extends VideoSubtitleCue {sourceCueIndices: number[]}

const wordMarks = new WeakMap<VideoSubtitleCue, WordMark[]>();
const tracks = new WeakMap<VideoSubtitleCue[], Pick<YoutubeCaptionTrack, 'kind' | 'languageCode'>>();
const timelines = new WeakMap<VideoSubtitleCue[], VideoSubtitleCue[]>();
const segmented = new WeakSet<VideoSubtitleCue[]>();
const MAX_GAP = 650;
const MAX_SPAN = 8000;
const MAX_CHARS = 120;
const MAX_WORDS = 20;
const MAX_CUES = 20_000;

/** 原文经过实体解码或样式剥离而无法可靠映射时，保留事件边界，绝不按字符比例估时。 */
export function rememberYoutubeWordMarks(cue: VideoSubtitleCue, segments: Segment[]): void {
  if (segments.length < 2 || segments.length > 128 || cue.durationMs <= 0) return;
  const marks: WordMark[] = [];
  let raw = '';
  let lastTime = 0;
  for (const [index, segment] of segments.entries()) {
    if (typeof segment?.utf8 !== 'string') return;
    const token = segment.utf8;
    const time = segment.tOffsetMs;
    if (time != null) {
      if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < lastTime || time >= cue.durationMs) return;
      // 同一单词中的子词以及同刻的标点不可拆开。
      if (index && time > lastTime && (/^\s/u.test(token) || /\s$/u.test(raw)) && token.trim()) {
        marks.push({offset: raw.length, time: cue.startMs + time});
      }
      lastTime = time;
    }
    raw += token;
  }
  if (marks.length && raw.trimEnd() === cue.text) wordMarks.set(cue, marks);
}

export function carryYoutubeWordMarks(from: VideoSubtitleCue, to: VideoSubtitleCue): VideoSubtitleCue {
  const marks = wordMarks.get(from);
  if (marks) wordMarks.set(to, marks);
  return to;
}

/** 有些初始化轨道只在 captionTracks 上声明 kind，不把该字段重复写进签名 URL。 */
export function rememberYoutubeTrack(cues: VideoSubtitleCue[], track: YoutubeCaptionTrack): void {
  tracks.set(cues, {kind: track.kind, languageCode: track.languageCode});
}

function eligible(cues: VideoSubtitleCue[], url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  const {searchParams: params} = parsed;
  if (!/(^|\.)youtube(?:-nocookie)?\.com$/iu.test(parsed.hostname) || parsed.pathname !== '/api/timedtext'
    || params.has('tlang') || params.getAll('kind').length > 1 || params.getAll('lang').length > 1) return false;
  const track = tracks.get(cues);
  const english = /^en(?:-[a-z\d]+)*$/iu;
  if (track && (track.kind !== 'asr' || !english.test(track.languageCode))) return false;
  return (params.get('kind') ?? track?.kind) === 'asr' && english.test(params.get('lang') ?? track?.languageCode ?? '');
}

function boundary(text: string): boolean {
  return /^(?:>>|[-–—]\s|[♪♫]|\[[^\]]+\]|[A-Z][A-Z ]{1,24}:)/u.test(text);
}

function sentences(cues: VideoSubtitleCue[]): VideoSubtitleCue[] {
  const result: SentenceCue[] = [];
  let changed = false;
  let words = 0;
  for (const [index, cue] of cues.entries()) {
    const {startMs, durationMs, text} = cue;
    const nextStart = cues[index + 1]?.startMs ?? Infinity;
    // 滚动显示时旧行的 dDurationMs 常延伸到下一行：新句起点优先，不让旧句重新出现。
    const end = Math.min(startMs + durationMs, nextStart);
    if (!(startMs >= 0 && Number.isFinite(end) && end > startMs && text.trim())) return cues;
    const marks = wordMarks.get(cue) ?? [];
    let t = startMs, offset = 0;
    for (let j = 0; j <= marks.length; j++) {
      const until = marks[j]?.time ?? end;
      if (until > end || until <= t) return cues;
      const fragment = text.slice(offset, marks[j]?.offset).trim();
      if (!fragment) return cues;
      const count = fragment.split(/\s+/u).length;
      const last = result.at(-1);
      const space = /^[,.;!?:]|^['’](?:s|re|ve|ll|d|m|t)\b/iu.test(fragment) ? '' : ' ';
      if (last && !hasRuleSentenceEnd(last.text) && !boundary(fragment) && !boundary(last.text)
        && t - (last.startMs + last.durationMs) <= MAX_GAP && until - last.startMs <= MAX_SPAN
        && words + count <= MAX_WORDS && last.text.length + space.length + fragment.length <= MAX_CHARS
        && !(words >= 8 && /[,;:–—]$/u.test(last.text))) {
        last.text += space + fragment;
        last.durationMs = until - last.startMs;
        words += count;
        if (last.sourceCueIndices.at(-1) !== index) {
          last.sourceCueIndices.push(index);
          changed = true;
        }
      } else {
        if (j > 0) changed = true;
        if (result.length >= MAX_CUES) return cues;
        result.push({startMs: t, durationMs: until - t, text: fragment, sourceCueIndices: [index]});
        words = count;
      }
      t = until;
      offset = marks[j]?.offset ?? text.length;
    }
  }
  if (!changed) return cues;
  segmented.add(result);
  return result;
}

export function isYoutubeSemanticTimeline(cues: VideoSubtitleCue[]): boolean {
  return segmented.has(cues);
}

/** 切换开关直接复用原轨；同一捕获版本在播放、预翻译及导出中共享完全相同的时间轴。 */
export function getYoutubeSemanticCues(cues: VideoSubtitleCue[], url: string, enabled: boolean): VideoSubtitleCue[] {
  if (!enabled || !cues.length || cues.length > MAX_CUES || segmented.has(cues) || !eligible(cues, url)) return cues;
  const cached = timelines.get(cues);
  if (cached) return cached;
  const result = sentences(cues);
  timelines.set(cues, result);
  return result;
}
