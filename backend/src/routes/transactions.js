import express, { Router } from 'express';
import { z } from 'zod';
import { pool } from '../config/db.js';
import {
  asyncHandler, dateSchema, idSchema, idempotencySchema, moneySchema, optionalText, positiveMoneySchema, qtySchema,
  rateSchema, unitSchema, validate,
} from '../utils/http.js';
import { badRequest } from '../utils/errors.js';
import {
  addPurchaseCost, cancelPurchase, changePurchaseFabric, createPurchase, getPurchase, listPurchases, voidPurchaseCost,
} from '../services/purchases.js';
import { addLineImage, deleteImage, getImage } from '../services/images.js';
import { cancelSale, createSale, getSale, listSales, updateSale } from '../services/sales.js';
import {
  createCustomerPayment, createSupplierPayment, listCustomerPayments, listSupplierPayments, voidPayment,
} from '../services/payments.js';

const withKey = (req, res, next) => {
  const key = req.get('Idempotency-Key');
  if (!key) return next(badRequest('Idempotency-Key header is required'));
  req.body = { ...req.body, idempotency_key: key };
  next();
};

const listQuery = z.object({
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  supplier_id: idSchema.optional(),
  customer_id: idSchema.optional(),
  party_id: idSchema.optional(),
  search: z.string().max(60).optional(),
});

const saleLineSchema = z.object({
  product_id: idSchema,
  quantity: qtySchema,
  rate: rateSchema.optional(),
  rate_unit: unitSchema,
  suit_group: z.coerce.number().int().min(1).max(999).nullable().optional(),
});

const suitGroupSchema = z.object({
  group: z.coerce.number().int().min(1).max(999),
  suits: qtySchema,
  suit_rate: moneySchema.refine((v) => v > 0, 'Suit rate must be greater than 0'),
});

const purchaseLineSchema = z
  .object({
    product_id: idSchema,
    design_id: idSchema.nullable().optional(),
    quantity: qtySchema.optional(),
    pieces: z.array(qtySchema).min(1).max(200).optional(),
    rate: rateSchema,
    rate_unit: unitSchema,
  })
  .refine((l) => l.quantity !== undefined || l.pieces !== undefined, 'Enter the yards or the length of each thaan');

const purchaseSchema = z.object({
  purchase_date: dateSchema,
  supplier_id: idSchema,
  lines: z.array(purchaseLineSchema).min(1, 'Add at least one fabric line').max(50),
  exchange_rate: rateSchema.optional(),
  paid_amount: moneySchema.default(0),
  notes: optionalText(),
  idempotency_key: idempotencySchema,
});

const changeFabricSchema = z.object({
  changes: z.array(z.object({ line_id: idSchema, product_id: idSchema })).min(1).max(200),
});

const purchaseCostSchema = z.object({
  cost_date: dateSchema,
  kind: z.enum(['shipping', 'customs', 'other']),
  description: optionalText(),
  amount: positiveMoneySchema,
  idempotency_key: idempotencySchema,
});

const saleSchema = z.object({
  sale_date: dateSchema,
  customer_id: idSchema.nullable().optional(),
  lines: z.array(saleLineSchema).min(1, 'Add at least one fabric line').max(3000),
  suit_groups: z.array(suitGroupSchema).max(1500).default([]),
  discount: moneySchema.default(0),
  received_amount: moneySchema.default(0),
  notes: optionalText(),
  idempotency_key: idempotencySchema,
});

const customerPaymentSchema = z.object({
  customer_id: idSchema,
  sale_id: idSchema.nullable().optional(),
  payment_date: dateSchema,
  amount: positiveMoneySchema,
  notes: optionalText(),
  idempotency_key: idempotencySchema,
});

const supplierPaymentSchema = z.object({
  supplier_id: idSchema,
  purchase_id: idSchema.nullable().optional(),
  payment_date: dateSchema,
  amount: positiveMoneySchema,
  exchange_rate: rateSchema.optional(),
  notes: optionalText(),
  idempotency_key: idempotencySchema,
});

