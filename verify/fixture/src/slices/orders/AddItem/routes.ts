import { assertNotEmptyString } from '@event-driven-io/emmett';
import {
  getETagValueFromIfMatch,
  HttpResponse,
  toWeakETag,
  type WebApiSetup,
} from '@event-driven-io/emmett-honojs';
import { handleAddItem, type AddItemCommand } from './AddItemCommand';

export const api = (): WebApiSetup => (router) => {
  /**
   * @openapi
   * /api/additem/{id}:
   *   post:
   *     tags: [Orders]
   *     summary: AddItem
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *       - in: header
   *         name: If-Match
   *         required: false
   *         schema:
   *           type: string
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [itemId]
   *             properties:
   *               itemId:
   *                 type: string
   *     responses:
   *       '201':
   *         description: Accepted
   *       '409':
   *         description: A rule rejected the command
   *       '412':
   *         description: The stream changed since the If-Match version
   */
  router.post('/api/additem/:id', async (context) => {
    const id = assertNotEmptyString(context.req.param('id'));
    const body = await context.req.json<{ itemId: string }>();
    const correlationId = context.req.header('correlation_id') ?? id;

    const command: AddItemCommand = {
      type: 'AddItem',
      data: { orderId: id, itemId: body.itemId },
      metadata: { correlation_id: correlationId, causation_id: id },
    };

    const expectedStreamVersion = context.req.header('If-Match')
      ? BigInt(getETagValueFromIfMatch(context))
      : undefined;

    const { nextExpectedStreamVersion, lastEventGlobalPosition } = await handleAddItem(
      id,
      command,
      expectedStreamVersion,
    );

    return HttpResponse({
      context,
      statusCode: 201,
      eTag: toWeakETag(nextExpectedStreamVersion),
      body: {
        ok: true,
        next_expected_stream_version: nextExpectedStreamVersion.toString(),
        last_event_global_position: lastEventGlobalPosition.toString(),
      },
    });
  });
};
