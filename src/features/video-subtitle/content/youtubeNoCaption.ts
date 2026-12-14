/**
 * @file src/features/video-subtitle/content/youtubeNoCaption.ts
 * 文件职责：严格区分 YouTube 明确无轨点播和轨道暂时不可见。
 * 主要内容：校验当前视频 ID、播放许可、时长、无轨响应和原生 CC 控件。
 * 模块边界：只读页面已有信息，不执行页面脚本，不发请求，不采集音频。
 */
import {extractBalancedJson, getYoutubeVideoId} from './youtubeSubtitleData';

interface PlayerResponse {
    videoDetails?: {videoId?: string; lengthSeconds?: string; isLiveContent?: boolean; isLive?: boolean; isUpcoming?: boolean};
    playabilityStatus?: {status?: string};
    captions?: {playerCaptionsTracklistRenderer?: {captionTracks?: unknown[]}};
    microformat?: {playerMicroformatRenderer?: {liveBroadcastDetails?: unknown}};
}

// 多次打开菜单/同步状态时不重复解析同一段大脚本；只保留证据，不保留完整响应或签名 URL。
const evidence = new WeakMap<Element, {id: string; seconds: number; absent: boolean} | null>();

function readEvidence(script: Element) {
    if (evidence.has(script)) return evidence.get(script);
    const source = script.textContent || '';
    const marker = /\bytInitialPlayerResponse\s*=\s*\{/.exec(source);
    if (!marker) return null;
    const json = extractBalancedJson(source, marker.index + marker[0].length - 1);
    if (!json) return null;
    try {
        const response = JSON.parse(json) as PlayerResponse;
        const video = response.videoDetails;
        const tracks = response.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        const result = {
            id: video?.videoId || '', seconds: Number(video?.lengthSeconds),
            absent: response.playabilityStatus?.status === 'OK' && video?.isLiveContent === false
                && !video.isLive && !video.isUpcoming && !response.microformat?.playerMicroformatRenderer?.liveBroadcastDetails
                && (response.captions === undefined || (Array.isArray(tracks) && tracks.length === 0)),
        };
        evidence.set(script, result);
        return result;
    } catch {
        // 未完成或格式异常的脚本不是无轨证据。
        return null;
    }
}

/** “关闭 CC”不等于“没有 CC”。遇到 SPA 遗留响应、直播、广告和不确定状态一律不建议识别。 */
export function hasYoutubeNoCaptionEvidence(
    root: ParentNode, location: Pick<Location, 'hostname' | 'pathname' | 'search'>, video: HTMLMediaElement | null,
): boolean {
    if (!video?.isConnected || location.pathname !== '/watch' || !/^(?:www\.|m\.)?youtube\.com$/i.test(location.hostname)
        || !Number.isFinite(video.duration) || video.duration <= 0) return false;
    const id = getYoutubeVideoId(location);
    if (!/^[\w-]{11}$/.test(id)) return false;
    const player = video.closest('#movie_player, .html5-video-player');
    const cc = player?.querySelector('.ytp-subtitles-button');
    if (!cc || player!.matches('.ad-showing, .ad-interrupting') || cc.getAttribute('aria-pressed') === 'true'
        || !(cc.hasAttribute('disabled') || cc.getAttribute('aria-disabled') === 'true')
        || player!.querySelector('.ytp-caption-window-container .ytp-caption-segment, #ytp-caption-window-container .ytp-caption-segment')) return false;
    let found = false;
    for (const script of root.querySelectorAll('script:not([src])')) {
        const response = readEvidence(script);
        if (response?.id !== id) continue;
        if (!response.absent || !(response.seconds > 0 && Math.abs(response.seconds - video.duration) <= 2)) return false;
        found = true;
    }
    return found;
}

/** 只允许浏览器自身可采集的普通播放音轨，不要求标签页、麦克风或 DRM 权限。 */
export function supportsYoutubePlaybackAsr(media: HTMLMediaElement | null): boolean {
    const video = media as (HTMLMediaElement & {captureStream?: unknown; mozCaptureStream?: unknown}) | null;
    return Boolean(video && !video.mediaKeys && !video.srcObject && typeof AudioContext === 'function'
        && (typeof video.captureStream === 'function' || typeof video.mozCaptureStream === 'function'));
}