export const purchasesRouter = Router();
purchasesRouter.get('/', asyncHandler(async (req, res) => res.json(await listPurchases(listQuery.parse(req.query)))));
purchasesRouter.post('/lines/:lineId/images', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '500kb' }), asyncHandler(async (req, res) => {
  res.status(201).json(await addLineImage(idSchema.parse(req.params.lineId), req.body, req.user.id));
}));
purchasesRouter.get('/images/:imageId', asyncHandler(async (req, res) => {
  const image = await getImage(idSchema.parse(req.params.imageId));
  res.set('Content-Type', image.mime).set('Cache-Control', 'private, max-age=86400').send(image.data);
}));
purchasesRouter.delete('/images/:imageId', asyncHandler(async (req, res) => {
  await deleteImage(idSchema.parse(req.params.imageId), req.user.id);
  res.json({ ok: true });
}));
purchasesRouter.get('/:id', asyncHandler(async (req, res) => res.json(await getPurchase(pool, idSchema.parse(req.params.id)))));
purchasesRouter.post('/', withKey, validate(purchaseSchema), asyncHandler(async (req, res) => {
  const { purchase, duplicate } = await createPurchase(req.body, req.user.id);
  res.status(duplicate ? 200 : 201).json({ ...purchase, duplicate });
}));
purchasesRouter.put('/:id/fabric', validate(changeFabricSchema), asyncHandler(async (req, res) => {
  res.json(await changePurchaseFabric(idSchema.parse(req.params.id), req.body.changes, req.user.id));
}));
purchasesRouter.post('/:id/cancel', asyncHandler(async (req, res) => {
  res.json(await cancelPurchase(idSchema.parse(req.params.id), req.user.id));
}));

purchasesRouter.post('/:id/costs', withKey, validate(purchaseCostSchema), asyncHandler(async (req, res) => {
  res.status(201).json(await addPurchaseCost(idSchema.parse(req.params.id), req.body, req.user.id));
}));
purchasesRouter.post('/costs/:costId/void', asyncHandler(async (req, res) => {
  res.json(await voidPurchaseCost(idSchema.parse(req.params.costId), req.user.id));
}));

export const salesRouter = Router();
salesRouter.get('/', asyncHandler(async (req, res) => res.json(await listSales(listQuery.parse(req.query)))));
salesRouter.get('/:id', asyncHandler(async (req, res) => res.json(await getSale(pool, idSchema.parse(req.params.id)))));
salesRouter.post('/', withKey, validate(saleSchema), asyncHandler(async (req, res) => {
  const { sale, duplicate } = await createSale(req.body, req.user.id);
  res.status(duplicate ? 200 : 201).json({ ...sale, duplicate });
}));
salesRouter.put('/:id', validate(saleSchema.omit({ idempotency_key: true })), asyncHandler(async (req, res) => {
  res.json(await updateSale(idSchema.parse(req.params.id), req.body, req.user.id));
}));
salesRouter.post('/:id/cancel', asyncHandler(async (req, res) => {
  res.json(await cancelSale(idSchema.parse(req.params.id), req.user.id));
}));

export const paymentsRouter = Router();
paymentsRouter.get('/customer', asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  res.json(await listCustomerPayments({ ...q, party_id: q.party_id ?? q.customer_id }));
}));
paymentsRouter.get('/supplier', asyncHandler(async (req, res) => {
  const q = listQuery.parse(req.query);
  res.json(await listSupplierPayments({ ...q, party_id: q.party_id ?? q.supplier_id }));
}));
paymentsRouter.post('/customer', withKey, validate(customerPaymentSchema), asyncHandler(async (req, res) => {
  const result = await createCustomerPayment(req.body, req.user.id);
  res.status(result.duplicate ? 200 : 201).json(result);
}));
paymentsRouter.post('/supplier', withKey, validate(supplierPaymentSchema), asyncHandler(async (req, res) => {
  const result = await createSupplierPayment(req.body, req.user.id);
  res.status(result.duplicate ? 200 : 201).json(result);
}));
paymentsRouter.post('/:kind/:id/void', asyncHandler(async (req, res) => {
  const kind = z.enum(['customer', 'supplier']).parse(req.params.kind);
  await voidPayment(kind, idSchema.parse(req.params.id), req.user.id);
  res.json({ ok: true });
}));