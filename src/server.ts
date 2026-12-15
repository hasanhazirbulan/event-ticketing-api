import { createServer } from "node:http";
import { database, redis } from "./services.js";
import { api } from "./api.js";
const db = database(),
  locks = redis();
const server = createServer(api(db, locks));
server.listen(3000, "0.0.0.0", 1024, () => console.log("Listening on 3000"));
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () =>
    server.close(() => {
      locks.close();
      void db.end();
    }),
  );
