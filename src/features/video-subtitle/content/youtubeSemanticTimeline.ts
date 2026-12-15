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
  if (marks.length && raw.trim() === cue.text) {
    const leading = raw.length - raw.trimStart().length;
    wordMarks.set(cue, marks.filter(mark => mark.offset > leading)
      .map(mark => ({offset: mark.offset - leading, time: mark.time})));
  }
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

/** 单词流压缩成普通 cue 后仍保留可对齐的事件起点；不能精确还原时，不给拼接的文本编造时间。 */
export function rememberYoutubeWordStream(cue: VideoSubtitleCue, run: VideoSubtitleCue[]): void {
  const marks: WordMark[] = [];
  let offset = 0;
  for (const part of run) {
    if (cue.text[offset] === ' ') offset++;
    if (!cue.text.startsWith(part.text, offset)) return;
    if (offset > 0 && cue.text[offset - 1] === ' ') marks.push({offset, time: part.startMs});
    for (const mark of wordMarks.get(part) ?? []) marks.push({offset: offset + mark.offset, time: mark.time});
    offset += part.text.length;
  }
  if (marks.length && offset === cue.text.length) wordMarks.set(cue, marks);
}

interface Part {
  text: string; start: number; end: number; index: number; words: number; space: string;
}

/** 一条滚动字幕的尾部有时延伸进下一条。此时只放弃这条的词内时间，不让它拖垮整部视频。 */
function reliableMarks(cue: VideoSubtitleCue, end: number): WordMark[] {
  const marks = wordMarks.get(cue) ?? [];
  let time = cue.startMs;
  let offset = 0;
  for (const mark of marks) {
    if (mark.time <= time || mark.time >= end || !cue.text.slice(offset, mark.offset).trim()) return [];
    time = mark.time;
    offset = mark.offset;
  }
  return cue.text.slice(offset).trim() ? marks : [];
}

const speakerLabel = /^(?:>>|[-–—]|[A-Z][A-Z ]{1,24}:)$/u;
const speaker = /^(?:>>|[-–—](?:\s|$)|[A-Z][A-Z ]{1,24}:)/u;
const sound = /^(?:[♪♫]|\[[^\]]+\])/u;
const continuation = /(?:^|\s)(?:a|an|the|this|these|those|my|your|his|her|its|our|their|of|for|to|from|into|at|in|on|as|by|with|without|than|and|but|or|so|because|if|when|while|which|who|whose|that|what|how|is|am|are|was|were|be|been|being|do|does|did|have|has|had|will|would|could|can|should|might|must|not|very|just|i|we|you|they|he|she)$/iu;
const predicate = /^(?:am|is|are|was|were|will|would|could|can|should|might|must|does|has|had|not|which|whose)\b/iu;
const clause = /^(?:but|however|instead|whereas|otherwise|therefore|meanwhile|finally|then|and then|so (?:now|we|you|i|the)|now (?:we|you|i|let)|the (?:first|next|second|last) (?:thing|step|reason))\b/iu;
const conjunction = /^(?:and|or|because|although|before|after|unless|when|if|while|so)\b/iu;

/** 除了标点，还看边界两侧的词。识别短语的代价只算一次，不在搜索中反复拼接或匹配全文。 */
function breakCost(left: Part, right: Part, next?: Part, third?: Part): number {
  if (!right.space || speakerLabel.test(left.text) || /\b(?:Dr|Mr|Mrs|Ms|Prof|[A-Z])\.$/u.test(left.text)) return 30;
  if (/[,;:–—]$/u.test(left.text)) return -12;
  if (continuation.test(left.text) || predicate.test(right.text)) return 18;
  const head = [right.text, next?.text, third?.text].join(' ');
  // JSON3 的词时标是起点，不是静音时长；较长的词间隔仅作为软信号，不强制切句。
  const pause = right.start - left.end >= 350 || (left.words === 1 && right.start - left.start >= 900);
  if (clause.test(head)) return -10;
  if (pause) return -9;
  if (conjunction.test(head)) return -6;
  return left.index === right.index ? 2 : 0;
}

