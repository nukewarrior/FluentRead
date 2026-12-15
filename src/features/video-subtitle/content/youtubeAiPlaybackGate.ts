/**
 * @file src/features/video-subtitle/content/youtubeAiPlaybackGate.ts
 * 只观察当前播放器的 CC/广告/直播状态；不会代替用户启用或切换原站字幕。
 */
import {servicesType} from '@/src/core/config/catalog';
import {getFeatureModelById} from '@/src/core/config/featureServices';
import type {Config} from '@/src/core/config/model';
import type {AiPlaybackMark} from './youtubeAiPlayback';
import {getYoutubeSubtitleControlsScope} from './youtubeControlsScope';

export function youtubeAiEnabled(config: Config): boolean {
  if (!config.videoYoutubeAiSegmentation || window.location.pathname !== '/watch'
    || !/(^|\.)youtube\.com$/iu.test(window.location.hostname) || /^en(?:$|-)/iu.test(config.to)) return false;
  const service = config.videoService || config.service;
  return servicesType.isUseAIContext(service, getFeatureModelById(config, 'video', service));
}

export function youtubeAiTrackIsCurrent(url: string): boolean {
  const videoId = new URL(window.location.href).searchParams.get('v');
  if (!videoId || !/^[\w-]{11}$/u.test(videoId)) return false;
  try {
    const track = new URL(url);
    return track.protocol === 'https:' && /(^|\.)youtube\.com$/iu.test(track.hostname)
      && track.pathname === '/api/timedtext' && track.searchParams.getAll('v').length === 1
      && track.searchParams.get('v') === videoId;
  } catch {return false;}
}

/** 用户在开发者工具中显式开启；每一阶段只保留最后一个标记，无字幕、地址或账户字段。 */
export function markYoutubeAiTiming(stage: AiPlaybackMark, positionMs:number, startMs:number, endMs:number) {
  if (!document.documentElement.hasAttribute('data-fluentread-youtube-ai-debug')) return;
  const name = 'fluentread:youtube-ai:' + stage;
  performance.clearMarks?.(name);
  performance.mark?.(name, {detail: {positionMs, startMs, endMs}});
}

export class YoutubeAiPlaybackGate {
  private observer?: MutationObserver;
  private player?: HTMLElement;
  private scope?: HTMLElement;
  private cc?: HTMLButtonElement;
  private state = '';
  private navigating = false;
  constructor(private readonly changed: () => void) {}

  private readonly sync = () => {
    if (!this.scope || !this.player) return;
    const button = this.scope.querySelector<HTMLButtonElement>('.ytp-subtitles-button') ?? undefined;
    const state = [button?.getAttribute('aria-pressed'), button?.disabled, button?.getAttribute('aria-disabled'),
      this.ad, this.live].join(':');
    if (this.state === state && this.cc === button) return;
    this.state = state;
    this.cc = button;
    this.changed();
  };

  observe(player: HTMLElement | null, video: HTMLMediaElement | null) {
    if (!player) {this.destroy(); return;}
    const scope = getYoutubeSubtitleControlsScope(player, video);
    if (this.player === player && this.scope === scope) return;
    this.destroy();
    this.player = player;
    this.scope = scope;
    this.cc = scope.querySelector<HTMLButtonElement>('.ytp-subtitles-button') ?? undefined;
    this.observer = new MutationObserver(records => {
      // 忽略扩展层自己的文本、布局和样式变化，避免循环同步。
      if (records.some(record => record.type === 'attributes'
        ? record.target === this.player || record.target === this.cc
        : [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element
          && (node.matches('.ytp-subtitles-button') || node.querySelector('.ytp-subtitles-button'))))) this.sync();
    });
    this.observer.observe(scope, {subtree:true, childList:true, attributes:true, attributeFilter:['class','aria-pressed','disabled','aria-disabled']});
  }

  get ad() {return Boolean(this.player?.matches('.ad-showing,.ad-interrupting'));}
  get live() {return Boolean(this.player?.matches('.ytp-live,.ytp-live-dvr') || this.player?.closest('ytd-watch-flexy[is-live]'));}
  get open() {
    return !this.navigating && !this.ad && this.cc?.isConnected === true && !this.cc.disabled
      && this.cc.getAttribute('aria-disabled') !== 'true' && this.cc.getAttribute('aria-pressed') === 'true';
  }
  vod(video: HTMLMediaElement | null) {
    if (!video || !this.player?.contains(video) || !this.open || this.live || video.seeking || video.ended
      || !Number.isFinite(video.duration) || video.duration <= 0) return false;
    const id = this.player.closest('ytd-watch-flexy')?.getAttribute('video-id');
    return !id || id === new URL(window.location.href).searchParams.get('v');
  }
  navigate(active:boolean) {this.navigating = active;}
  destroy() {
    this.observer?.disconnect();
    this.observer = undefined;
    this.player = this.scope = this.cc = undefined;
    this.state = '';
  }
}
