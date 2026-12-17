SELECT c.id, c.full_name,
       /* Correlated, leading-wildcard scan per-customer (unoptimised on purpose). */
       (SELECT SUM(oi2.line_total)
        FROM orders o2
        JOIN order_items oi2 ON oi2.order_id = o2.id
        JOIN products p2 ON p2.id = oi2.product_id
        WHERE o2.customer_id = c.id
          AND (p2.name LIKE '%Widget%' OR p2.sku LIKE '%SKU-%')
       ) AS total_revenue,
       (SELECT COUNT(*)
        FROM orders o3
        JOIN order_items oi3 ON oi3.order_id = o3.id
        JOIN products p3 ON p3.id = oi3.product_id
        WHERE o3.customer_id = c.id
          AND (p3.name LIKE '%Widget%' OR p3.sku LIKE '%SKU-%')
       ) AS matched_line_items
FROM customers c
ORDER BY total_revenue DESC, c.id
LIMIT 200;