/** 在相邻的硬句界内求最低总代价。每个终点至多回看 MAX_WORDS 个真实时标，不按字数猜时间。 */
function appendRun(run: Part[], output: SentenceCue[]): boolean {
  const cost = new Float64Array(run.length + 1).fill(Infinity);
  const from = new Int32Array(run.length + 1);
  cost[0] = 0;
  for (let end = 1; end <= run.length; end++) {
    const last = run[end - 1];
    const split = end === run.length ? 0 : breakCost(last, run[end], run[end + 1], run[end + 2]);
    let words = 0, chars = 0;
    for (let start = end - 1; start >= 0; start--) {
      const first = run[start];
      words += first.words;
      chars += first.text.length;
      const ms = last.end - first.start;
      // 没有内部时标的整句即便超长也不可拆。
      if (start < end - 1 && (words > MAX_WORDS || chars > MAX_CHARS || ms > MAX_SPAN)) break;
      const long = Math.max(0, words - 14) + Math.max(0, ms - 5500) / 400;
      const stub = Math.max(0, 4 - words) * 3 + Math.max(0, 1000 - ms) / 150;
      const candidate = cost[start] + 8 + long + stub + split;
      if (candidate < cost[end]) { cost[end] = candidate; from[end] = start; }
      chars += first.space.length;
    }
  }
  const ends: number[] = [];
  for (let end = run.length; end; end = from[end]) ends.push(end);
  if (output.length + ends.length > MAX_CUES) return false;
  for (const end of ends.reverse()) {
    const start = from[end];
    const first = run[start];
    let text = first.text;
    const sourceCueIndices = [first.index];
    for (let j = start + 1; j < end; j++) {
      text += run[j].space + run[j].text;
      if (run[j].index !== run[j - 1].index) sourceCueIndices.push(run[j].index);
    }
    output.push({startMs: first.start, durationMs: run[end - 1].end - first.start, text, sourceCueIndices});
  }
  return true;
}

function sentences(cues: VideoSubtitleCue[]): VideoSubtitleCue[] {
  const result: SentenceCue[] = [];
  const run: Part[] = [];
  for (const [index, cue] of cues.entries()) {
    const {startMs, durationMs, text} = cue;
    const end = Math.min(startMs + durationMs, cues[index + 1]?.startMs ?? Infinity);
    if (!(startMs >= 0 && Number.isFinite(end) && end > startMs && text.trim())) return cues;
    const marks = reliableMarks(cue, end);
    let start = startMs, offset = 0;
    for (let j = 0; j <= marks.length; j++) {
      const until = marks[j]?.time ?? end;
      const fragment = text.slice(offset, marks[j]?.offset).trim();
      const last = run.at(-1);
      if (last && (start - last.end > MAX_GAP || hasRuleSentenceEnd(last.text) || speaker.test(fragment)
        || sound.test(fragment) || sound.test(last.text))) {
        if (!appendRun(run, result)) return cues;
        run.length = 0;
      }
      const space = /^[,.;!?:]|^['’](?:s|re|ve|ll|d|m|t)\b/iu.test(fragment) ? '' : ' ';
      run.push({text: fragment, start, end: until, index, words: fragment.split(/\s+/u).length, space});
      // 每一部分至少含一个词，剩余输出容量不足时及早停止，避免在过大的无标点词流上分配代价表。
      if (run.length > (MAX_CUES - result.length) * MAX_WORDS) return cues;
      start = until;
      offset = marks[j]?.offset ?? text.length;
    }
  }
  if (!appendRun(run, result)) return cues;
  if (result.length === cues.length && result.every((item, index) =>
    item.sourceCueIndices.length === 1 && item.startMs === cues[index].startMs && item.text === cues[index].text)) return cues;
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
