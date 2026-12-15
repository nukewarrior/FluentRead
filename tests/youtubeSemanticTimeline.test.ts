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

describe('YouTube English ASR clause boundaries before translation', () => {
  // Artificial JSON3 recording: event breaks are selected by the rolling display, not by sentence.
  function rolling(lines: string[]) {
    let position = 100;
    const events = lines.map((line) => {
      const tStartMs = position;
      const segs = line.split(' ').map((word, i) => ({utf8: (i ? ' ' : '') + word, tOffsetMs: i * 300}));
      position += segs.length * 300;
      return {tStartMs, dDurationMs: segs.length * 300 + 650, segs};
    });
    const response = validateYoutubeTimedTextMessage({source: 'fluent-read', type: 'fluent-read-youtube-timedtext',
      url: asr, responseText: JSON.stringify({events})}, 'https://www.youtube.com/watch?v=demo')!;
    expect(response.cues.map(c => c.text)).toEqual(lines);
    return response.cues;
  }

  it('backs up from a dangling predicate to a complete clause at a real intra-event timestamp', () => {
    // The old greedy 20-word cut ended in "the results were" / "completely different".
    const input = rolling(['we trained the model', 'on a small data set but when',
      'we tried it on real traffic the', 'results were completely different']);
    const output = segment(input);
    expect(output).toEqual([
      {...cue('we trained the model on a small data set', 100, 2700), sourceCueIndices: [0, 1]},
      {...cue('but when we tried it on real traffic the results were completely different', 2800, 4550),
        sourceCueIndices: [1, 2, 3]},
    ]);
    expect(output.map(c => c.text).join(' ')).toBe(input.map(c => c.text).join(' '));
    expect(segment(input, base)).toBe(input);
  });

  it('prefers a balanced condition and its consequence to an orphaned "at startup" tail', () => {
    const input = rolling(['if you want to speed up your', 'computer the first thing you should',
      'do is check the programs that', 'run at startup']);
    expect(segment(input).map(c => c.text)).toEqual(['if you want to speed up your computer',
      'the first thing you should do is check the programs that run at startup']);
  });

  it('keeps speaker markers attached, without translating a marker by itself or mixing speakers', () => {
    const lines = ['>> how are you doing today?', ">> I'm doing fine thanks"];
    const original = rolling(lines);
    expect(segment(original).map(c => c.text)).toEqual(lines);
    const multiple = rolling(['>> how are you', "doing today? >> I'm doing fine thanks"]);
    expect(segment(multiple).map(c => c.text)).toEqual(lines);
  });

  it('respects clause transitions even without punctuation; does not turn short lists into captions', () => {
    expect(segment(rolling(['first we need to turn off the', 'power and then we can safely',
      'remove the cover and replace', 'the battery'])).map(c => c.text)).toEqual([
      'first we need to turn off the power', 'and then we can safely remove the cover and replace the battery']);
    expect(segment(rolling(['we need salt and', 'pepper for this dish'])).map(c => c.text)).toEqual([
      'we need salt and pepper for this dish']);
    expect(segment([cue('we can see it now', 0, 1900), cue('everything works as expected', 2370, 1500)]))
      .toHaveLength(2);
  });

  it('retains true event starts through the 14-word normalization pass and reuses the dry track on opt-out', () => {
    const words = 'we finally got the server running but when we tried to connect from another computer it kept timing out'.split(' ');
    const original = finalizeVideoSubtitleCues(words.map((word, i) => cue(word, 300 * i, 300)));
    expect(original).toHaveLength(2);
    expect(segment(original).map(c => [c.text, c.startMs])).toEqual([
      ['we finally got the server running', 0], ['but when we tried to connect from another computer it kept timing out', 1800]]);
    expect(getYoutubeSemanticCues(original, asr, false)).toBe(original);
  });

  it('isolates unreliable rolling marks, preserves leading-space offsets and leaves untimed prose indivisible', () => {
    const input = finalizeVideoSubtitleCues(parseYoutubeTimedTextResponse(JSON.stringify({events: [
      {tStartMs: 0, dDurationMs: 3000, segs: [{utf8: 'Intro.'}, {utf8: ' Welcome.', tOffsetMs: 2300}]},
      {tStartMs: 1800, dDurationMs: 2700, segs: [{utf8: '  The server is down.'}, {utf8: ' Here is', tOffsetMs: 1500}]},
      {tStartMs: 4500, dDurationMs: 1500, segs: [{utf8: 'how to fix it.'}]},
    ]})));
    expect(segment(input)).toEqual([
      {...cue('Intro. Welcome.', 0, 1800), sourceCueIndices: [0]},
      {...cue('The server is down.', 1800, 1500), sourceCueIndices: [1]},
      {...cue('Here is how to fix it.', 3300, 2700), sourceCueIndices: [1, 2]},
    ]);
  });
});

it('uses nested word offsets during a stream merge and skips irreconcilable normalization', () => {
  const nested = finalizeVideoSubtitleCues(parseYoutubeTimedTextResponse(JSON.stringify({events: [
    {tStartMs: 0, dDurationMs: 800, segs: [{utf8: 'the server'}]},
    {tStartMs: 800, dDurationMs: 600, segs: [{utf8: 'was'}]},
    {tStartMs: 1400, dDurationMs: 700, segs: [{utf8: 'still'}]},
    {tStartMs: 2100, dDurationMs: 700, segs: [{utf8: 'down'}, {utf8: ' but', tOffsetMs: 300}]},
    {tStartMs: 2800, dDurationMs: 1600, segs: [{utf8: 'we were able to recover.'}]},
  ]})));
  expect(nested).toHaveLength(1);
  expect(segment(nested).map(c => [c.text, c.startMs])).toEqual([
    ['the server was still down', 0], ['but we were able to recover.', 2400]]);
  const multiline = finalizeVideoSubtitleCues([cue('the\nserver', 0), cue('was', 1000), cue('still', 2000)]);
  expect(segment(multiline)).toBe(multiline);
});

it('abandons an oversized split whether the excess occurs before a later sentence or at the tail', () => {
  const beginning = Array.from({length: 19999}, (_, i) => cue('Already done.', i * 1000));
  const make = (text: string) => parseYoutubeTimedTextResponse(JSON.stringify({events: [
    {tStartMs: 19999000, dDurationMs: 6500, segs: text.split(' ').map((word, i) =>
      ({utf8: (i ? ' ' : '') + word, tOffsetMs: i * 250}))},
  ]}));
  for (const ending of [
    'we have enough light but we need more time',
    'we have enough light but we need more time. Next.',
    'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty more',
  ]) {
    const input = [...beginning, ...make(ending)];
    expect(segment(input)).toBe(input);
  }
});
