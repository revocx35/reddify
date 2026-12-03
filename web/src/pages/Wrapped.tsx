import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { WrappedResponse } from '../../../shared/api';
import { api } from '../api/client';
import { Icon } from '../components/Icon';
import { toast } from '../components/toast';
import { ErrorBox, Img, Loading, TrackList, fmtNumber, useLoad } from '../components/ui';
import { player } from '../player/player';
import { myPlaylists } from '../player/playlists';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Minutes east of UTC, as the server wants it. */
const tz = () => -new Date().getTimezoneOffset();

function fmtDay(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function hourLabel(h: number): string {
  return new Date(Date.UTC(2000, 0, 1, h)).toLocaleTimeString(undefined, { hour: 'numeric', timeZone: 'UTC' });
}

function peakHour(hours: number[]): number {
  return hours.reduce((best, n, h) => (n > hours[best]! ? h : best), 0);
}

/* ----------------------------------------------------------------------- stories */

interface Slide {
  key: string;
  tone: 1 | 2 | 3 | 4;
  body: React.ReactNode;
}

function slidesFor(w: WrappedResponse): Slide[] {
  const top = w.topArtists[0];
  const song = w.topTracks[0];
  const s: Slide[] = [
    {
      key: 'intro',
      tone: 1,
      body: (
        <>
          <p className="ws-kicker">Reddify Wrapped</p>
          <h2 className="ws-huge">{w.year}</h2>
          <p className="ws-lead">Your year in music, from everything you played here.</p>
        </>
      ),
    },
    {
      key: 'minutes',
      tone: 2,
      body: (
        <>
          <p className="ws-kicker">You listened for</p>
          <h2 className="ws-huge">{fmtNumber(w.minutes)}</h2>
          <p className="ws-lead">minutes. That's {fmtNumber(w.plays)} plays of {fmtNumber(w.songs)} different songs.</p>
          {w.topDay ? <p className="ws-small">Your biggest day was {fmtDay(w.topDay.date)}: {fmtNumber(w.topDay.minutes)} minutes.</p> : null}
        </>
      ),
    },
  ];
  if (song) {
    s.push({
      key: 'song',
      tone: 3,
      body: (
        <>
          <p className="ws-kicker">Your top song</p>
          <Img src={song.track.cover} trackId={song.track.id} alt="" className="ws-cover" />
          <h2 className="ws-title">{song.track.name}</h2>
          <p className="ws-lead">
            {song.track.artists.map((a) => a.name).join(', ')} · played {song.plays} {song.plays === 1 ? 'time' : 'times'}
          </p>
        </>
      ),
    });
  }
  if (w.topTracks.length > 1) {
    s.push({
      key: 'songs',
      tone: 4,
      body: (
        <>
          <p className="ws-kicker">Your top songs</p>
          <ol className="ws-list">
            {w.topTracks.slice(0, 5).map((x, i) => (
              <li key={x.track.id}>
                <span className="ws-n">{i + 1}</span>
                <Img src={x.track.cover} trackId={x.track.id} alt="" className="ws-thumb" />
                <span className="ws-li-text">
                  <span className="ws-li-name">{x.track.name}</span>
                  <span className="ws-li-sub">{x.track.artists.map((a) => a.name).join(', ')}</span>
                </span>
              </li>
            ))}
          </ol>
        </>
      ),
    });
  }
  if (top) {
    s.push({
      key: 'artist',
      tone: 1,
      body: (
        <>
          <p className="ws-kicker">Your top artist</p>
          <Img src={top.image} trackId={top.trackId} alt="" round className="ws-cover" />
          <h2 className="ws-title">{top.artist.name}</h2>
          <p className="ws-lead">
            {fmtNumber(top.minutes)} minutes · {top.plays} plays
          </p>
        </>
      ),
    });
  }
  if (w.topArtists.length > 1) {
    s.push({
      key: 'artists',
      tone: 2,
      body: (
        <>
          <p className="ws-kicker">Your top artists</p>
          <ol className="ws-list">
            {w.topArtists.slice(0, 5).map((x, i) => (
              <li key={x.artist.id || x.artist.name}>
                <span className="ws-n">{i + 1}</span>
                <Img src={x.image} trackId={x.trackId} alt="" round className="ws-thumb" />
                <span className="ws-li-text">
                  <span className="ws-li-name">{x.artist.name}</span>
                  <span className="ws-li-sub">{fmtNumber(x.minutes)} minutes</span>
                </span>
              </li>
            ))}
          </ol>
        </>
      ),
    });
  }
  s.push({
    key: 'personality',
    tone: 3,
    body: (
      <>
        <p className="ws-kicker">Your listening personality</p>
        <Icon name="sparkle" size={56} className="ws-spark" />
        <h2 className="ws-title">{w.personality.name}</h2>
        <p className="ws-lead">{w.personality.description}</p>
        <p className="ws-small">
          You listened most around {hourLabel(peakHour(w.hours))}
          {w.longestStreak > 1 ? `, and played music ${w.longestStreak} days in a row.` : '.'}
        </p>
      </>
    ),
  });
  s.push({
    key: 'summary',
    tone: 4,
    body: <SummaryCard w={w} />,
  });
  return s;
}

function SummaryCard({ w }: { w: WrappedResponse }) {
  return (
    <div className="ws-summary">
      <p className="ws-kicker">{w.year} Wrapped</p>
      <div className="ws-sum-cols">
        <div>
          <h3>Top artists</h3>
          <ol>
            {w.topArtists.slice(0, 5).map((x) => (
              <li key={x.artist.id || x.artist.name}>{x.artist.name}</li>
            ))}
          </ol>
        </div>
        <div>
          <h3>Top songs</h3>
          <ol>
            {w.topTracks.slice(0, 5).map((x) => (
              <li key={x.track.id}>{x.track.name}</li>
            ))}
          </ol>
        </div>
      </div>
      <div className="ws-sum-cols">
        <div>
          <h3>Minutes listened</h3>
          <p className="ws-sum-big">{fmtNumber(w.minutes)}</p>
        </div>
        <div>
          <h3>Personality</h3>
          <p className="ws-sum-big small">{w.personality.name}</p>
        </div>
      </div>
    </div>
  );
}

const SLIDE_MS = 7000;

function Stories({ w, onClose }: { w: WrappedResponse; onClose: () => void }) {
  const slides = slidesFor(w);
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const last = slides.length - 1;
  const go = useCallback((n: number) => {
    setI(Math.max(0, Math.min(last, n)));
    setElapsed(0);
  }, [last]);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') go(i + 1);
      else if (e.key === 'ArrowLeft') go(i - 1);
      else if (e.key === ' ') (e.preventDefault(), setPaused((p) => !p));
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [i, go, onClose]);

  useEffect(() => {
    if (paused || i === last) return;
    const t = window.setInterval(() => {
      setElapsed((e) => {
        if (e + 100 >= SLIDE_MS) {
          setI((x) => Math.min(last, x + 1));
          return 0;
        }
        return e + 100;
      });
    }, 100);
    return () => window.clearInterval(t);
  }, [paused, i, last]);

  const slide = slides[i]!;
  return (
    <div className={`wrapped-stories tone-${slide.tone}`} role="dialog" aria-modal="true" aria-label={`${w.year} Wrapped`}>
      <div className="ws-bars" aria-hidden="true">
        {slides.map((x, n) => (
          <span key={x.key} className="ws-bar">
            <span className="ws-fill" style={{ '--pct': `${n < i ? 100 : n > i ? 0 : i === last ? 100 : (elapsed / SLIDE_MS) * 100}%` } as React.CSSProperties} />
          </span>
        ))}
      </div>
      <div className="ws-top">
        <button className="icon-btn" aria-label={paused ? 'Resume' : 'Pause'} onClick={() => setPaused((p) => !p)}>
          <Icon name={paused ? 'play' : 'pause'} size={22} />
        </button>
        <button ref={closeRef} className="icon-btn" aria-label="Close" onClick={onClose}>
          <Icon name="close" size={26} />
        </button>
      </div>
      <button className="ws-tap prev" aria-label="Previous" onClick={() => go(i - 1)} />
      <button className="ws-tap next" aria-label="Next" onClick={() => (i === last ? onClose() : go(i + 1))} />
      <div className="ws-slide" key={slide.key} aria-live="polite">
        {slide.body}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- page */

export function WrappedPage() {
  const [params, setParams] = useSearchParams();
  const year = Number(params.get('year')) || new Date().getFullYear();
  const { data: w, error, reload } = useLoad(() => api.wrapped(year, tz()), [year]);
  const [story, setStory] = useState(false);
  const [saving, setSaving] = useState(false);
  const navigate = useNavigate();
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!w) return <Loading />;

  const save = async () => {
    setSaving(true);
    try {
      const r = await api.createPlaylist({
        name: `Your Top Songs ${w.year}`,
        description: `Your most played songs of ${w.year} in Reddify.`,
        tracks: w.topTracks.map((x) => x.track.id),
      });
      await myPlaylists.refresh();
      toast(`Saved ${r.playlist.name}`);
      navigate(`/my/${r.playlist.id}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the playlist.');
    } finally {
      setSaving(false);
    }
  };

  const maxMonth = Math.max(1, ...w.months);
  const maxHour = Math.max(1, ...w.hours);
  const tracks = w.topTracks.map((x) => x.track);
  return (
    <div className="page wrapped">
      <section className="wrapped-hero">
        <div className="wh-text">
          <span className="ph-kind">Your year in music</span>
          <h1 className="wh-title">{w.year} Wrapped</h1>
          {w.plays ? (
            <p className="wh-lead">
              <strong>{fmtNumber(w.minutes)}</strong> minutes · {fmtNumber(w.plays)} plays · {fmtNumber(w.songs)} songs · {fmtNumber(w.artists)} artists
            </p>
          ) : (
            <p className="wh-lead">Nothing played in {w.year} yet. Songs count once they play for 30 seconds.</p>
          )}
          {w.years.length > 1 ? (
            <div className="chips" role="tablist" aria-label="Year">
              {w.years.map((y) => (
                <button key={y} role="tab" aria-selected={y === w.year} className={`chip ${y === w.year ? 'on' : ''}`} onClick={() => setParams(y === new Date().getFullYear() ? {} : { year: String(y) })}>
                  {y}
                </button>
              ))}
            </div>
          ) : null}
          {w.plays ? (
            <div className="wh-actions">
              <button className="btn btn-accent" onClick={() => setStory(true)}>
                <Icon name="sparkle" size={18} /> Play your story
              </button>
              <button className="btn btn-outline" onClick={() => player.playList(tracks, 0, { kind: 'library', id: `wrapped-${w.year}`, name: `Top songs ${w.year}` })}>
                <Icon name="play" size={18} /> Play top songs
              </button>
              <button className="btn btn-outline" disabled={saving} onClick={() => void save()}>
                <Icon name="playlistAdd" size={18} /> Save as playlist
              </button>
            </div>
          ) : null}
        </div>
      </section>

      {w.plays ? (
        <>
          <div className="wrapped-stats">
            <div className="wstat">
              <span className="wstat-n">{fmtNumber(w.minutes)}</span>
              <span className="wstat-l">minutes</span>
            </div>
            <div className="wstat">
              <span className="wstat-n">{fmtNumber(w.songs)}</span>
              <span className="wstat-l">songs</span>
            </div>
            <div className="wstat">
              <span className="wstat-n">{fmtNumber(w.artists)}</span>
              <span className="wstat-l">artists</span>
            </div>
            <div className="wstat">
              <span className="wstat-n">{w.longestStreak}</span>
              <span className="wstat-l">{w.longestStreak === 1 ? 'day streak' : 'days in a row'}</span>
            </div>
          </div>

          <div className="wrapped-personality">
            <Icon name="sparkle" size={36} />
            <div>
              <span className="ph-kind">Listening personality</span>
              <h2>{w.personality.name}</h2>
              <p>{w.personality.description}</p>
            </div>
          </div>

          <h2 className="section-title">Top artists</h2>
          <div className="wrapped-artists">
            {w.topArtists.map((x, i) => (
              <Link key={x.artist.id || x.artist.name} to={x.artist.id ? `/artist/${x.artist.id}` : '#'} className="card wa">
                <div className="card-art">
                  <Img src={x.image} trackId={x.trackId} alt={x.artist.name} round />
                  <span className="wa-rank">{i + 1}</span>
                </div>
                <div className="card-title">{x.artist.name}</div>
                <div className="card-sub">{fmtNumber(x.minutes)} min</div>
              </Link>
            ))}
          </div>

          <h2 className="section-title">Top songs</h2>
          <TrackList tracks={tracks.slice(0, 20)} context={{ kind: 'library', id: `wrapped-${w.year}`, name: `Top songs ${w.year}` }} numbered />

          {w.topAlbums.length ? (
            <>
              <h2 className="section-title">Top albums</h2>
              <div className="wrapped-artists">
                {w.topAlbums.map((x) => (
                  <Link key={x.album.id} to={`/album/${x.album.id}`} className="card">
                    <div className="card-art">
                      <Img src={x.cover} trackId={x.trackId} alt={x.album.name} />
                    </div>
                    <div className="card-title">{x.album.name}</div>
                    <div className="card-sub">
                      {x.artist} · {x.plays} plays
                    </div>
                  </Link>
                ))}
              </div>
            </>
          ) : null}

          <div className="wrapped-charts">
            <section>
              <h2 className="section-title">Minutes by month</h2>
              <div className="wchart months" role="img" aria-label="Minutes listened per month">
                {w.months.map((m, i) => (
                  <div key={i} className="wcol" title={`${MONTHS[i]}: ${fmtNumber(m)} min`}>
                    <span className="wbar" style={{ '--pct': `${(m / maxMonth) * 100}%` } as React.CSSProperties} />
                    <span className="wlab">{MONTHS[i]![0]}</span>
                  </div>
                ))}
              </div>
            </section>
            <section>
              <h2 className="section-title">When you listen</h2>
              <div className="wchart hours" role="img" aria-label={`Plays per hour of the day; most around ${hourLabel(peakHour(w.hours))}`}>
                {w.hours.map((n, h) => (
                  <div key={h} className="wcol" title={`${hourLabel(h)}: ${n} plays`}>
                    <span className="wbar" style={{ '--pct': `${(n / maxHour) * 100}%` } as React.CSSProperties} />
                    <span className="wlab">{h % 6 === 0 ? h : ''}</span>
                  </div>
                ))}
              </div>
            </section>
          </div>
          {w.topDay || w.firstTrack ? (
            <p className="muted wrapped-foot">
              {w.firstTrack ? `Your first song of ${w.year}: ${w.firstTrack.name} by ${w.firstTrack.artists.map((a) => a.name).join(', ')}. ` : ''}
              {w.topDay ? `Biggest day: ${fmtDay(w.topDay.date)} (${fmtNumber(w.topDay.minutes)} minutes).` : ''}
            </p>
          ) : null}
          <p className="muted wrapped-foot">Built from what you played in Reddify (a song counts after 30 seconds). Your Spotify account is not read or changed.</p>
        </>
      ) : null}
      {story ? <Stories w={w} onClose={() => setStory(false)} /> : null}
    </div>
  );
}
