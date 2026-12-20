import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import path from 'path';
import { fileURLToPath } from 'url';

const {
  DB_HOST = 'localhost',
  DB_PORT = '3306',
  DB_USER = 'root',
  DB_PASSWORD = '',
  DB_NAME = 'qn_sales',
} = process.env;

const ORDER_COUNT = 30000;
const CUSTOMER_COUNT = 5000;
const PRODUCT_COUNT = 500;

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pick(arr) {
  return arr[randInt(0, arr.length - 1)];
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toMySQLDateTime(d) {
  // YYYY-MM-DD HH:MM:SS
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// Generate an order batch WITHOUT touching schema.
// This is used by `src/night.js` to append fake orders between cycles.
//
// Returns rows suitable for bulk inserts:
// - orders: [id, customer_id, order_date, status, total_amount, created_at]
// - order_items: [order_id, product_id, quantity, unit_price, line_total]
// - payments: [order_id, amount, payment_method, paid_at, status]
export function generateOrderBatch({
  orderStartId,
  orderCount,
  customerMaxId,
  productMaxId,
  productPriceById,
  nowMs = Date.now(),
}) {
  const statuses = ['processing', 'completed', 'completed', 'completed', 'cancelled'];
  const paymentMethods = ['card', 'paypal', 'bank_transfer'];

  function getPrice(productId) {
    if (!productPriceById) return undefined;
    if (productPriceById instanceof Map) return productPriceById.get(productId);
    return productPriceById[productId];
  }

  const orders = [];
  const orderItems = [];
  const payments = [];

  for (let i = 0; i < orderCount; i++) {
    const orderId = orderStartId + i;
    const customerId = randInt(1, customerMaxId);
    const orderDate = new Date(nowMs - randInt(0, 180) * 86400 * 1000);
    const status = pick(statuses);

    const itemCount = randInt(1, 5);
    let total = 0;

    for (let j = 0; j < itemCount; j++) {
      const productId = randInt(1, productMaxId);
      const quantity = randInt(1, 4);
      const unitPrice = Number(getPrice(productId));
      if (!Number.isFinite(unitPrice)) {
        throw new Error(`generateOrderBatch: missing product price for productId=${productId}`);
      }
      const lineTotal = two(quantity * unitPrice);
      total = Number(two(total + Number(lineTotal)));

      orderItems.push([
        orderId,
        productId,
        quantity,
        two(unitPrice),
        lineTotal,
      ]);
    }

    const totalAmount = two(total);
    const orderDateStr = toMySQLDateTime(orderDate);
    orders.push([
      orderId,
      customerId,
      orderDateStr,
      status,
      totalAmount,
      orderDateStr,
    ]);

    payments.push([
      orderId,
      totalAmount,
      pick(paymentMethods),
      toMySQLDateTime(new Date(orderDate.getTime() + randInt(0, 72) * 3600 * 1000)),
      'paid',
    ]);
  }

  return { orders, orderItems, payments };
}

function two(n) {
  return (Math.round(n * 100) / 100).toFixed(2);
}

function makeEmail(fullName, i) {
  const base = fullName
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .join('.');
  return `${base}.${i}@example.test`;
}

function makeSku(i) {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let s = '';
  for (let k = 0; k < 5; k++) s += letters[randInt(0, letters.length - 1)];
  return `SKU-${i}-${s}`;
}

async function bulkInsert(conn, sql, rows, batchSize = 1000) {
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    // mysql2 supports: INSERT ... VALUES ? with a single placeholder list
    await conn.query(sql, [chunk]);
  }
}

async function ensureSchema(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS customers (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      full_name VARCHAR(120) NOT NULL,
      email VARCHAR(160) NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_customers_email (email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS products (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      sku VARCHAR(64) NOT NULL,
      name VARCHAR(140) NOT NULL,
      price DECIMAL(10,2) NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_products_sku (sku)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      customer_id BIGINT UNSIGNED NOT NULL,
      order_date DATETIME NOT NULL,
      status VARCHAR(20) NOT NULL,
      total_amount DECIMAL(12,2) NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      KEY idx_orders_customer_id (customer_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS order_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      order_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NOT NULL,
      quantity INT UNSIGNED NOT NULL,
      unit_price DECIMAL(10,2) NOT NULL,
      line_total DECIMAL(12,2) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_order_items_order_id (order_id),
      KEY idx_order_items_product_id (product_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await conn.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      order_id BIGINT UNSIGNED NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      payment_method VARCHAR(20) NOT NULL,
      paid_at DATETIME NOT NULL,
      status VARCHAR(20) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_payments_order_id (order_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

// (Schema is recreated in main via DROP TABLE, so no resetTables() needed.)

async function main() {
  // 1) Create DB if missing (no touching any other database).
  {
    const serverConn = await mysql.createConnection({
      host: DB_HOST,
      port: Number(DB_PORT),
      user: DB_USER,
      password: DB_PASSWORD,
    });

    await serverConn.query(`CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await serverConn.end();
  }

  // 2) Connect to the target database and seed.
  const conn = await mysql.createConnection({
    host: DB_HOST,
    port: Number(DB_PORT),
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    multipleStatements: false,
  });

  try {
    // Recreate schema inside the target DB so inserts always match the columns.
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    await conn.query('DROP TABLE IF EXISTS order_items, payments, orders, products, customers');
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');

    await ensureSchema(conn);

    const firstNames = ['Ava', 'Noah', 'Mia', 'Liam', 'Sophia', 'Ethan', 'Olivia', 'Lucas', 'Emma', 'Mason', 'Isabella', 'Logan'];
    const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez', 'Hernandez', 'Lopez'];
    const productNouns = ['Widget', 'Gadget', 'Device', 'Tool', 'Instrument', 'Accessory', 'Component', 'Module', 'Adapter', 'Kit'];
    const productTags = ['Pro', 'Plus', 'Max', 'Lite', 'S', 'XL', 'V2', 'Gen', 'Core', 'Edge'];
    const statuses = ['processing', 'completed', 'completed', 'completed', 'cancelled'];
    const paymentMethods = ['card', 'paypal', 'bank_transfer'];

    const customers = [];
    for (let i = 1; i <= CUSTOMER_COUNT; i++) {
      const fullName = `${pick(firstNames)} ${pick(lastNames)}`;
      customers.push([
        fullName,
        makeEmail(fullName, i),
        toMySQLDateTime(new Date(Date.now() - randInt(0, 365) * 86400 * 1000)),
      ]);
    }

    const createdAt = toMySQLDateTime(new Date());
    const products = [];
    for (let i = 1; i <= PRODUCT_COUNT; i++) {
      const price = two(randInt(500, 5000) / 10); // 50.0 - 500.0
      products.push([
        makeSku(i),
        `${pick(productNouns)} ${pick(productTags)}`,
        price,
        createdAt,
      ]);
    }

    await bulkInsert(
      conn,
      'INSERT INTO customers (full_name, email, created_at) VALUES ?',
      customers,
      1000,
    );
    await bulkInsert(
      conn,
      'INSERT INTO products (sku, name, price, created_at) VALUES ?',
      products,
      500,
    );

    // Keep product prices in-memory (they determine order totals).
    const productPrices = products.map((p) => Number(p[2]));

    const orders = [];
    const orderItems = [];
    const payments = [];

    for (let i = 1; i <= ORDER_COUNT; i++) {
      const customerId = randInt(1, CUSTOMER_COUNT);
      const orderDate = new Date(Date.now() - randInt(0, 180) * 86400 * 1000);
      const status = pick(statuses);

      const itemCount = randInt(1, 5);
      let total = 0;
      const orderId = i; // We'll assign sequential order IDs. Since orders table is empty post-reset, auto_increment starts at 1.

      for (let j = 0; j < itemCount; j++) {
        const productId = randInt(1, PRODUCT_COUNT);
        const quantity = randInt(1, 4);
        const unitPrice = productPrices[productId - 1];
        const lineTotal = two(quantity * unitPrice);
        total = Number(two(total + Number(lineTotal)));

        orderItems.push([
          orderId,
          productId,
          quantity,
          two(unitPrice),
          lineTotal,
        ]);
      }

      const totalAmount = two(total);
      orders.push([
        customerId,
        toMySQLDateTime(orderDate),
        status,
        totalAmount,
        toMySQLDateTime(orderDate),
      ]);

      payments.push([
        orderId,
        totalAmount,
        pick(paymentMethods),
        toMySQLDateTime(new Date(orderDate.getTime() + randInt(0, 72) * 3600 * 1000)),
        'paid',
      ]);
    }

    // Bulk insert orders first so order IDs match our constructed orderId sequence.
    await bulkInsert(
      conn,
      'INSERT INTO orders (customer_id, order_date, status, total_amount, created_at) VALUES ?',
      orders,
      1000,
    );

    await bulkInsert(
      conn,
      'INSERT INTO order_items (order_id, product_id, quantity, unit_price, line_total) VALUES ?',
      orderItems,
      2000,
    );

    await bulkInsert(
      conn,
      'INSERT INTO payments (order_id, amount, payment_method, paid_at, status) VALUES ?',
      payments,
      2000,
    );

    const counts = {};
    for (const t of ['customers', 'products', 'orders', 'order_items', 'payments']) {
      const [rows] = await conn.query(`SELECT COUNT(*) AS cnt FROM ${t}`);
      counts[t] = rows[0].cnt;
    }

    // Required output: only row counts.
    console.log(JSON.stringify(counts, null, 2));
  } finally {
    await conn.end();
  }
}

const __filename = fileURLToPath(import.meta.url);
const __mainPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (__mainPath && __filename === __mainPath) {
  await main();
}
