import {describe, expect, it} from 'vitest';
import {getYoutubeSemanticCues, isYoutubeSemanticTimeline, rememberYoutubeTrack} from '@/src/features/video-subtitle/content/youtubeSemanticTimeline';
import {finalizeVideoSubtitleCues, parseYoutubeTimedTextResponse, type VideoSubtitleCue} from '@/src/features/video-subtitle/content/youtubeSubtitleData';
import {validateYoutubeTimedTextMessage} from '@/src/features/video-subtitle/content/youtubeTimedTextMessage';

const base = 'https://www.youtube.com/api/timedtext?v=demo&lang=en';
const asr = base + '&kind=asr';
const cue = (text: string, startMs: number, durationMs = 1000) => ({text, startMs, durationMs});
const segment = (cues: VideoSubtitleCue[], url = asr) => getYoutubeSemanticCues(cues, url, true);
const raw = () => [cue('One day we', 0), cue('went to the', 1000), cue('park together.', 2200)];

describe('YouTube experimental English ASR playback timeline', () => {
  it('merges adjacent fragments and preserves original references for opt-out and replay', () => {
    const input = raw();
    expect(getYoutubeSemanticCues(input, asr, false)).toBe(input);
    const output = segment(input);
    expect(output).toEqual([{...cue('One day we went to the park together.', 0, 3200), sourceCueIndices: [0, 1, 2]}]);
    expect(isYoutubeSemanticTimeline(output)).toBe(true);
    expect(isYoutubeSemanticTimeline(input)).toBe(false);
    expect(segment(input)).toBe(output);
    expect(segment(output)).toBe(output);
    expect(getYoutubeSemanticCues(input, asr, false)).toBe(input);
    expect(input).toEqual(raw());
  });

  it('requires an unambiguous native English ASR track, never human, translated or unrelated sources', () => {
    const input = raw();
    for (const url of [base, asr + '&tlang=fr', asr + '&lang=fr', asr + '&kind=asr',
      asr.replace('lang=en', 'lang=de'), asr.replace('www.youtube.com', 'example.com'),
      asr.replace('api/timedtext', 'watch'), 'x:native', 'not a url', 'https://youtube.com/api/timedtext?kind=asr']) {
      expect(segment(input, url)).toBe(input);
    }
    expect(segment(input, asr.replace('lang=en', 'lang=en-GB'))).toHaveLength(1);
    rememberYoutubeTrack(input, {baseUrl: base, languageCode: 'en'});
    expect(segment(input, asr)).toBe(input);
    rememberYoutubeTrack(input, {baseUrl: base, languageCode: 'en', kind: 'asr'});
    expect(segment(input, base)).toHaveLength(1);
    expect(segment(input, 'https://www.youtube.com/api/timedtext?v=demo')).toHaveLength(1);
    rememberYoutubeTrack(input, {baseUrl: base, languageCode: 'fr', kind: 'asr'});
    expect(segment(input, asr)).toBe(input);
  });

  it('uses real JSON3 word offsets to split inside a cue and rejoin the next cue after bridge validation', () => {
    const source = JSON.stringify({events: [
      {tStartMs: 500, dDurationMs: 2500, segs: [{utf8: 'Good morning.'}, {utf8: ' How', tOffsetMs: 1200},
        {utf8: ' are', tOffsetMs: 1800}, {utf8: ' you', tOffsetMs: 2000}]},
      {tStartMs: 3050, dDurationMs: 1000, segs: [{utf8: 'doing today?'}]},
    ]});
    const response = validateYoutubeTimedTextMessage({source: 'fluent-read', type: 'fluent-read-youtube-timedtext',
      url: asr, responseText: source}, 'https://www.youtube.com/watch?v=demo')!;
    expect(segment(response.cues)).toEqual([
      {...cue('Good morning.', 500, 1200), sourceCueIndices: [0]},
      {...cue('How are you doing today?', 1700, 2350), sourceCueIndices: [0, 1]},
    ]);
    expect(response.cues.map(item => item.text)).toEqual(['Good morning. How are you', 'doing today?']);
  });

  it('does not invent word-level times when offsets are absent, malformed, non-increasing, midword or ambiguous', () => {
    const make = (segs: unknown[], duration = 2200) => finalizeVideoSubtitleCues(parseYoutubeTimedTextResponse(JSON.stringify({
      events: [{tStartMs: 1000, dDurationMs: duration, segs}],
    })));
    for (const segs of [
      [{utf8: 'Go now. Wait here.'}],
      [{utf8: 'Go now.'}, {utf8: ' Wait here.'}],
      [{utf8: 'Go now.'}, {utf8: ' Wait here.', tOffsetMs: 0}],
      [{utf8: 'Go now.'}, {utf8: ' Wait here.', tOffsetMs: -1}],
      [{utf8: 'Go now.'}, {utf8: ' Wait here.', tOffsetMs: '500'}],
      [{utf8: 'Go now.'}, {utf8: ' Wait here.', tOffsetMs: 2200}],
      [{utf8: 'Go now.'}, {utf8: ' Wait', tOffsetMs: 1500}, {utf8: ' here.', tOffsetMs: 500}],
      [{utf8: 'Go now.'}, {utf8: 'Wait here.', tOffsetMs: 1000}],
      [{utf8: 'Go now.'}, null, {utf8: ' Wait here.', tOffsetMs: 1000}],
      [{utf8: 'Go &amp; stay.'}, {utf8: ' Wait here.', tOffsetMs: 1200}],
    ]) {
      const input = make(segs);
      expect(segment(input)).toBe(input);
    }
    expect(segment(make([{utf8: 'Go now. '}, {utf8: 'Wait here.', tOffsetMs: 1200}]))).toHaveLength(2);
    expect(segment(make([{utf8: 'Go now.'}, {utf8: ' Wait here.', tOffsetMs: 1200}], 0))).toHaveLength(1);
  });

  it('honors speaker, pause, abbreviation, punctuation and length boundaries without leaking rolling overlap', () => {
    const output = segment([cue('Meet my friend Dr.', 0, 2400), cue('Jones here.', 1200, 2200),
      cue('A new idea', 2600), cue('after the pause', 4300), cue('>> Next speaker', 5300),
      cue('[Music]', 6300), cue('One two three four five six seven eight,', 7300), cue('then a new thought', 8300)]);
    expect(output.map(c => c.text)).toEqual(['Meet my friend Dr. Jones here.', 'A new idea', 'after the pause',
      '>> Next speaker', '[Music]', 'One two three four five six seven eight,', 'then a new thought']);
    expect(output[0]).toMatchObject({startMs: 0, durationMs: 2600});
    const many = Array.from({length: 25}, (_, i) => cue('some more words', i * 1000));
    const joined = segment(many);
    expect(joined.map(c => c.text).join(' ')).toBe(many.map(c => c.text).join(' '));
    expect(joined.every(c => c.durationMs <= 8000 && c.text.split(' ').length <= 20)).toBe(true);
    expect(segment([cue('a'.repeat(119), 0), cue('go', 1000)])).toHaveLength(2);
    expect(segment([cue('still here', 0, 8000), cue('try again', 8000)])).toHaveLength(2);
    expect(segment([cue('it', 0), cue('’s time', 1000)])[0].text).toBe('it’s time');
  });

  it('falls back on identical start times, invalid durations, and unsafe timelines', () => {
    for (const input of [[], [cue('A', 0), cue('B', 0)], [cue('Broken', 100, -100)], [cue('   ', 0)],
      Array.from({length: 20_001}, (_, i) => cue('hello', i * 1000))]) {
      expect(segment(input)).toBe(input);
    }
    const overlap = finalizeVideoSubtitleCues(parseYoutubeTimedTextResponse(JSON.stringify({events: [
      {tStartMs: 0, dDurationMs: 2000, segs: [{utf8: 'Play.'}, {utf8: ' Pause.', tOffsetMs: 1800}]},
      {tStartMs: 1000, dDurationMs: 1000, segs: [{utf8: 'Another line.'}]},
    ]})));
    expect(segment(overlap)).toBe(overlap);
    // An unsafe split cannot leak a half-built timeline, even if it crosses the bridge budget only after splitting.
    const timed = parseYoutubeTimedTextResponse(JSON.stringify({events: [
      {tStartMs: 0, dDurationMs: 1000, segs: [{utf8: 'Go.'}, {utf8: ' Stop.', tOffsetMs: 500}]},
    ]}));
    const expanded = [...timed, ...Array.from({length: 19_999}, (_, i) => cue('A word.', (i + 1) * 1000))];
    expect(segment(expanded)).toBe(expanded);
    // If upstream revises text without matching offsets, never emit an empty timed fragment.
    timed[0].text = 'Go.';
    expect(segment(timed)).toBe(timed);
  });
});
