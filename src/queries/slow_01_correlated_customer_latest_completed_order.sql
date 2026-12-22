SELECT c.id, c.full_name,
       (SELECT COUNT(*)
        FROM orders o
        WHERE o.customer_id = c.id
          AND o.status = 'completed') AS completed_orders,
       (SELECT SUM(oi.line_total)
        FROM orders o
        JOIN order_items oi ON oi.order_id = o.id
        WHERE o.customer_id = c.id
          AND o.status = 'completed') AS completed_orders_revenue,
       (SELECT o2.total_amount
        FROM orders o2
        WHERE o2.customer_id = c.id
          AND o2.status = 'completed'
        ORDER BY o2.order_date DESC, o2.id DESC
        LIMIT 1) AS latest_completed_total_amount
FROM customers c;
