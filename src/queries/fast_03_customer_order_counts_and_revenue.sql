SELECT c.id, c.full_name,
       COUNT(o.id) AS order_count,
       SUM(o.total_amount) AS total_revenue
FROM customers c
JOIN orders o ON o.customer_id = c.id
GROUP BY c.id, c.full_name
ORDER BY total_revenue DESC, c.id
LIMIT 20;
