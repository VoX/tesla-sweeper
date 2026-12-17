// The move-your-car map (src/server/map/): curbs from OSM, their schedules, the render, the Overpass cache and
// retries, the Slack upload, and the DM that falls back to text. No network: every outside call is injected.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DATA = mkdtempSync(join(tmpdir(), 'sweeper-map-'));
process.env.SWEEPER_DATA_DIR = DATA;          // the Overpass disk cache and the (absent) slack-install.json
process.env.SLACK_BOT_TOKEN = 'xoxb-test';    // botToken()'s env fallback

const { orientWays, curbsNear, curbStatus } = await import('../map/sides.js');
const { streetKey, sameAddress, scheduleCurbs, _resetScheduleCache } = await import('../map/schedule.js');
const { parseNearby, cellOf, fetchNearby, _resetNearbyCache, CACHE_DIR } = await import('../map/nearby.js');
const { pickCurbs, pickLines, buildMoveMap } = await import('../map/index.js');
const { moveMapSvg, svgToPng, offsetLine } = await import('../map/render.js');
const { sendMoveDM, picksBlock, mapTitles } = await import('../map/dm.js');
const { postSlackDMWithImage } = await import('../integrations/slack.js');
const { crossSign } = await import('../integrations/overpass.js');

// A made-up east-west "Elm Street" at lat 42.39, two OSM ways meeting at lng -71.100, the second digitised WEST
// (reversed). Odd numbers on the north curb, even on the south. The car sits just south of the street.
const LAT = 42.39;
const w1 = [{ lat: LAT, lng: -71.102 }, { lat: LAT, lng: -71.100 }];          // east
const w2 = [{ lat: LAT, lng: -71.098 }, { lat: LAT, lng: -71.100 }];          // west, ends where w1 ends
const N = 0.0002, S = -0.0002;
const elmBuildings = [
  ...[1, 3, 5].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + N, lng: -71.1015 + i * 0.0005 })),
  ...[7, 9].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + N, lng: -71.0995 + i * 0.0006 })),
  ...[2, 4, 6].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + S, lng: -71.1015 + i * 0.0005 })),
  ...[8, 10].map((num, i) => ({ num, street: 'Elm Street', lat: LAT + S, lng: -71.0995 + i * 0.0006 })),
];
const car = { lat: LAT - 0.00005, lng: -71.0994 };
const elm = () => curbsNear({ streets: [{ name: 'Elm Street', geom: w1 }, { name: 'Elm Street', geom: w2 }], buildings: elmBuildings, car });

describe('sides: one street, two ways digitised opposite', () => {
  it('orientWays turns the reversed way round, chained through the shared end node', () => {
    const [a, b] = orientWays([w1, w2]);
    expect(a).toEqual(w1);
    expect(b[0]).toEqual(w2[1]);     // now starts at -71.100, where w1 ends
    expect(b.at(-1)).toEqual(w2[0]);
  });

  it('finds the odd curb north and the even curb south on BOTH ways', () => {
    const curbs = elm();
    expect(curbs.map((c) => c.parity).sort()).toEqual(['even', 'odd']);
    const north = { lat: LAT + N, lng: -71.1 }, south = { lat: LAT + S, lng: -71.1 };
    for (const c of curbs) {
      for (const w of c.ways) {
        // the curb's sign is its side of each (oriented) way: odd -> the north point's side, even -> the south's
        const side = crossSign(w.geom[0], w.geom.at(-1), c.parity === 'odd' ? north : south);
        expect(side).toBe(w.sign);
      }
    }
  });

  it('gives each curb its house nearest the car and the street distance', () => {
    const byP = Object.fromEntries(elm().map((c) => [c.parity, c]));
    expect(byP.even.rep.num).toBe(8);        // -71.0995 south: nearest the car at -71.0994
    expect(byP.odd.rep.num).toBe(7);
    expect(byP.even.distM).toBe(6);          // 0.00005 deg of latitude
  });

  it('leaves out a street whose numbers do not settle which side is odd', () => {
    const tie = [{ num: 1, street: 'Elm Street', lat: LAT + N, lng: -71.101 }, { num: 3, street: 'Elm Street', lat: LAT + S, lng: -71.101 }];
    expect(curbsNear({ streets: [{ name: 'Elm Street', geom: w1 }], buildings: tie, car })).toEqual([]);
  });

  it('curbStatus: today and tomorrow are sweep, 2-4 days soon, else clear', () => {
    expect(curbStatus('2026-07-01', '2026-07-01')).toBe('sweep');
    expect(curbStatus('2026-07-02', '2026-07-01')).toBe('sweep');
    expect(curbStatus('2026-07-03', '2026-07-01')).toBe('soon');
    expect(curbStatus('2026-07-05', '2026-07-01')).toBe('soon');
    expect(curbStatus('2026-07-06', '2026-07-01')).toBe('clear');
    expect(curbStatus(null, '2026-07-01')).toBe('clear');
  });
});

