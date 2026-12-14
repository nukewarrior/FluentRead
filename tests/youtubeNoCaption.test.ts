/**
 * @file tests/youtubeNoCaption.test.ts
 * 文件职责：验证无轨判定与播放采集能力。
 * 主要内容：使用离线页面样本覆盖正常无轨、SPA 旧脚本、冲突轨、广告与 CC 边界。
 * 模块边界：不访问真实 YouTube、网络或麦克风。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {hasYoutubeNoCaptionEvidence, supportsYoutubePlaybackAsr} from '@/src/features/video-subtitle/content/youtubeNoCaption';

const details = {videoId: 'abc12345678', lengthSeconds: '60', isLiveContent: false};
const normal = {playabilityStatus: {status: 'OK'}, videoDetails: details};

function fixture() {
    const {document} = parseHTML('<html><head></head><body><div id="movie_player"><video></video><button class="ytp-subtitles-button" aria-pressed="false" disabled></button></div></body></html>');
    const video = document.querySelector('video')!;
    const cc = document.querySelector('button')!;
    const location = new URL('https://www.youtube.com/watch?v=abc12345678');
    Object.defineProperty(video, 'duration', {configurable: true, value: 60});
    function add(value: unknown) {
        const script = document.createElement('script');
        script.textContent = typeof value === 'string' ? value : 'var ytInitialPlayerResponse = ' + JSON.stringify(value) + ';';
        document.head.append(script);
        return script;
    }
    const check = () => hasYoutubeNoCaptionEvidence(document, location, video);
    return {document, location, video, cc, check, add};
}

afterEach(() => vi.unstubAllGlobals());

describe('YouTube no-caption evidence', () => {
    it('requires positive VOD evidence and a disabled CC button, not simply CC off', () => {
        const f = fixture();
        f.add('var foo = 1;');
        f.add('ytInitialPlayerResponse = {');
        f.add('ytInitialPlayerResponse = {BAD}');
        f.add({videoDetails: {videoId: 'old'}});
        expect(f.check()).toBe(false);
        f.add(normal);
        expect(f.check()).toBe(true);
        expect(f.check()).toBe(true);
        f.cc.removeAttribute('disabled');
        expect(f.check()).toBe(false);
        f.cc.setAttribute('aria-disabled', 'true');
        expect(f.check()).toBe(true);
        f.cc.setAttribute('aria-pressed', 'true');
        expect(f.check()).toBe(false);
        f.cc.setAttribute('aria-pressed', 'false');
        f.video.parentElement!.className = 'ad-showing';
        expect(f.check()).toBe(false);
        f.video.parentElement!.className = 'ad-interrupting';
        expect(f.check()).toBe(false);
        f.video.parentElement!.className = '';
        f.video.parentElement!.insertAdjacentHTML('beforeend', '<div id="ytp-caption-window-container"><span class="ytp-caption-segment">native</span></div>');
        expect(f.check()).toBe(false);
        f.cc.remove();
        expect(f.check()).toBe(false);
    });

    it('accepts an explicit empty list, rejects any conflicting response including broken tracks', () => {
        const f = fixture();
        f.add({...normal, captions: {playerCaptionsTracklistRenderer: {captionTracks: []}}});
        expect(f.check()).toBe(true);
        f.add({...normal, captions: {playerCaptionsTracklistRenderer: {captionTracks: [{}]}}});
        expect(f.check()).toBe(false);
    });

    it.each([
        {}, {videoDetails: details}, {...normal, playabilityStatus: {status: 'ERROR'}},
        {...normal, captions: {}}, {...normal, captions: null},
        {...normal, videoDetails: {...details, isLiveContent: true}},
        {...normal, videoDetails: {...details, isLive: true}},
        {...normal, videoDetails: {...details, isUpcoming: true}},
        {...normal, videoDetails: {...details, isLiveContent: undefined}},
        {...normal, videoDetails: {...details, lengthSeconds: '66'}},
        {...normal, videoDetails: {...details, lengthSeconds: 'NaN'}},
        {...normal, microformat: {playerMicroformatRenderer: {liveBroadcastDetails: {}}}},
    ])('rejects incomplete, live or mismatched data %#', response => {
        const f = fixture(); f.add(response);
        expect(f.check()).toBe(false);
    });

    it('does not infer support from an SPA navigation, detached video, non-VOD URL or unknown duration', () => {
        const f = fixture(); f.add(normal);
        expect(hasYoutubeNoCaptionEvidence(f.document, f.location, null)).toBe(false);
        f.location.pathname = '/shorts/abc12345678'; expect(f.check()).toBe(false);
        f.location.pathname = '/watch'; f.location.hostname = 'example.org'; expect(f.check()).toBe(false);
        f.location.hostname = 'youtube.com'; f.location.search = '?v=abc'; expect(f.check()).toBe(false);
        f.location.search = '?v=zzzzzzzzzzz'; expect(f.check()).toBe(false);
        f.location.search = '?v=abc12345678'; expect(f.check()).toBe(true);
        for (const duration of [Infinity, 0]) {
            Object.defineProperty(f.video, 'duration', {value: duration});
            expect(f.check()).toBe(false);
        }
        f.video.remove(); expect(f.check()).toBe(false);
    });

    it('requires WebAudio plus element capture, never falls back to screen, mic or protected media', () => {
        const f = fixture();
        expect(supportsYoutubePlaybackAsr(null)).toBe(false);
        expect(supportsYoutubePlaybackAsr(f.video)).toBe(false);
        vi.stubGlobal('AudioContext', class {});
        expect(supportsYoutubePlaybackAsr(f.video)).toBe(false);
        const capture = vi.fn();
        Object.assign(f.video, {mozCaptureStream: capture}); expect(supportsYoutubePlaybackAsr(f.video)).toBe(true);
        Object.assign(f.video, {captureStream: capture}); expect(supportsYoutubePlaybackAsr(f.video)).toBe(true);
        Object.assign(f.video, {srcObject: {}}); expect(supportsYoutubePlaybackAsr(f.video)).toBe(false);
        Object.assign(f.video, {srcObject: null, mediaKeys: {}}); expect(supportsYoutubePlaybackAsr(f.video)).toBe(false);
        expect(capture).not.toHaveBeenCalled();
    });
});
