SELECT c.id,
       c.full_name,
       a.total_revenue AS total_revenue,
       COALESCE(a.matched_line_items, 0) AS matched_line_items
FROM customers c
LEFT JOIN (
  SELECT o.customer_id AS customer_id,
         SUM(oi.line_total) AS total_revenue,
         COUNT(*) AS matched_line_items
  FROM orders o
  JOIN order_items oi ON oi.order_id = o.id
  JOIN (
    SELECT p.id
    FROM products p
    WHERE p.name LIKE '%Widget%'
       OR p.sku LIKE '%SKU-%'
  ) mp ON mp.id = oi.product_id
  GROUP BY o.customer_id
) a ON a.customer_id = c.id
ORDER BY total_revenue DESC, c.id
LIMIT 200;
