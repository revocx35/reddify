import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { WrappedResponse } from '../../../shared/api.js';
import { type AppContext, instanceFor } from '../context.js';
import { libraryScope } from '../db/repo.js';
import { requireUser } from '../http/server.js';
import { buildWrapped, yearBounds } from '../library/wrapped.js';

/** How long the whole artist-photo lookup may take before Wrapped is answered with song covers instead. */
const PHOTO_BUDGET_MS = 4000;
const PHOTOS = 5;

/**
 * Wrapped: the user's year in music, from their own listening history in Reddify (`listens`). Read-only; the only
 * Spotify call is the artist photo of the top artists (cached by the catalogue, skipped when Spotify is down).
 */
export function registerWrappedRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/wrapped', async (req): Promise<WrappedResponse> => {
    const a = requireUser(req);
    const now = new Date();
    const { year, tz } = z
      .object({
        year: z.coerce.number().int().min(2000).max(now.getUTCFullYear() + 1).default(now.getUTCFullYear()),
        // Minutes east of UTC (UTC-12 … UTC+14), i.e. -Date.getTimezoneOffset() in the browser.
        tz: z.coerce.number().int().min(-720).max(840).default(0),
      })
      .parse(req.query);
    const { from, to } = yearBounds(year, tz);
    const thisYear = new Date(Date.now() + tz * 60_000).getUTCFullYear();
    const years = [...new Set([thisYear, ...ctx.repo.listenYears(a.user.id, tz)])].sort((x, y) => y - x);
    const w = buildWrapped(year, tz, ctx.repo.listens(a.user.id, from, to), years);
    const scope = libraryScope(a.user);
    const marked = ctx.repo.markCached(w.topTracks.map((x) => x.track), scope);
    w.topTracks = w.topTracks.map((x, i) => ({ ...x, track: marked[i]! }));
    if (w.firstTrack) w.firstTrack = ctx.repo.markCached([w.firstTrack], scope)[0]!;

    // Artist photos for the top few, best effort: Wrapped must not wait on (or fail with) Spotify.
    const s = ctx.pool.get(instanceFor(ctx, a.user));
    const wanted = w.topArtists.slice(0, PHOTOS).filter((x) => /^[A-Za-z0-9]{22}$/.test(x.artist.id));
    const photos = await Promise.race([
      Promise.allSettled(wanted.map((x) => ctx.catalog.artist(s, x.artist.id, scope))),
      new Promise<null>((r) => setTimeout(() => r(null), PHOTO_BUDGET_MS).unref()),
    ]);
    if (photos) {
      photos.forEach((p, i) => {
        if (p.status === 'fulfilled' && p.value.artist.image) wanted[i]!.image = p.value.artist.image;
      });
    }
    return w;
  });
}
