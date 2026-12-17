import dotenv from 'dotenv';
dotenv.config();

import mysql from 'mysql2/promise';
import { promises as fs } from 'fs';
import path from 'path';

const {
  DB_HOST = 'localhost',
  DB_PORT = '3306',
  DB_USER = 'root',
  DB_PASSWORD = '',
  DB_NAME = 'qn_sales',
} = process.env;

function msFromNs(ns) {
  return Number(ns) / 1e6;
}

async function main() {
  const conn = await mysql.createConnection({
    host: DB_HOST,
    port: Number(DB_PORT),
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
  });

  try {
    const queriesDir = path.resolve('src/queries');
    const entries = await fs.readdir(queriesDir);

    // Run in a stable order: fast first by filename prefix, then slow.
    const queryFiles = entries
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));

    const results = [];

    for (const file of queryFiles) {
      const sql = await fs.readFile(path.join(queriesDir, file), 'utf8');
      const name = file.replace(/\.sql$/i, '');

      const start = process.hrtime.bigint();
      const [rows] = await conn.query(sql);
      const end = process.hrtime.bigint();

      const rowCount = Array.isArray(rows) ? rows.length : 0;
      results.push({ name, time_ms: Math.round(msFromNs(end - start)), row_count: rowCount });
    }

    // Print only timings + row counts.
    for (const r of results) {
      console.log(JSON.stringify(r));
    }
  } finally {
    await conn.end();
  }
}

await main();
