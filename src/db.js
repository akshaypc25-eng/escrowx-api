import 'dotenv/config';
import pg from 'pg';

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // Neon/Supabase require SSL
  max: 10,
});

export const query = (text, params) => pool.query(text, params);
