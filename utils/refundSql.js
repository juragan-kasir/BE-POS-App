'use strict'

// One allocation of money to order lines, shared by every report and by the
// journals. All parts are whole rupiah and are cut from a running total
// ("cumulative rounding"), so however a sale is split up the parts always
// add up to the exact amount on the receipt:
//   - three returns of one unit each refund exactly what the sale collected;
//   - a fully returned sale leaves net sales, tax and HPP at zero;
//   - Σ products = Σ days = the dashboard = the journal.

// Cost of an order line: the unit cost at sale time × quantity, rounded once
// to the rupiah. A line without a cost snapshot adds nothing.
const lineHppSql = (oi = 'oi.') => `ROUND(COALESCE(${oi}"hppSnapshot", 0) * ${oi}"quantity")`

// ROUND(cum × part/whole) − ROUND(previous cum × part/whole)
const step = (cum, own, part, whole) =>
  `(COALESCE(ROUND(${cum} * ${part} / NULLIF(${whole}, 0)), 0)
    - COALESCE(ROUND((${cum} - ${own}) * ${part} / NULLIF(${whole}, 0)), 0))`

/**
 * Subquery with one row per approved return line:
 *   id, returnId, orderItem, product, productName, store, approvedAt, qty,
 *   amount  what the customer got back (Σ per return = refundAmount)
 *   net     its share of subtotal − discount (revenue, tax excluded)
 *   tax     its share of the tax
 *   service its share of the service charge (amount − net − tax)
 *   hpp     cost of the goods put back into stock (0 when not restocked)
 *
 * Filter the period OUTSIDE the subquery: the running totals need every
 * earlier return of the same order. `where` may narrow it by "sr" columns
 * that are constant per order (the store, the return's order).
 */
const refundLinesSql = (where = '') => `(
  WITH refund_base AS (
    SELECT sri.id, sr.id AS "returnId", sr."store", sr."approvedAt", sr."refundAmount",
           sri."orderItem", sri."product", oi."productName", sri."qty", oi."order",
           COALESCE(oi."hppSnapshot", 0) AS "unitHpp",
           CASE WHEN sr."restock" THEN sri."qty" ELSE 0 END AS "stockQty",
           oi."totalPrice" * sri."qty" / NULLIF(oi."quantity", 0) AS base,
           ro."subTotal" - COALESCE(ro."discountAmount", 0) AS "orderNet",
           COALESCE(ro."taxAmount", 0) AS "orderTax",
           ro."totalPrice" AS "orderTotal"
      FROM sales_return_item sri
      JOIN sales_return sr ON sr.id = sri."salesReturn"
      JOIN order_item oi ON oi.id = sri."orderItem"
      JOIN "order" ro ON ro.id = oi."order"
     WHERE sr.status = 'approved' AND sr."approvedAt" IS NOT NULL
       AND sr."deletedAt" IS NULL AND sri."deletedAt" IS NULL ${where}
  ), refund_cum AS (
    SELECT b.*,
           SUM(base) OVER (PARTITION BY "returnId" ORDER BY "orderItem", id) AS "baseCum",
           SUM(base) OVER (PARTITION BY "returnId") AS "baseAll",
           SUM("stockQty") OVER (PARTITION BY "orderItem" ORDER BY "approvedAt", "returnId", id) AS "stockCum"
      FROM refund_base b
  ), refund_amount AS (
    SELECT c.*, ${step('"baseCum"', 'base', '"refundAmount"', '"baseAll"')} AS amount
      FROM refund_cum c
  ), refund_paid AS (
    SELECT a.*, SUM(amount) OVER (PARTITION BY "order" ORDER BY "approvedAt", "returnId", "orderItem", id) AS "paidCum"
      FROM refund_amount a
  ), refund_split AS (
    SELECT p.*,
           ${step('"paidCum"', 'amount', '"orderNet"', '"orderTotal"')} AS net,
           ${step('"paidCum"', 'amount', '("orderNet" + "orderTax")', '"orderTotal"')} AS "netTax"
      FROM refund_paid p
  )
  SELECT id, "returnId", "orderItem", "product", "productName", "store", "approvedAt", "qty",
         amount, net, "netTax" - net AS tax, amount - "netTax" AS service,
         ROUND("unitHpp" * "stockCum") - ROUND("unitHpp" * ("stockCum" - "stockQty")) AS hpp
    FROM refund_split
)`

module.exports = { lineHppSql, refundLinesSql, step }
