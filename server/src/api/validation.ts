import { z } from 'zod';
import { JOB_STATUSES, PRIORITIES } from '../domain/types.js';

/** Request schemas. Handlers parse with these; zod errors become 400s in errorHandler. */

/** Timestamps: ISO-8601 string or epoch milliseconds (what the API returns). */
const isoDate = z.union([
  z
    .string()
    .datetime({ offset: true, message: 'must be an ISO-8601 date-time, e.g. 2026-01-01T12:00:00Z' })
    .transform((s) => Date.parse(s)),
  z.number().int().positive(),
]);

export const createJobBody = z.object({
  reference: z
    .string()
    .trim()
    .min(3)
    .max(40)
    .regex(/^[A-Za-z0-9._-]+$/, 'letters, digits, ".", "_" or "-" only'),
  pickupZone: z.string().trim().min(1),
  deliveryZone: z.string().trim().min(1),
  load: z.number().int().min(1).max(20),
  priority: z.enum(PRIORITIES).default('NORMAL'),
  deadlineAt: isoDate.nullish().transform((v) => v ?? null),
  notes: z.string().trim().max(500).nullish(),
});

const statusList = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.enum(JOB_STATUSES)));

export const listJobsQuery = z.object({
  status: statusList.optional(),
  zone: z.string().trim().min(1).optional(),
  q: z.string().trim().min(1).max(60).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const expectedVersion = z.object({ expectedVersion: z.number().int().positive().optional() });

export const assignBody = expectedVersion.extend({
  riderId: z.string().trim().min(1),
  overrideReason: z.string().trim().max(300).nullish(),
});

export const rejectBody = z.object({ reason: z.string().trim().max(300).optional() });

export const cancelBody = expectedVersion.extend({ reason: z.string().trim().min(3).max(300) });

export const availabilityBody = z.object({ available: z.boolean() });

export const advanceClockBody = z.object({ minutes: z.number().int().min(1).max(7 * 24 * 60) });
