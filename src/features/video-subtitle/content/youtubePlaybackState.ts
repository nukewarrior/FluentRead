/**
 * @file YouTube 播放源状态，不发请求，不修改播放器。
 * 原生 CC 的 aria-pressed 必须来自当前播放器；没有按钮不等于没有轨。
 */
export const YOUTUBE_CC_SELECTOR = '.ytp-subtitles-button';

export type YoutubePlaybackSource = 'ad' | 'off' | 'ready' | 'limited' | 'error' | 'none' | 'loading';

export function readYoutubeCc(player: HTMLElement | null): boolean | null {
    const value = player?.querySelector(YOUTUBE_CC_SELECTOR)?.getAttribute('aria-pressed');
    return value === 'true' ? true : value === 'false' ? false : null;
}

export function isYoutubeAd(player: HTMLElement | null): boolean {
    return player?.matches('.ad-showing, .ad-interrupting') ?? false;
}

export function canUseYoutubeCaptions(cc: boolean | null, independent: boolean, ad: boolean): boolean {
    return !ad && (independent || cc !== false);
}

export function describeYoutubePlayback(input: {
    cc: boolean | null;
    independent: boolean;
    ad: boolean;
    hasTimedTrack: boolean;
    hasVisibleLine: boolean;
    error: 'limited' | 'error' | null;
    noTrackProven: boolean;
}): YoutubePlaybackSource {
    if (input.ad) return 'ad';
    if (!input.independent && input.cc === false) return input.noTrackProven ? 'none' : 'off';
    if (input.hasTimedTrack || input.hasVisibleLine) return 'ready';
    if (input.error) return input.error;
    return input.noTrackProven ? 'none' : 'loading';
}
