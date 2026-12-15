import {describe, expect, it} from 'vitest';
import {
  findYoutubeAiStart, parseYoutubeAiTimeline, planYoutubeAiBlock, validateYoutubeAiBlock, type YoutubeAiUnit,
} from '@/src/features/video-subtitle/content/youtubeAiTimeline';
import {parseYoutubeTimedTextResponse} from '@/src/features/video-subtitle/content/youtubeSubtitleData';

const base = 'https://www.youtube.com/api/timedtext?v=abcdefghijk';
const url = base + '&kind=asr&lang=en';
const row = (tStartMs: number, dDurationMs: number, ...segs: (string | [string, number])[]) => ({
  tStartMs, dDurationMs, segs: segs.map(s => typeof s === 'string' ? {utf8: s} : {utf8: s[0], tOffsetMs: s[1]}),
});
const encode = (...events: unknown[]) => JSON.stringify({events});
const read = (...events: unknown[]) => parseYoutubeAiTimeline(encode(...events), url);
const sample = encode(row(0, 2400, 'what', [' I', 300], [" didn't", 600]),
  row(1000, 2100, 'expect', [' was', 370], [' how', 600], [' fast', 940]),
  row(2500, 2400, 'it', [' failed', 240], [' so', 680], [' we', 900], [' started', 1120], [' again', 1590]));
const slots = (count: number, step = 400): YoutubeAiUnit[] =>
  Array.from({length: count}, (_, id) => ({id, startMs: id * step, endMs: (id + 1) * step, text: 'token' + id}));
const record = (endId: number, translation = '这是译文') => ({endId, translation});
const response = (...segments: unknown[]) => JSON.stringify({segments});

