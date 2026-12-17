SELECT c.id, c.full_name,
       SUM(oi.line_total) AS total_revenue
FROM customers c
JOIN orders o ON o.customer_id = c.id
JOIN order_items oi ON oi.order_id = o.id
JOIN products p ON p.id = oi.product_id
WHERE p.name LIKE '%Widget%' OR p.sku LIKE '%SKU-%'
GROUP BY c.id, c.full_name
ORDER BY total_revenue DESC, c.id
LIMIT 200;
