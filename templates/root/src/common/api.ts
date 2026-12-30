import { EmmettError } from '@event-driven-io/emmett';
import {
  defaultErrorToProblemDetailsMapping,
  type ErrorToProblemDetailsMapping,
} from '@event-driven-io/emmett-honojs';
import { OpenAPIHono, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { BlankEnv } from 'hono/types';

// A slice's routes: registered with router.openapi(createRoute({ ... }), handler),
// so one Zod schema validates the request, types it and documents it.
export type SliceApi = (router: OpenAPIHono<BlankEnv>) => void;

// A request that does not match its route's schemas never reaches the handler:
// it is answered with 400 problem details naming every invalid field.
export const createApp = () =>
  new OpenAPIHono<BlankEnv>({
    defaultHook: (result) => {
      if (!result.success)
        throw new EmmettError({ errorCode: 400, message: z.prettifyError(result.error) });
    },
  });

// Hono reports malformed JSON (400) and a wrong Content-Type (415) as an
// HTTPException, which Emmett's default mapping would answer with 500.
export const mapError: ErrorToProblemDetailsMapping = (error) =>
  error instanceof HTTPException
    ? defaultErrorToProblemDetailsMapping(
        new EmmettError({ errorCode: error.status, message: error.message }),
      )
    : undefined;

// Schemas every slice's routes share.

export const ifMatchHeader = z.object({
  'if-match': z.string().optional().openapi({
    description:
      'The ETag of the last read (W/"<version>"); the command fails with 412 if the stream changed since',
  }),
});

export const etagHeader = z.object({ ETag: z.string() });

export const commandAccepted = z.object({
  ok: z.boolean(),
  next_expected_stream_version: z.string(),
  last_event_global_position: z.string(),
});

const problemDetails = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.int(),
    detail: z.string().optional(),
  })
  .openapi('ProblemDetails');

export const problem = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: problemDetails } },
});