describe('YouTube 源时间锚点', () => {
  it('拒绝人工、二次翻译、其它语言、歧义及非 YouTube 来源；只有初始化轨提供明确证据时允许 URL 缺少 kind', () => {
    for (const source of ['bad', url.replace('https', 'http'), url.replace('youtube.com', 'youtube.com.evil.org'),
      url.replace('timedtext', 'other'), url + '&tlang=zh', url + '&v=a', url + '&lang=en', url + '&kind=asr',
      url.replace('asr', 'standard'), url.replace('lang=en', 'lang=fr'), base, base + '&lang=en', base + '&kind=asr',
      url + '&key=' + 'X'.repeat(33000)]) expect(parseYoutubeAiTimeline(sample, source)).toEqual([]);
    for (const track of [{}, {kind:'asr'}, {kind:'asr', languageCode: 'ja'}]) {
      expect(parseYoutubeAiTimeline(sample, url, track)).toEqual([]);
    }
    const track = {kind: 'asr', languageCode: 'en-US'};
    expect(parseYoutubeAiTimeline(sample, base, track)).toHaveLength(13);
    expect(parseYoutubeAiTimeline(sample, url, track)).toEqual(parseYoutubeAiTimeline(sample, url));
  });
  it('单个事件中的 AI 换屏点来自原有词时间，不改动普通解析结果；编号只来自本地', () => {
    const ordinary = parseYoutubeTimedTextResponse(sample);
    expect(ordinary).toHaveLength(3);
    const units = parseYoutubeAiTimeline(sample, url);
    expect(units).toHaveLength(13);
    expect(units[2]).toEqual({id: 2, startMs: 600, endMs: 1000, text: "didn't"});
    const block = planYoutubeAiBlock(units, 0, true)!;
    expect(block.payload.units).toEqual(units.map(({id, text}) => ({id, text})));
    const subtitles = validateYoutubeAiBlock(block, response(
      record(8, '没想到它这么快就失效了。'), record(12, '于是我们重新开始。')));
    expect(subtitles).toEqual([
      {startId: 0, endId: 8, startMs: 0, endMs: 3180, durationMs: 3180,
        text: "what I didn't expect was how fast it failed", translation: '没想到它这么快就失效了。'},
      {startId: 9, endId: 12, startMs: 3180, endMs: 4900, durationMs: 1720,
        text: 'so we started again', translation: '于是我们重新开始。'},
    ]);
    expect(parseYoutubeTimedTextResponse(sample)).toEqual(ordinary);
  });
  it('只消除同时间增量和时间重叠的同文重播，不去掉真实重复的口语', () => {
    const data = read(null, false, {window:1}, row(0, 1000, ' '), row(1200, 750, 'no'),
      row(100, 2000, 'no'), row(100, 2000, 'no no'), row(100, 2000, 'no', [' no', 500]),
      row(100, 2000, 'no'), row(600, 1400, 'no', [' no', 300]));
    expect(data.map(({text, startMs}) => [text, startMs])).toEqual([['no',100],['no',600],['no',900],['no',1200]]);
    expect(read(row(100, 2000, 'say', [' it', 300]), row(400, 700, 'it')).map(x => x.text)).toEqual(['say', 'it']);
    expect(read(row(100, 2000, 'word', [' overlaps', 480]), row(500, 1000, 'different')).map(x => x.text))
      .toEqual(['word overlaps', 'different']);
    expect(read(row(100, 2000, 'word', [' overlaps', 400]), row(500, 1000, 'differ')).map(x => x.text))
      .toEqual(['word overlaps', 'differ']);
    expect(read(row(0, 1000, 'one'), row(0, 1000, 'two'))).toEqual([]);
  });
  it('保留英文缩合、子词、标点、解码实体与空行；时标不可信时只放弃该行内部断点', () => {
    const units = read(row(0, 1700, '   can', ["'t", 80], [' re', 100], ['start', 170], [',', 210], ['  ', 260],
      ['now', 300], ['!', 310], ' &amp; later'), row(1800, 0, '\n'),
      row(2100, 1000, 'no', [' time', 510], [' travel', 500]),
      row(3200, 1000, 'one', [' anchor', 1000]), row(4300, 1000, 'one', [' anchor', -5]),
      row(5300, 2000, '<i>', [' hello', 800], '</i>'),
      row(7300, 750, 'R', [' &amp;', 0], ' D'), row(8100, 820, [' ', 30], ['tail', 200]));
    expect(units.map(item => item.text)).toEqual(["can't", 'restart,', 'now! & later', 'no time travel',
      'one anchor', 'one anchor', 'hello', 'R & D', 'tail']);
    expect(units.slice(0,3).map(u => u.startMs)).toEqual([0,100,300]);
  });
  it('损坏、旁白缺时间、负时长或超出资源上限时让原播放器接管，不伪造秒数', () => {
    for (const raw of ['', 'null', '<xml/>', '{"events":{}}', 'x'.repeat(4_194_305),
      encode(...Array(40_001).fill(0)), encode({segs: true}), encode({segs: [null]}),
      encode({segs:Array(1025).fill({utf8:'x'})}), encode({segs:[{utf8:'no start'}]}),
      encode(row(-2, 1000, 'line')), encode(row(0.5, 300, 'line')), encode(row(0, 0, 'no end')),
      encode(row(500, -2, 'line')), encode(row(0, 0.5, 'line')), encode(row(Number.MAX_SAFE_INTEGER, 50, 'line')),
      encode({tStartMs:0,segs:[{utf8:'missing end'}]}), encode(row(0,1200,'x'.repeat(1501))),
      encode(row(0,1000,'this\u202Ebad')), encode(row(0,1000,'malformed\uD8AA'))]) {
      expect(parseYoutubeAiTimeline(raw, url)).toEqual([]);
    }
    const big = Array.from({length:101}, (_, i) => row(i*2000, 2000, ...Array.from({length:1000},
      (_, j):[string,number] => [' a', j])));
    // One ASCII letter each plus separators is over the line budget: split the rows without changing total size.
    const compact = big.flatMap((r, i) => [0,1].map(k =>
      ({tStartMs: i*3000 + k*1500, dDurationMs:1500, segs:r.segs.slice(0,500)})));
    expect(read(...compact)).toEqual([]);
  });
});

