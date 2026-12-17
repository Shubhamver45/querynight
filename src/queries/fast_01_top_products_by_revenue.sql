SELECT p.id, p.sku, p.name,
       SUM(oi.quantity * oi.unit_price) AS revenue
FROM order_items oi
JOIN orders o ON o.id = oi.order_id
JOIN products p ON p.id = oi.product_id
WHERE o.order_date >= NOW() - INTERVAL 7 DAY
GROUP BY p.id, p.sku, p.name
ORDER BY revenue DESC, p.id
LIMIT 10;
