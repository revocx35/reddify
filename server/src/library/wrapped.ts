import type { ArtistRef, Track, WrappedPersonality, WrappedResponse } from '../../../shared/api.js';

const DAY = 86_400_000;

/** Start and end (exclusive, epoch ms) of a calendar year in a time zone `tzMinutes` east of UTC. */
export function yearBounds(year: number, tzMinutes: number): { from: number; to: number } {
  const off = tzMinutes * 60_000;
  return { from: Date.UTC(year, 0, 1) - off, to: Date.UTC(year + 1, 0, 1) - off };
}

const PERSONALITIES: Record<WrappedPersonality['id'], Omit<WrappedPersonality, 'id'>> = {
  loyalist: { name: 'The Loyalist', description: 'One artist had your heart this year, and you kept coming back.' },
  repeater: { name: 'The Replayer', description: 'When you find a song you love, you play it until you know every second of it.' },
  'night-owl': { name: 'The Night Owl', description: 'Your music comes alive after dark: a big part of your listening happened late at night.' },
  'early-bird': { name: 'The Early Bird', description: 'You start the day with music: much of your listening happened in the morning.' },
  explorer: { name: 'The Explorer', description: 'Always something new: you rarely played the same song twice.' },
  'all-rounder': { name: 'The All-Rounder', description: 'A bit of everything, at every hour: your year had no single obsession.' },
};

function personality(p: { plays: number; songs: number; topArtistPlays: number; topTrackPlays: number; hours: number[] }): WrappedPersonality {
  const pick = (id: WrappedPersonality['id']): WrappedPersonality => ({ id, ...PERSONALITIES[id] });
  if (p.plays < 20) return pick('all-rounder');
  const share = (hs: number[]) => hs.reduce((n, h) => n + p.hours[h]!, 0) / p.plays;
  if (p.topArtistPlays / p.plays >= 0.3) return pick('loyalist');
  if (p.topTrackPlays / p.plays >= 0.1) return pick('repeater');
  if (share([22, 23, 0, 1, 2, 3, 4]) >= 0.3) return pick('night-owl');
  if (share([5, 6, 7, 8, 9]) >= 0.3) return pick('early-bird');
  if (p.songs / p.plays >= 0.8) return pick('explorer');
  return pick('all-rounder');
}

const isoDay = (localMs: number) => new Date(localMs).toISOString().slice(0, 10);

/**
 * Builds a year in music from the user's listens (oldest first). Listening time comes from the songs' lengths (a play
 * is reported after 30 s, like a Spotify stream). Artists are counted by the song's first (main) artist.
 */
export function buildWrapped(
  year: number,
  tzMinutes: number,
  listens: { track: Track; playedAt: number }[],
  years: number[],
  opts: { topTracks?: number; topArtists?: number; topAlbums?: number } = {},
): WrappedResponse {
  const off = tzMinutes * 60_000;
  const months = new Array<number>(12).fill(0);
  const hours = new Array<number>(24).fill(0);
  const tracks = new Map<string, { track: Track; plays: number; last: number }>();
  const artists = new Map<string, { artist: ArtistRef; plays: number; ms: number; best: Map<string, number>; cover: Map<string, string | null> }>();
  const albums = new Map<string, { album: { id: string; name: string }; artist: string; plays: number; cover: string | null; trackId: string }>();
  const days = new Map<string, number>();
  let ms = 0;

  for (const { track: t, playedAt } of listens) {
    const local = new Date(playedAt + off);
    const len = Math.max(0, t.durationMs);
    ms += len;
    months[local.getUTCMonth()]! += len;
    hours[local.getUTCHours()]! += 1;
    const day = isoDay(playedAt + off);
    days.set(day, (days.get(day) ?? 0) + len);

    const tr = tracks.get(t.id) ?? { track: t, plays: 0, last: 0 };
    tr.plays += 1;
    tr.last = playedAt;
    tracks.set(t.id, tr);

    const main = t.artists[0];
    if (main) {
      const key = main.id || main.name;
      const a = artists.get(key) ?? { artist: main, plays: 0, ms: 0, best: new Map(), cover: new Map() };
      a.plays += 1;
      a.ms += len;
      a.best.set(t.id, (a.best.get(t.id) ?? 0) + 1);
      a.cover.set(t.id, t.cover);
      artists.set(key, a);
    }
    if (t.album) {
      const al = albums.get(t.album.id) ?? { album: t.album, artist: main?.name ?? '', plays: 0, cover: t.cover, trackId: t.id };
      al.plays += 1;
      if (!al.cover && t.cover) (al.cover = t.cover), (al.trackId = t.id);
      albums.set(t.album.id, al);
    }
  }

  // Ties: more plays first, then the one played most recently (stable and deterministic).
  const topTracks = [...tracks.values()].sort((a, b) => b.plays - a.plays || b.last - a.last).slice(0, opts.topTracks ?? 100);
  const topArtists = [...artists.values()]
    .sort((a, b) => b.plays - a.plays || b.ms - a.ms || a.artist.name.localeCompare(b.artist.name))
    .slice(0, opts.topArtists ?? 10)
    .map((a) => {
      const best = [...a.best.entries()].sort((x, y) => y[1] - x[1])[0]![0];
      return { artist: a.artist, plays: a.plays, minutes: Math.round(a.ms / 60_000), image: a.cover.get(best) ?? null, trackId: best };
    });
  const topAlbums = [...albums.values()]
    .sort((a, b) => b.plays - a.plays || a.album.name.localeCompare(b.album.name))
    .slice(0, opts.topAlbums ?? 5)
    .map((a) => ({ album: a.album, artist: a.artist, cover: a.cover, trackId: a.trackId, plays: a.plays }));

  let topDay: WrappedResponse['topDay'] = null;
  for (const [date, dms] of days) if (!topDay || dms > topDay.minutes) topDay = { date, minutes: dms };
  if (topDay) topDay = { date: topDay.date, minutes: Math.round(topDay.minutes / 60_000) };

  let longestStreak = 0;
  let run = 0;
  let prev = -Infinity;
  for (const d of [...days.keys()].sort()) {
    const n = Date.parse(`${d}T00:00:00Z`);
    run = n - prev === DAY ? run + 1 : 1;
    prev = n;
    longestStreak = Math.max(longestStreak, run);
  }

  const plays = listens.length;
  return {
    year,
    years,
    minutes: Math.round(ms / 60_000),
    plays,
    songs: tracks.size,
    artists: artists.size,
    topTracks: topTracks.map((x) => ({ track: x.track, plays: x.plays })),
    topArtists,
    topAlbums,
    months: months.map((m) => Math.round(m / 60_000)),
    hours,
    topDay,
    longestStreak,
    firstTrack: listens[0]?.track ?? null,
    personality: personality({
      plays,
      songs: tracks.size,
      topArtistPlays: topArtists[0]?.plays ?? 0,
      topTrackPlays: topTracks[0]?.plays ?? 0,
      hours,
    }),
  };
}