describe('schedule: Recollect per curb', () => {
  it('matches a suggestion only for the same number on the same street', () => {
    expect(streetKey('Elm Place')).toBe('elm pl');
    expect(sameAddress('22 Elm Pl, Somerville', 22, 'Elm Place')).toBe(true);
    expect(sameAddress('22 Elm St, Somerville', 22, 'Elm Place')).toBe(false);
    expect(sameAddress('24 Elm Pl, Somerville', 22, 'Elm Place')).toBe(false);
  });

  const curb = (street, parity, num) => ({ street, parity, rep: { num }, distM: 10, ways: [] });
  const ev = (day, name) => ({ day, flags: [{ name }] });

  it('falls back to the nearest same-parity number, skips fuzzy hits, and counts from `from`', async () => {
    _resetScheduleCache();
    const suggest = vi.fn(async (q) => {
      if (q === '20 Beech Street') return [{ name: '20 Beech Ave, Somerville', place_id: 'X' }];  // fuzzy: rejected
      if (q === '22 Beech Street') return [{ name: '22 Beech St, Somerville', place_id: 'B22' }];
      return [];
    });
    const events = vi.fn(async () => [ev('2026-07-01', 'Street Sweeping EVEN 8AM_12PM'), ev('2026-07-09', 'Street Sweeping EVEN 8AM_12PM'), ev('2026-07-02', 'Street Sweeping ODD 8AM_12PM')]);
    const { parseSweepFlags } = await import('../integrations/recollect.js');
    const deps = { suggestAddress: suggest, fetchSweepEvents: events, parseSweepFlags };
    const [even, odd] = await scheduleCurbs([curb('Beech Street', 'even', 20), curb('Beech Street', 'odd', 21)],
      { today: '2026-07-01', from: '2026-07-02', deps });
    expect(even.place).toBe('22 Beech St, Somerville');
    expect(even.next.date).toBe('2026-07-09');       // the 07-01 sweep is before `from` (past noon)
    expect(even.status).toBe('clear');
    expect(odd.status).toBe('unknown');               // no odd number near 21 is indexed
    expect(suggest).toHaveBeenCalledWith('22 Beech Street');
  });
});

describe('nearby: Overpass, its cell cache and retries', () => {
  const answer = {
    elements: [
      { type: 'way', tags: { highway: 'residential', name: 'Elm Street' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1, lon: 3 }] },
      { type: 'way', tags: { highway: 'service' }, geometry: [{ lat: 1, lon: 2 }, { lat: 1, lon: 3 }] },
      { type: 'way', tags: { building: 'yes', 'addr:housenumber': '12A', 'addr:street': 'Elm Street' },
        geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 2 }, { lat: 2, lon: 2 }, { lat: 2, lon: 0 }, { lat: 0, lon: 0 }] },
    ],
  };

  it('parses streets, buildings and addressed centroids (a closed ring counts its first node once)', () => {
    const v = parseNearby(answer);
    expect(v.streets).toHaveLength(1);
    expect(v.buildings).toHaveLength(1);
    expect(v.addressed).toEqual([{ num: 12, street: 'Elm Street', lat: 1, lng: 1 }]);
  });

  it('retries a busy server with backoff, then caches the cell on disk', async () => {
    _resetNearbyCache();
    const res = (status, body) => ({ ok: status === 200, status, json: async () => body });
    const fetch = vi.fn().mockResolvedValueOnce(res(502)).mockResolvedValueOnce(res(200, { remark: 'runtime error: open64', elements: [] }))
      .mockResolvedValueOnce(res(200, answer));
    const sleep = vi.fn(async () => {});
    const v = await fetchNearby(42.3851, -71.1079, { fetch, sleep });
    expect(v.streets).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5000, 15000]);
    expect(readdirSync(CACHE_DIR)).toContain(`${cellOf(42.3851, -71.1079).key}.json`);
    // a car elsewhere in the same cell: from disk, no fetch (the memory cache cleared first)
    _resetNearbyCache();
    const again = vi.fn();
    expect((await fetchNearby(42.3849, -71.1081, { fetch: again, sleep })).streets).toHaveLength(1);
    expect(again).not.toHaveBeenCalled();
  });

  it('gives up after three tries, caching nothing', async () => {
    _resetNearbyCache();
    const fetch = vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) }));
    await expect(fetchNearby(40.0001, -70.0001, { fetch, sleep: async () => {} })).rejects.toThrow(/502/);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(readdirSync(CACHE_DIR)).not.toContain(`${cellOf(40.0001, -70.0001).key}.json`);
  });
});

