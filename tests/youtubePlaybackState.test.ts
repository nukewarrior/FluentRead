/** Verify source state without a live YouTube session or translation request. */
import {describe, expect, it} from 'vitest';
import {canUseYoutubeCaptions, describeYoutubePlayback, isYoutubeAd, readYoutubeCc, YOUTUBE_CC_SELECTOR} from '@/src/features/video-subtitle/content/youtubePlaybackState';

const base = {cc: true, independent: false, ad: false, hasTimedTrack: false, hasVisibleLine: false, error: null, noTrackProven: false} as const;

describe('YouTube playback source', () => {
  it('uses only the active player CC control; missing markup is not no-track evidence', () => {
    function playerWith(pressed: string | null): HTMLElement {
      return {querySelector(selector: string) {
        expect(selector).toBe(YOUTUBE_CC_SELECTOR);
        return pressed === null ? null : {getAttribute: () => pressed};
      }} as unknown as HTMLElement;
    }
    expect(readYoutubeCc(null)).toBe(null);
    expect(readYoutubeCc(playerWith('true'))).toBe(true);
    expect(readYoutubeCc(playerWith('false'))).toBe(false);
    expect(readYoutubeCc(playerWith(null))).toBe(null);
    expect(readYoutubeCc(playerWith('mixed'))).toBe(null);
  });

  it('does not queue native CC work while disabled or while an ad is active', () => {
    expect(canUseYoutubeCaptions(false, false, false)).toBe(false);
    expect(canUseYoutubeCaptions(true, false, false)).toBe(true);
    expect(canUseYoutubeCaptions(null, false, false)).toBe(true);
    expect(canUseYoutubeCaptions(false, true, false)).toBe(true);
    expect(canUseYoutubeCaptions(true, true, true)).toBe(false);
    expect(isYoutubeAd(null)).toBe(false);
    expect(isYoutubeAd({matches: () => false} as unknown as HTMLElement)).toBe(false);
    expect(isYoutubeAd({matches: (selector: string) => selector.includes('.ad-showing')} as HTMLElement)).toBe(true);
  });

  it('distinguishes a timeline gap with a ready source, user-off, loading, throttling and no tracks', () => {
    expect(describeYoutubePlayback(base)).toBe('loading');
    expect(describeYoutubePlayback({...base, cc: false, hasTimedTrack: true})).toBe('off');
    expect(describeYoutubePlayback({...base, cc: false, noTrackProven: true})).toBe('none');
    expect(describeYoutubePlayback({...base, noTrackProven: true})).toBe('none');
    expect(describeYoutubePlayback({...base, cc: false, independent: true, hasTimedTrack: true})).toBe('ready');
    expect(describeYoutubePlayback({...base, hasVisibleLine: true, error: 'limited'})).toBe('ready');
    expect(describeYoutubePlayback({...base, error: 'limited'})).toBe('limited');
    expect(describeYoutubePlayback({...base, error: 'error'})).toBe('error');
    expect(describeYoutubePlayback({...base, ad: true, hasTimedTrack: true})).toBe('ad');
  });
});
