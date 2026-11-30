import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApi } from "./api.js";
import { openDocumentStore } from "./document-store.js";

const dataDirectory = ".data";
mkdirSync(dataDirectory, { recursive: true });
const store = openDocumentStore(join(dataDirectory, "documents.sqlite"));
const server = createApi(store);
server.once("close", store.close);
server.listen(3000, "127.0.0.1", () => {
  console.log("Document API listening on http://127.0.0.1:3000");
});
