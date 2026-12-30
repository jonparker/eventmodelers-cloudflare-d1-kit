import { NotFoundError } from '@event-driven-io/emmett';
import { OK, type WebApiSetup } from '@event-driven-io/emmett-honojs';
import { pongoDb } from '../../../common/pongo';
import { orderSummaryCollection, type OrderSummaryReadModel } from './OrderSummaryProjection';

export const api = (): WebApiSetup => (router) => {
  const collection = pongoDb.collection<OrderSummaryReadModel>(orderSummaryCollection.tableName);

  /**
   * @openapi
   * /api/query/ordersummary-collection:
   *   get:
   *     tags: [Orders]
   *     summary: OrderSummary
   *     parameters:
   *       - in: query
   *         name: _id
   *         required: false
   *         schema:
   *           type: string
   *     responses:
   *       '200':
   *         description: The OrderSummary read model
   *       '404':
   *         description: No document with this _id
   */
  router.get('/api/query/ordersummary-collection', async (context) => {
    const id = context.req.query('_id');

    if (id) {
      const document = await collection.findOne({ _id: id });
      if (document === null) throw new NotFoundError({ id, type: 'OrderSummary' });
      return OK({ context, body: toResponse(document) });
    }

    const documents = await collection.find({});
    return OK({ context, body: documents.map(toResponse) });
  });
};

// Pongo adds an internal _version (a bigint) to every document; it is not part of the read model.
const toResponse = ({ _version, ...document }: OrderSummaryReadModel & { _version?: bigint }) => document;
