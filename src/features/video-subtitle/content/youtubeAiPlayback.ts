/**
 * @file src/features/video-subtitle/content/youtubeAiPlayback.ts
 * 仅管理当前自动轨的字幕请求、结果和时间轴；不持有模型凭据，不控制播放器的暂停/继续。
 */
import type {VideoSubtitleCue} from './youtubeSubtitleData';
import {classifyVideoError} from './retryBackoff';
import type {VideoTranslationFailureStatus} from './translationCache';
import {
  findYoutubeAiStart, planYoutubeAiBlock, validateYoutubeAiBlock,
  type YoutubeAiBlock, type YoutubeAiSegment, type YoutubeAiUnit,
} from './youtubeAiTimeline';

export type AiPlaybackMark = 'track' | 'request' | 'ready' | 'shown';
interface PlaybackPorts {
  translate(payload: YoutubeAiBlock['payload'], signal: AbortSignal): Promise<string>;
  current(): {ms: number; rate: number} | null;
  mark(stage: AiPlaybackMark, startMs:number, endMs:number): void;
  changed(): void;
}

/**
 * 首个小窗口和后续窗口最多各占一条线路。不等文本节点，不按原文串缓存。
 * 每次重置使旧控制器立即失去回写资格，哪怕底层 provider 忽略 abort。
 */
export class YoutubeAiPlayback {
  private units: readonly YoutubeAiUnit[] = [];
  private readonly pending = new Map<number, {end:number; controller:AbortController; timer:ReturnType<typeof setTimeout>}>();
  private readonly byUnit = new Map<number, YoutubeAiSegment>();

  private first = true;
  private degradedAt = Infinity;
  private native: VideoSubtitleCue[] | undefined;
  private marks = new Set<AiPlaybackMark>();
  private rawUntil = -Infinity;
  private activePair?: YoutubeAiSegment;
  private classic = false;
  private failure?: VideoTranslationFailureStatus;
  private revisionId = 0;
  constructor(private readonly ports: PlaybackPorts) {}

  get active() {return this.units.length > 0 && !this.classic;}
  get status() {return this.failure;}
  get revision() {return this.revisionId;}
  // 同一批结果复用原生全屏轨。未完成范围仍提供按原始时间锚点还原的英文。
  fullscreen(): readonly VideoSubtitleCue[] {
    if (this.native) return this.native;
    const result: VideoSubtitleCue[] = [];
    for (let index = 0; index < this.units.length;) {
      const segment = this.byUnit.get(index);
      if (segment) {result.push(segment); index = segment.endId + 1; continue;}
      const unit = this.units[index++];
      result.push({text:unit.text, startMs:unit.startMs, durationMs:unit.endMs - unit.startMs});
    }
    this.native = result;
    return result;
  }

  private mark(stage: AiPlaybackMark, start: number, end: number) {
    if (this.marks.has(stage)) return;
    this.marks.add(stage);
    this.ports.mark(stage, start, end);
  }

  load(units: readonly YoutubeAiUnit[]): void {
    if (this.units === units) return;
    this.clear();
    this.units = units;
    if (units.length) this.mark('track', units[0].startMs, units[units.length - 1].endMs);
  }

  cancel(): void {
    for (const {controller, timer} of this.pending.values()) {clearTimeout(timer); controller.abort();}
    this.pending.clear();
    this.activePair = undefined;
    this.rawUntil = -Infinity;
    this.first = true;
    this.marks.clear();
  }

  clear(): void {
    this.cancel();
    this.byUnit.clear();
    this.units = [];
    this.native = undefined;
    this.degradedAt = Infinity;
    this.revisionId++;
    this.failure = undefined;
    this.classic = false;
  }

  retry(): void {
    this.failure = undefined;
    this.classic = false;
    this.degradedAt = Infinity;
    this.prime();
  }

  /** 仅用有时标的原句回退。已经在看的一条英文不能被晚到的另一组边界重切。 */
  at(ms: number, original: VideoSubtitleCue | null, commit = false): YoutubeAiSegment | null {
    const unit = findYoutubeAiStart(this.units, ms);
    const candidate = this.byUnit.get(unit);
    if (!candidate || ms < candidate.startMs || ms >= candidate.endMs) {
      if (commit && original) this.rawUntil = original.startMs + original.durationMs;
      return null;
    }
    if (ms < this.rawUntil && original && original.text !== candidate.text) return null;
    if (commit && candidate !== this.activePair) {
      this.activePair = candidate;
      this.mark('shown', candidate.startMs, candidate.endMs);
    }
    return candidate;
  }

