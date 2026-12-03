import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Track, WrappedResponse } from '../../../shared/api.js';
import { buildWrapped, yearBounds } from '../library/wrapped.js';
import { makeApp, setupAdmin, type TestApp } from '../testutil/ctx.js';

let t: TestApp;
afterEach(async () => {
  vi.useRealTimers();
  await t?.app.close();
});

const id = (c: string) => c.repeat(22);
function song(c: string, artist: string, album: string | null, min: number): Track {
  return {
    id: id(c),
    name: `Song ${c}`,
    artists: [{ id: artist.padEnd(22, '0'), name: artist }],
    album: album ? { id: album.repeat(22).slice(0, 22), name: `Album ${album}` } : null,
    cover: `https://i.scdn.co/image/${c}`,
    durationMs: min * 60_000,
    explicit: false,
    playable: true,
  };
}
const at = (iso: string) => Date.parse(iso);

describe('buildWrapped', () => {
  const A = song('a', 'alice', 'x', 3);
  const B = song('b', 'alice', 'x', 4);
  const C = song('c', 'carol', 'y', 5);
  const listens = [
    { track: A, playedAt: at('2026-01-01T08:00:00Z') },
    { track: A, playedAt: at('2026-01-02T23:30:00Z') },
    { track: B, playedAt: at('2026-01-03T12:00:00Z') },
    { track: C, playedAt: at('2026-03-10T12:00:00Z') },
    { track: A, playedAt: at('2026-03-10T13:00:00Z') },
  ];

  it('counts plays, minutes, tops, months, the top day and the streak', () => {
    const w = buildWrapped(2026, 0, listens, [2026]);
    expect(w.plays).toBe(5);
    expect(w.minutes).toBe(3 + 3 + 4 + 5 + 3);
    expect(w.songs).toBe(3);
    expect(w.artists).toBe(2);
    expect(w.topTracks.map((x) => [x.track.id, x.plays])).toEqual([
      [A.id, 3],
      [C.id, 1],
      [B.id, 1],
    ]);
    expect(w.topArtists.map((x) => [x.artist.name, x.plays, x.minutes, x.trackId])).toEqual([
      ['alice', 4, 13, A.id],
      ['carol', 1, 5, C.id],
    ]);
    expect(w.topAlbums.map((x) => [x.album.name, x.plays])).toEqual([
      ['Album x', 4],
      ['Album y', 1],
    ]);
    expect(w.months.slice(0, 4)).toEqual([10, 0, 8, 0]);
    expect(w.topDay).toEqual({ date: '2026-03-10', minutes: 8 });
    expect(w.longestStreak).toBe(3);
    expect(w.firstTrack?.id).toBe(A.id);
    expect(w.hours[23]).toBe(1);
    expect(w.hours[12]).toBe(2);
  });

  it('uses the time zone for hours, days and the year bounds', () => {
    // 23:30 UTC on Jan 2 is 02:30 on Jan 3 at UTC+3.
    const w = buildWrapped(2026, 180, listens, [2026]);
    expect(w.hours[2]).toBe(1);
    expect(w.hours[23]).toBe(0);
    expect(yearBounds(2026, 180)).toEqual({ from: at('2025-12-31T21:00:00Z'), to: at('2026-12-31T21:00:00Z') });
  });

  it('names a listening personality', () => {
    const many = (track: Track, n: number, hour: number) =>
      Array.from({ length: n }, (_, i) => ({ track, playedAt: at(`2026-02-${String(1 + (i % 28)).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00Z`) }));
    expect(buildWrapped(2026, 0, listens, []).personality.id).toBe('all-rounder'); // too few plays to tell
    expect(buildWrapped(2026, 0, many(A, 30, 12), []).personality.id).toBe('loyalist');
    const explorers = Array.from({ length: 30 }, (_, i) => ({ track: { ...song('z', `artist${i}`, null, 3), id: `Z${String(i).padStart(21, '0')}` }, playedAt: at('2026-05-05T12:00:00Z') }));
    expect(buildWrapped(2026, 0, explorers, []).personality.id).toBe('explorer');
    const owls = Array.from({ length: 30 }, (_, i) => ({ track: { ...song('n', `artist${i % 10}`, null, 3), id: `N${String(i % 15).padStart(21, '0')}` }, playedAt: at('2026-05-05T23:00:00Z') }));
    expect(buildWrapped(2026, 0, owls, []).personality.id).toBe('night-owl');
  });

  it('is empty, not broken, without listens', () => {
    const w = buildWrapped(2026, 0, [], [2026]);
    expect(w).toMatchObject({ plays: 0, minutes: 0, topTracks: [], topArtists: [], topDay: null, longestStreak: 0, firstTrack: null });
  });
});

describe('GET /api/wrapped', () => {
  it("reports the user's own year from the full history, not just the last 500 plays", async () => {
    t = await makeApp();
    const s = await setupAdmin(t);
    const h = { cookie: s.cookie, 'x-csrf-token': s.csrf };
    const A = song('a', 'alice', 'x', 3);
    const B = song('b', 'bob', null, 2);
    t.ctx.repo.upsertTracks([A, B]);
    const uid = t.ctx.repo.userByName('admin')!.id;

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at('2025-06-01T10:00:00Z'));
    t.ctx.repo.recordPlay(uid, B.id);
    for (let i = 0; i < 520; i++) {
      vi.setSystemTime(at('2026-03-01T10:00:00Z') + i * 60_000);
      t.ctx.repo.recordPlay(uid, A.id);
    }
    // A client that reports the same song twice within 30 s counted it once.
    t.ctx.repo.recordPlay(uid, A.id);
    vi.useRealTimers();

    const r = await t.app.inject({ method: 'GET', url: '/api/wrapped?year=2026&tz=180', headers: h });
    expect(r.statusCode).toBe(200);
    const w = r.json() as WrappedResponse;
    expect(w.plays).toBe(520);
    expect(w.topTracks[0]).toMatchObject({ plays: 520, track: { id: A.id } });
    expect(w.years).toEqual(expect.arrayContaining([2026, 2025]));
    expect(w.personality.id).toBe('loyalist');
    // "Recently played" still keeps only the last 500.
    expect(t.ctx.repo.db.prepare('SELECT COUNT(*) AS n FROM plays').get()).toEqual({ n: 500 });

    const last = await t.app.inject({ method: 'GET', url: '/api/wrapped?year=2025', headers: h });
    expect((last.json() as WrappedResponse).topTracks.map((x) => x.track.id)).toEqual([B.id]);
  });

  it("never shows another user's listening, validates the query and needs a session", async () => {
    t = await makeApp();
    const s = await setupAdmin(t);
    const h = { cookie: s.cookie };
    const A = song('a', 'alice', null, 3);
    t.ctx.repo.upsertTracks([A]);
    const other = t.ctx.repo.createUser({ username: 'eve', displayName: 'eve', role: 'user' }).id;
    t.ctx.repo.recordPlay(other, A.id);
    const w = (await t.app.inject({ method: 'GET', url: '/api/wrapped', headers: h })).json() as WrappedResponse;
    expect(w.plays).toBe(0);
    expect(w.years).toEqual([new Date().getUTCFullYear()]);
    for (const q of ['year=1999', 'year=abc', 'tz=900', 'tz=-721', `year=${new Date().getUTCFullYear() + 2}`]) {
      expect((await t.app.inject({ method: 'GET', url: `/api/wrapped?${q}`, headers: h })).statusCode).toBe(400);
    }
    expect((await t.app.inject({ method: 'GET', url: '/api/wrapped' })).statusCode).toBe(401);
  });
});
