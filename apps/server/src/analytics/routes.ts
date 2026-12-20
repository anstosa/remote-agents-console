import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { analyticsResultMetrics, opaqueId, type AnalyticsFilter } from './events.js';
import { AnalyticsJournal } from './journal.js';
import { utcDay, dayMs, AnalyticsQueryCapacity } from './query.js';

const querySchema = z
  .object({
    from: z.string().optional(),
    to: z.string().optional(),
    group: z.enum(['global', 'worktree', 'agent']).default('global'),
    worktree: opaqueId.optional(),
    agent: opaqueId.optional(),
    kind: z.enum(['codex', 'omx', 'claude', 'pi', 'opencode', 'unknown']).optional(),
    tool: z.enum(['shell', 'file-change', 'mcp', 'search', 'agent', 'other']).optional(),
    sort: z.enum(analyticsResultMetrics).optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    cursor: z.string().max(512).optional(),
    offset: z.coerce.number().int().min(0).max(0).optional()
  })
  .strict();

// parse a full utc calendar date without accepting normalized invalid dates
function parseDay(value: string | undefined, fallback: number): number {
  // use explicit utc presets when no date was supplied
  if (value === undefined) return fallback;
  const at = Date.parse(`${value}T00:00:00.000Z`);
  // reject accidental rollover and ambiguous local dates
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || !Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== value)
    throw new Error('invalid analytics date');
  return at;
}

// install authenticated bounded reads without exposing raw store files
export function registerAnalyticsRoutes(
  app: FastifyInstance,
  journal: AnalyticsJournal,
  authorize: (request: FastifyRequest) => unknown
): void {
  // bind cursor offsets to both exact query and immutable frontier
  const cursor = (filter: AnalyticsFilter, offset: number, details: boolean): string => {
    const payload = JSON.stringify([offset, journal.generation, { ...filter, offset: undefined }]);
    const encoded = Buffer.from(payload).toString('base64url');
    return Buffer.from(
      JSON.stringify([offset, journal.generation, journal.project('cursor', details ? 'details' : 'summary', encoded)])
    ).toString('base64url');
  };
  // validate both families with the same window and scope contract
  for (const details of [false, true]) {
    app.get(
      `/api/analytics/${details ? 'details' : 'summary'}`,
      { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
      async (request, reply) => {
        authorize(request);
        reply.header('Cache-Control', 'no-store');
        const parsed = querySchema.safeParse(request.query);
        // malformed query input never broadens to a global default
        if (!parsed.success) return reply.code(400).send({ error: 'invalid analytics query' });
        try {
          // validate the asynchronous fence before binding any cursor frontier
          await journal.canRead();
          const now = Date.now();
          const query = parsed.data;
          const from = parseDay(query.from, utcDay(now) - 6 * dayMs);
          const to = parseDay(query.to, utcDay(now) + dayMs);
          // keep retention windows explicit and bounded
          if (from >= to || from < utcDay(now) - 364 * dayMs || to > utcDay(now) + dayMs || to - from > 365 * dayMs)
            return reply.code(400).send({ error: 'invalid analytics window' });
          const filter: AnalyticsFilter = {
            from,
            to,
            group: query.group,
            ...(query.worktree ? { worktree: query.worktree } : {}),
            ...(query.agent ? { agent: query.agent } : {}),
            ...(query.kind ? { kind: query.kind } : {}),
            ...(query.tool ? { tool: query.tool } : {}),
            ...(query.sort ? { sort: query.sort } : {}),
            ...(query.direction ? { direction: query.direction } : {})
          };
          // bind every subsequent page to the requested immutable selection
          if (query.cursor !== undefined) {
            const decoded = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')) as unknown;
            // cursor content is untrusted even behind browser authentication
            if (
              !Array.isArray(decoded) ||
              decoded.length !== 3 ||
              !Number.isSafeInteger(decoded[0]) ||
              decoded[0] < 0 ||
              decoded[0] > 150_000 ||
              decoded[1] !== journal.generation ||
              query.cursor !== cursor(filter, decoded[0], details)
            )
              return reply.code(400).send({ error: 'analytics page expired; refresh the first page' });
            filter.offset = decoded[0];
          }
          const page = details ? journal.details(filter) : journal.summary(filter);
          // keep the continuation frontier private to the response builder
          const { nextOffset, ...response } = page;
          // provide opaque query-bound paging without raw source identity
          if (nextOffset !== undefined) response.nextCursor = cursor(filter, nextOffset, details);
          // bound browser buffering independently of retained store size
          if (Buffer.byteLength(JSON.stringify(response)) > 512 * 1024)
            return reply.code(503).send({ error: 'analytics response capacity exceeded' });
          return response;
        } catch (error) {
          // report bounded overload separately from malformed selection
          if (error instanceof AnalyticsQueryCapacity)
            return reply.code(503).send({ error: 'analytics query capacity exceeded' });
          return reply.code(400).send({ error: 'invalid analytics query' });
        }
      }
    );
  }
}
