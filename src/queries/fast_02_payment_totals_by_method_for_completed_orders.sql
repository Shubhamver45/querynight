SELECT pay.payment_method,
       COUNT(*) AS payment_count,
       SUM(pay.amount) AS total_paid,
       MIN(pay.id) AS first_payment_id
FROM payments pay
JOIN orders o ON o.id = pay.order_id
WHERE o.status = 'completed'
GROUP BY pay.payment_method
ORDER BY total_paid DESC, first_payment_id;
