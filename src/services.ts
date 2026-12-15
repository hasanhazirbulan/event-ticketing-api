import { Pool } from "pg";
import { Locks } from "./redis.js";
import { api } from "./api.js";
export function database() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Set DATABASE_URL");
  const db = new Pool({
    connectionString,
    max: 20,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
  db.on("error", (e) => console.error(e.message));
  return db;
}
export const redis = () =>
  new Locks(
    process.env.REDIS_HOST ?? "127.0.0.1",
    Number(process.env.REDIS_PORT ?? 6379),
  );