describe('AI 请求计划', () => {
  it('按时间命中当前句，位于片头、空档、句尾时找下一条', () => {
    const units = read(row(100, 1000, 'One.'), row(2000, 1200, 'Two.'));
    expect([NaN, -1, 100, 1099, 1100, 1555, 2000, 3200].map(t => findYoutubeAiStart(units, t)))
      .toEqual([2,0,0,0,1,1,1,2]);
  });
  it('首包尽早交付，遇到换人、明显停顿时不跨越，不能覆盖已预订的锚点', () => {
    const units = read(row(0, 1200, 'First.'), row(1200, 1600, 'Next'), row(2800, 1200, '>> Alex'),
      row(4000, 1000, 'is back'), row(6500, 1000, '[music]'));
    expect(planYoutubeAiBlock(units, 0, true)?.endIndex).toBe(1);
    expect(planYoutubeAiBlock(units, 0, false)?.endIndex).toBe(2);
    expect(planYoutubeAiBlock(units, 2, false)?.endIndex).toBe(4);
    expect(planYoutubeAiBlock(units, 2, true, 3)?.payload).toEqual({
      units: [{id: 2, text: '>> Alex'}], contextBefore:'First. Next', contextAfter:'is back [music]',
    });
    for (const start of [-1,0.5,5,200]) expect(planYoutubeAiBlock(units,start,true)).toBeNull();
    for (const end of [0,1.25]) expect(planYoutubeAiBlock(units,0,true,end)).toBeNull();
    expect(planYoutubeAiBlock([{...units[0],text:'a'.repeat(1501)}], 0, false)).toBeNull();
  });
  it('请求边界优先靠近自然停顿，长片和密集字幕仍有上下文、数量、字符上限', () => {
    const units = slots(240, 200);
    expect(planYoutubeAiBlock(units, 0, true)?.units).toHaveLength(32);
    const dense = planYoutubeAiBlock(units, 50, false)!;
    expect(dense.units).toHaveLength(96);
    expect(dense.payload.contextBefore?.length).toBeLessThanOrEqual(240);
    expect(dense.payload.contextAfter?.length).toBeLessThanOrEqual(240);
    const speech = slots(60, 1000);
    speech[4].text = 'but';
    expect(planYoutubeAiBlock(speech, 0, true)?.endIndex).toBe(4);
    speech[6].text = 'tomorrow,';
    expect(planYoutubeAiBlock(speech, 0, true)?.endIndex).toBe(7);
    speech[11].text = 'First.';
    speech[19].text = 'Second.';
    expect(planYoutubeAiBlock(speech, 0, false)?.endIndex).toBe(20);
    speech[19].text = 'Second';
    speech[20].startMs += 450;
    expect(planYoutubeAiBlock(speech, 0, false)?.endIndex).toBe(20);
    speech[20].text = '>> New';
    expect(planYoutubeAiBlock(speech, 0, false)?.endIndex).toBe(20);
    const huge = slots(20).map(u => ({...u, text:'x'.repeat(500)}));
    expect(planYoutubeAiBlock(huge,0,false)?.units.length).toBe(3);
  });
});

describe('AI 回复严格校验', () => {
  const block = planYoutubeAiBlock(slots(8), 2, false, 6)!;
  it('不让模型将整段对白塞到同一屏，也不猜测一个不可分的原始锚点的内部时间', () => {
    const long = planYoutubeAiBlock(slots(14, 1000), 0, false)!;
    expect(long.endIndex).toBe(14);
    expect(validateYoutubeAiBlock(long, response(record(13)))).toBeNull();
    expect(validateYoutubeAiBlock(long, response(record(6), record(13)))).toHaveLength(2);
    const single = planYoutubeAiBlock(slots(1, 11_000), 0, false)!;
    expect(validateYoutubeAiBlock(single, response(record(0)))?.[0].durationMs).toBe(11_000);
    const wide = planYoutubeAiBlock(slots(2).map(unit => ({...unit, text: 'x'.repeat(120)})), 0, false)!;
    expect(validateYoutubeAiBlock(wide, response(record(1)))).toBeNull();
  });
  it('只接受完全覆盖当前请求且不重叠的编号，拒绝模型改写原文、时间和注入字段', () => {
    for (const raw of ['', 'x'.repeat(32769), 'null', 'broken', '{"segments":false}', response(), response(null),
      response(record(2), record(4), record(3), record(5)), response(record(2), record(2), record(5)),
      response(record(5),record(5),record(5),record(5),record(5)), response(record(4)), response(record(6)),
      response(record(1)), response(record(3.5)), response({...record(5), text:'invented'}),
      response({...record(5), startMs:3456}), response({...record(5), translation:1}),
      JSON.stringify({segments:[record(5)], extra:'metadata'}), response(record(5,' ')),
      response(record(5,'x'.repeat(1025))), response(record(5,'\u0003')), response(record(5,'<i>injection</i>')),
      response(record(5, '\u200B'))]) expect(validateYoutubeAiBlock(block, raw)).toBeNull();
    expect(validateYoutubeAiBlock(block, response(record(3), record(5, '  👍 ')))).toEqual([
      {startId:2, endId:3, startMs:800, endMs:1600, durationMs:800, text:'token2 token3', translation:'这是译文'},
      {startId:4, endId:5, startMs:1600, endMs:2400, durationMs:800, text:'token4 token5', translation:'👍'},
    ]);
  });
});