  /** 队列以播放时钟为基准。静音片头按下句而非从 0 固定截断，倍速扩展预取窗口。 */
  prime(): void {
    if (!this.active || this.failure || this.pending.size >= 2) return;
    const current = this.ports.current();
    if (!current || !Number.isFinite(current.ms)) return;
    let index = findYoutubeAiStart(this.units, current.ms);
    if (index >= this.units.length) return;
    if (this.degradedAt !== Infinity) {
      if (index >= this.degradedAt) {
        this.cancel();
        this.classic = true;
        this.ports.changed();
      }
      return;
    }
    // 首句在遥远的静音片头之后也只预备一个小块；后续窗口始终相对播放位置。
    const until = Math.max(this.units[index].startMs, current.ms + 30_000 * Math.min(3, Math.max(1, current.rate || 1)));
    while (index < this.units.length && this.units[index].startMs <= until && this.pending.size < 2) {
      const cached = this.byUnit.get(index);
      if (cached) {index = cached.endId + 1; continue;}
      const owner = [...this.pending.entries()].find(([begin, item]) => begin <= index && item.end > index);
      if (owner) {index = owner[1].end; continue;}
      // 回拖到先前未处理的位置：只翻译缺口，不能覆盖已发布的时间轴。
      let limit = index + 1;
      while (limit < this.units.length && limit < index + 128 && !this.byUnit.has(limit)
        && !this.pending.has(limit)) limit++;
      const block = planYoutubeAiBlock(this.units, index, this.first, limit);
      if (!block) {this.fail(new Error('invalid AI subtitle range'), index); return;}
      this.first = false;
      this.dispatch(block);
      index = block.endIndex;
      if (!this.active || this.failure || this.degradedAt !== Infinity) return;
    }
  }

  private fail(error: unknown, index: number): void {
    const {category: kind, message} = classifyVideoError(error);
    const category = /\b429\b|too many requests/iu.test(message) ? 'rate-limit'
      : /\b(?:401|403)\b/iu.test(message) ? 'permanent' : kind;
    // 后续块单独失败，保留首包和已验证范围；到缺口时才转入逐句模式。
    const current = this.ports.current();
    if (category === 'transient' && current && index > findYoutubeAiStart(this.units, current.ms)) {
      this.degradedAt = Math.min(index, this.degradedAt);
      const failed = this.pending.get(index);
      if (failed) {clearTimeout(failed.timer); failed.controller.abort(); this.pending.delete(index);}
      return;
    }
    this.cancel();
    // 限流/鉴权错误不能拆成普通逐句重试。保留原文并复用菜单的手动重试入口。
    if (category === 'transient') this.classic = true;
    else this.failure = {
      state: category === 'rate-limit' ? 'cooldown' : 'permanent',
      retryAt: Infinity, message: category === 'rate-limit' ? '429' : 'AI subtitle translation unavailable',
    };
    this.ports.changed();
  }

  private pendingHasEarlier(index:number): boolean {
    return [...this.pending.keys()].some(start => start < index);
  }

  private dispatch(block: YoutubeAiBlock): void {
    const controller = new AbortController();
    const {signal} = controller;
    const begin = block.units[0].startMs, end = block.units[block.units.length - 1].endMs;
    const timer = setTimeout(() => {
      if (!signal.aborted) this.fail(new Error('AI subtitle timeout'), block.startIndex);
    }, 12_000);
    this.pending.set(block.startIndex, {end:block.endIndex, controller, timer});
    this.mark('request', begin, end);
    void (async () => {
      try {
        const raw = await this.ports.translate(block.payload, signal);
        if (signal.aborted || !this.ports.current()) return;
        const segments = validateYoutubeAiBlock(block, raw);
        if (!segments?.length) {this.fail(new Error('invalid AI subtitle response'), block.startIndex); return;}
        for (const pair of segments) {
          for (let id = pair.startId; id <= pair.endId; id++) this.byUnit.set(id, pair);
        }
        this.native = undefined;
        this.revisionId++;
        if (!this.pendingHasEarlier(block.startIndex)) this.mark('ready', begin, end);
      } catch (error) {
        if (!signal.aborted && this.ports.current()) this.fail(error, block.startIndex);
        return;
      } finally {
        clearTimeout(timer);
        if (this.pending.get(block.startIndex)?.controller === controller) this.pending.delete(block.startIndex);
      }
      this.ports.changed();
      this.prime();
    })();
  }
}
