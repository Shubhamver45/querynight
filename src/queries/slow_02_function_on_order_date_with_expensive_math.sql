SELECT p.id, p.sku, p.name,
       COUNT(*) AS line_count,
       SUM(SQRT(oi.line_total)) AS sqrt_revenue,
       (SELECT AVG(oi2.unit_price)
        FROM order_items oi2
        WHERE oi2.product_id = p.id) AS avg_unit_price
FROM orders o
JOIN order_items oi ON oi.order_id = o.id
JOIN products p ON p.id = oi.product_id
WHERE YEAR(o.order_date) = YEAR(NOW())
GROUP BY p.id, p.sku, p.name
ORDER BY line_count DESC, p.id;