describe('picks, render and the whole map', () => {
  const sched = (street, parity, status, distM, date = null) => ({ street, parity, status, distM, next: date ? { date } : null, rep: { num: 1 }, ways: [] });

  it('picks clear curbs only, nearest first, never the car\'s own, at most three', () => {
    const all = [sched('Elm Street', 'odd', 'sweep', 5), sched('Elm Street', 'even', 'clear', 5, '2026-07-20'),
      sched('Oak Street', 'odd', 'soon', 10), sched('Oak Street', 'even', 'clear', 30), sched('Ash Street', 'odd', 'clear', 20),
      sched('Ash Street', 'even', 'clear', 40)];
    const { picks, curbs } = pickCurbs(all, { carStreet: 'Elm Street', carSide: 'even' });
    expect(picks.map((c) => `${c.street} ${c.parity}`)).toEqual(['Ash Street odd', 'Oak Street even', 'Ash Street even']);
    expect(curbs.find((c) => c.own).parity).toBe('even');
    expect(pickLines(picks)[0]).toBe('1. Ash Street, odd side (~20 m): no sweeping in the next 30 days');
  });

  it('offsets to the left of the direction of travel (+) in screen terms', () => {
    // eastward in px is +x; north (left of east) is up, which is -y on screen
    expect(offsetLine([[0, 0], [10, 0]], 5)[0][1]).toBeCloseTo(-5);
  });

  it('builds a PNG with a badge per pick from injected OSM and schedules', async () => {
    const near = { streets: [{ name: 'Elm Street', geom: w1 }, { name: 'Elm Street', geom: w2 }], buildings: [], addressed: elmBuildings };
    const scheduleCurbs = vi.fn(async (curbs) => curbs.map((c) => ({ ...c, status: c.parity === 'odd' ? 'clear' : 'sweep', next: null })));
    const r = await buildMoveMap({ lat: car.lat, lng: car.lng, todayET: '2026-07-01', pastNoon: true, carStreet: 'Elm Street', carSide: 'even', title: 'T' },
      { fetchNearby: async () => near, scheduleCurbs });
    expect(scheduleCurbs.mock.calls[0][1]).toEqual({ today: '2026-07-01', from: '2026-07-02' });
    expect(r.lines).toEqual(['1. Elm Street, odd side (~10 m): no sweeping in the next 30 days']);
    expect([...r.png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(r.svg).toContain('>1</text>');
    expect(r.svg).toContain('OpenStreetMap contributors');
  });

  it('escapes street names in the SVG', () => {
    const svg = moveMapSvg({ car, streets: [{ name: 'A & <B>', geom: w1 }], buildings: [], curbs: [] });
    expect(svg).not.toContain('<B>');
    expect(() => svgToPng(svg)).not.toThrow();
  });
});

describe('the DM: map attached, or the text alone', () => {
  const out = Object.defineProperty({ sub_id: 's1', slack_user_id: 'U1', vehicle_name: 'Kittla', car_side: 'even' }, 'loc',
    { value: { lat: car.lat, lng: car.lng, street: 'Elm Street' }, enumerable: false });
  const base = { out, text: ':broom: *Move to ODD by Wed night.*', event: { date: '2026-07-03', time: '8:00 AM - 12:00 PM' }, todayET: '2026-07-01', pastNoon: true };
  const map = { png: Buffer.from('png'), lines: ['1. Oak Street, odd side (~20 m): next sweep Fri, Jul 10'] };

  it('sends the text, the picks and the PNG in one message', async () => {
    const postSlackDMWithImage = vi.fn(async () => ({ ok: true })), postSlackDM = vi.fn();
    const buildMoveMap = vi.fn(async () => map);
    const r = await sendMoveDM(base, { enabled: true, buildMoveMap, postSlackDMWithImage, postSlackDM });
    expect(r).toMatchObject({ ok: true, map: true });
    const [user, text, png] = postSlackDMWithImage.mock.calls[0];
    expect(user).toBe('U1');
    expect(text.startsWith(base.text)).toBe(true);
    expect(text).toContain('Oak Street, odd side');
    expect(png).toBe(map.png);
    expect(postSlackDM).not.toHaveBeenCalled();
    expect(buildMoveMap.mock.calls[0][0]).toMatchObject({ pastNoon: true, carStreet: 'Elm Street', carSide: 'even', title: 'Where to move Kittla' });
  });

  for (const [why, deps] of [
    ['the upload fails', { buildMoveMap: async () => map, postSlackDMWithImage: async () => ({ ok: false, error: 'missing_scope' }) }],
    ['the map throws', { buildMoveMap: async () => { throw new Error('Overpass 502'); }, postSlackDMWithImage: vi.fn() }],
    ['the map runs past its budget', { buildMoveMap: () => new Promise(() => {}), postSlackDMWithImage: vi.fn(), budgetMs: 20 }],
  ]) {
    it(`sends the text alone when ${why}`, async () => {
      const postSlackDM = vi.fn(async () => ({ ok: true }));
      const r = await sendMoveDM(base, { enabled: true, postSlackDM, ...deps });
      expect(postSlackDM).toHaveBeenCalledWith('U1', base.text);
      expect(r.ok).toBe(true);
      expect(r.map).toBe(false);
      expect(r.map_error).toBeTruthy();
    });
  }

  it('is off with SWEEPER_MOVE_MAP=0 (as in these tests) and without a location', async () => {
    const postSlackDM = vi.fn(async () => ({ ok: true })), buildMoveMap = vi.fn();
    await sendMoveDM(base, { postSlackDM, buildMoveMap });                                  // env: off
    await sendMoveDM({ ...base, out: { slack_user_id: 'U1' } }, { enabled: true, postSlackDM, buildMoveMap });
    expect(buildMoveMap).not.toHaveBeenCalled();
    expect(postSlackDM).toHaveBeenCalledTimes(2);
  });

  it('titles and an empty list read right', () => {
    expect(mapTitles('Kittla', { date: '2026-07-01', time: '8:00 AM - 12:00 PM' }, '2026-07-01').subtitle).toContain('sweeps today, 8:00 AM');
    expect(picksBlock([])).toContain('No clear curb within 200 m');
  });
});

describe('postSlackDMWithImage: Slack\'s external upload', () => {
  const ok = (body) => ({ ok: true, status: 200, json: async () => ({ ok: true, ...body }) });

  it('opens the DM, uploads, and shares the file with the text as its comment', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ channel: { id: 'D123' } }))
      .mockResolvedValueOnce(ok({ upload_url: 'https://files.slack.com/upload/v1/x', file_id: 'F9' }))
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce(ok({}));
    const r = await postSlackDMWithImage('U1', '*hi*', Buffer.from('png'), { fetcher, title: 'Where to move' });
    expect(r).toEqual({ ok: true });
    expect(fetcher.mock.calls.map((c) => c[0])).toEqual(['https://slack.com/api/conversations.open',
      'https://slack.com/api/files.getUploadURLExternal', 'https://files.slack.com/upload/v1/x', 'https://slack.com/api/files.completeUploadExternal']);
    const done = Object.fromEntries(fetcher.mock.calls[3][1].body);
    expect(done.channel_id).toBe('D123');
    expect(done.initial_comment).toBe('*hi*');
    expect(JSON.parse(done.files)).toEqual([{ id: 'F9', title: 'Where to move' }]);
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer xoxb-test');
  });

  it('reports a refused call and a network error without throwing', async () => {
    const refused = vi.fn().mockResolvedValueOnce(ok({ channel: { id: 'D1' } }))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: false, error: 'missing_scope' }) });
    expect(await postSlackDMWithImage('U1', 't', Buffer.from('p'), { fetcher: refused })).toEqual({ ok: false, error: 'files.getUploadURLExternal: missing_scope' });
    const down = vi.fn(async () => { throw new Error('ECONNRESET'); });
    expect((await postSlackDMWithImage('U1', 't', Buffer.from('p'), { fetcher: down })).ok).toBe(false);
  });
});
