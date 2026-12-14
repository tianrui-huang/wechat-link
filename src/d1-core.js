// The account core on D1 storage, shared by the Worker and the realtime listener.
import { BeeperCore } from "./core.js";
import { D1Storage } from "./d1-storage.js";

let storagePromise;
export async function getCore(env) {
  if (!env.DB) throw new Error("D1 database binding named DB is missing");
  if (!storagePromise) storagePromise = new D1Storage(env.DB).init();
  return new BeeperCore({ storage: await storagePromise, env });
}
